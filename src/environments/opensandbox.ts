// `opensandbox`: a throwaway sandbox on an OpenSandbox server (https://github.com/opensandbox-group/OpenSandbox),
// with its own Docker (runner/). verify sends the checkout there and runs itself inside with the local environment,
// so the compose logic lives in one place (local.ts). Sandboxes, commands and files go through OpenSandbox's SDK;
// ports inside are reached at the addresses the server gives for them (its ingress gateway).
import { ConnectionConfig, Sandbox, SandboxManager } from "@alibaba-group/opensandbox";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../config";
import type { Contract } from "../contract";
import { cksum, clearResults, out, q, resultsDir, say, secs, step } from "../util";
import { WATCH_PORT } from "../watch";
import type { Environment, Result, Up } from "./environment";

type Cfg = NonNullable<Config["opensandbox"]>;

function connection(cfg: Config["opensandbox"]) {
  if (!cfg?.api) throw new Error("no [opensandbox] api in ~/.config/verify/config.toml");
  const apiKey = cfg.key ?? (cfg.key_cmd ? out(["sh", "-c", cfg.key_cmd]) : "");
  if (!apiKey) throw new Error("no OpenSandbox API key (key or key_cmd in ~/.config/verify/config.toml)");
  // useServerProxy: commands and files through the server instead of its gateway, for servers without one.
  return new ConnectionConfig({ domain: cfg.api, apiKey, useServerProxy: cfg.server_proxy ?? false, requestTimeoutSeconds: 120 });
}

const READY = 15 * 60; // seconds a sandbox may wait for room in the quota

async function create(cfg: Cfg, meta: Record<string, string>, ttlMinutes: number): Promise<Sandbox> {
  const connectionConfig = connection(cfg);
  const until = Date.now() + READY * 1000;
  for (let waited = false; ; ) {
    try {
      return await Sandbox.create({
        connectionConfig,
        image: cfg.image,
        entrypoint: ["/usr/local/bin/verify-runner"],
        resource: { cpu: String(cfg.cpu ?? "4"), memory: cfg.memory ?? "8Gi" },
        timeoutSeconds: ttlMinutes * 60,
        metadata: { tool: "verify", host: hostname(), ...meta },
        readyTimeoutSeconds: READY,
      });
    } catch (e) {
      // The server gives up (and removes the sandbox) when it can't be scheduled within a minute: a full quota, other
      // runs. So wait in line: ask again until there is room.
      const text = JSON.stringify(e, Object.getOwnPropertyNames(e));
      if (!/POD_READY_TIMEOUT|to be Running with IP/.test(text) || Date.now() > until) throw e;
      if (!waited) { say("  waiting for room (other runs are using the quota)…"); waited = true; }
      await Bun.sleep(10_000 + Math.random() * 20_000); // spread out, so waiting runs don't all ask at once
    }
  }
}

const connect = (cfg: Config["opensandbox"], id: string) => Sandbox.connect({ connectionConfig: connection(cfg), sandboxId: id, skipHealthCheck: true });

// Runs shell text inside; streams its output to stderr unless quiet. Resolves to the exit code and the output.
// In the background, followed by short polls of its status and log: one stream held open for a ten-minute build gets
// cut somewhere between here and the sandbox, a poll that fails is just retried.
async function sh(sbx: Sandbox, command: string, opts: { quiet?: boolean; timeoutMin?: number } = {}) {
  let id: string | undefined;
  for (let i = 0; !id; i++) {
    // Right after boot, the sandbox's agent may not be able to start one yet ("error open combined output file").
    try { id = (await sbx.commands.run(command, { background: true, timeoutSeconds: (opts.timeoutMin ?? 60) * 60 })).id; }
    catch (e) { if (i >= 10) throw e; }
    if (!id) await Bun.sleep(1000);
  }
  let text = "", cursor: number | undefined, failures = 0;
  for (;;) {
    try {
      const st = await sbx.commands.getCommandStatus(id); // before the log, so a finished command's log is complete
      // A command that hasn't printed anything yet has no log file: nothing to show.
      const log = await sbx.commands.getBackgroundCommandLogs(id, cursor).catch((e) => {
        if (/output file .*no such file/i.test(String(e?.message))) return { content: "", cursor };
        throw e;
      });
      failures = 0;
      cursor = log.cursor ?? cursor;
      if (log.content) { text += log.content; if (!opts.quiet) process.stderr.write(log.content); }
      if (!st.running) return { code: st.exitCode ?? 1, text };
    } catch (e) {
      if (++failures > 30) throw e;
    }
    await Bun.sleep(1000);
  }
}

// Sends the checkout: tracked and new files git doesn't ignore (never .env.local, node_modules or .verify).
async function ship(c: Contract, sbx: Sandbox) {
  const tgz = join(tmpdir(), `verify-src-${process.pid}.tgz`);
  const isGit = spawnSync("git", ["-C", c.root, "rev-parse"], { stdio: "ignore" }).status === 0;
  const pack = isGit
    ? `git -C ${q(c.root)} ls-files -z -co --exclude-standard | tar -C ${q(c.root)} --null --ignore-failed-read -T - -czf ${q(tgz)} 2>/dev/null`
    : `tar -C ${q(c.root)} --exclude=node_modules --exclude=.verify -czf ${q(tgz)} .`;
  spawnSync("sh", ["-c", pack]);
  if (!existsSync(tgz)) throw new Error("could not pack the checkout");
  const mb = (Bun.file(tgz).size / 1e6).toFixed(1);
  await sbx.files.writeFiles([{ path: "/work/src.tgz", data: Bun.file(tgz).stream() }]);
  rmSync(tgz, { force: true });
  if ((await sh(sbx, "mkdir -p /work/src && tar -xzf /work/src.tgz -C /work/src && rm /work/src.tgz", { quiet: true })).code)
    throw new Error("could not unpack the checkout in the sandbox");
  return mb;
}

async function fetchResults(c: Contract, sbx: Sandbox) {
  const tgz = join(tmpdir(), `verify-out-${process.pid}.tgz`);
  await sh(sbx, "cd /work/src && tar -czf /work/out.tgz --exclude=.verify/up .verify", { quiet: true });
  const w = Bun.file(tgz).writer();
  for await (const chunk of sbx.files.readBytesStream("/work/out.tgz")) w.write(chunk);
  await w.end();
  clearResults(c.root);
  spawnSync("tar", ["-xzf", tgz, "-C", c.root]);
  rmSync(tgz, { force: true });
}

async function boot(c: Contract, cfg: Cfg, kind: string, ttl: number, extra: Record<string, string> = {}) {
  const t = Date.now();
  step(`opensandbox (${cfg.cpu ?? 4} CPU, ${cfg.memory ?? "8Gi"}, ${ttl} min)`);
  const sbx = await create(cfg, { app: c.name, kind, checkout: cksum(c.root), ...extra }, ttl);
  try {
    const d = await sh(sbx, "for i in $(seq 1 180); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; tail -20 /var/log/dockerd.log; exit 1", { quiet: true });
    if (d.code) throw new Error(`Docker did not start in sandbox ${sbx.id}:\n${d.text}`);
    const ready = secs(t);
    const mb = await ship(c, sbx);
    say(`  ${sbx.id} ready in ${ready}s, checkout ${mb} MB sent in ${(secs(t) - ready).toFixed(1)}s`);
    return { sbx, seconds: secs(t) };
  } catch (e) {
    await sbx.kill().catch(() => {});
    throw e;
  }
}

// The browser's DevTools WebSocket at the gateway's address. Chrome names it after the address it was asked on, which
// behind the gateway is the sandbox's own (unreachable from here), so clients get the WebSocket URL directly.
async function devtools(http: string): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const v: any = await fetch(`${http}/json/version`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : undefined), () => undefined);
    if (v?.webSocketDebuggerUrl) return http.replace(/^http/, "ws") + new URL(v.webSocketDebuggerUrl).pathname;
    await Bun.sleep(500);
  }
  throw new Error(`the browser doesn't answer at ${http}`);
}

// verify itself, inside, with the local environment.
const inside = (cfg: Cfg, args: string[]) => {
  const env = ["VERIFY_INSIDE=opensandbox", "VERIFY_ON=local", "VERIFY_EXPOSE=1"];
  if (process.env.VERIFY_PROGRESS) env.push(`VERIFY_PROGRESS=${q(process.env.VERIFY_PROGRESS)}`); // e.g. plain: every build step
  if (cfg.buildkit) env.push(`VERIFY_BUILDKIT=${q(cfg.buildkit)}`);
  return `cd /work/src && ${env.join(" ")} verify ${args.map(q).join(" ")}`;
};

// Deletes the sandbox however the run ends: success, failure, Ctrl-C, or a stream that stalls and would let the
// process exit quietly (an interval keeps it alive; beforeExit catches the rest).
function guard(sbx: Sandbox) {
  let done = false;
  const alive = setInterval(() => {}, 1000);
  const release = async () => { if (!done) { done = true; clearInterval(alive); await sbx.kill().catch(() => {}); } };
  const onSignal = () => { say("\n✗ interrupted: removing the sandbox"); release().then(() => process.exit(130)); };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("beforeExit", () => { if (!done) { say("✗ verify stopped early: removing the sandbox"); process.exitCode = 1; release(); } });
  return release;
}

export function opensandbox(cfg: Config["opensandbox"]): Environment {
  const need = () => { connection(cfg); return cfg!; };
  return {
    name: "opensandbox",

    async run(c, words, opts) {
      const cf = need();
      const t0 = Date.now();
      const { sbx, seconds } = await boot(c, cf, "run", cf.ttl_minutes ?? 60, opts?.watch ? { watch: "1" } : {}); // watch: for the console
      const release = guard(sbx);
      try {
        if (opts?.watch) say(`  watch the browsers: ${await sbx.getEndpointUrl(WATCH_PORT)}/ (from when the suites start)`);
        const r = await sh(sbx, inside(cf, ["run", ...(opts?.watch ? ["--watch"] : []), ...words]), { timeoutMin: cf.ttl_minutes ?? 60 });
        step("results");
        await fetchResults(c, sbx);
        const f = join(resultsDir(c.root), "verify.json");
        const res: Result = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { app: c.name, on: "opensandbox", ok: false, seconds: 0, phases: [] };
        Object.assign(res, { on: "opensandbox", ok: res.ok && r.code === 0, seconds: secs(t0), sandbox: { id: sbx.id, boot_seconds: seconds } });
        writeFileSync(f, JSON.stringify(res, null, 2));
        say(`  total ${res.seconds}s (sandbox ${seconds}s)`);
        return res;
      } finally {
        await release();
      }
    },

    // The copy and its browser stay up until the sandbox's TTL; each published port is reachable at the address the
    // server gives for it.
    async up(c, ttl) {
      const cf = need();
      const { sbx } = await boot(c, cf, "up", ttl);
      try {
        const r = await sh(sbx, inside(cf, ["up", "--json"]), { timeoutMin: ttl });
        if (r.code) throw new Error("verify up failed inside the sandbox");
        const j: Up = JSON.parse(r.text.split("\n").filter((l) => l.startsWith("{")).pop() ?? "{}");
        const u: Up = { on: "opensandbox", id: sbx.id, project: j.project, ports: j.ports ?? {}, open: c.open, login: c.login };
        // For the console, which links the copy once it's up. A label can't hold a URL, so only the port.
        const port = c.open && u.ports[new URL(c.open).port];
        if (port) await sbx.patchMetadata({ "open-port": String(port) }).catch((e) => say(`  no link in the console: ${(e as Error).message}`));
        if (c.browser && u.ports[c.browser.port]) u.cdp = await devtools(await sbx.getEndpointUrl(u.ports[c.browser.port]));
        return u;
      } catch (e) {
        await sbx.kill().catch(() => {});
        throw e;
      }
    },

    down: async (_c, up) => { await (await connect(cfg, up.id!)).kill().catch(() => {}); },

    async logs(_c, up, services, follow) {
      return (await sh(await connect(cfg, up.id!), inside(need(), ["logs", ...(follow ? ["-f"] : []), ...services]))).code;
    },

    async exec(_c, up, service, cmd) {
      return (await sh(await connect(cfg, up.id!), inside(need(), ["exec", service, ...cmd]))).code;
    },

    async reach(up, port) {
      if (!up.ports[port]) throw new Error(`port ${port} isn't published by the copy (compose.test.yaml)`);
      return (await connect(cfg, up.id!)).getEndpointUrl(up.ports[port]);
    },

    async list() {
      const m = SandboxManager.create({ connectionConfig: connection(cfg) });
      const r = await m.listSandboxInfos({ metadata: { tool: "verify" }, pageSize: 100 });
      return (r.items ?? []).map((s: any) => ({
        on: "opensandbox",
        name: `${s.metadata?.app ?? "?"} ${s.metadata?.kind ?? ""} ${s.id}`,
        status: `${s.status?.state}, until ${s.expiresAt ?? "?"}`,
      }));
    },

    async check() {
      try { await this.list(); return ""; } catch (e) { return (e as Error).message; }
    },
  };
}
