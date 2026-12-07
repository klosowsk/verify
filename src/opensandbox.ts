// The `opensandbox` target: a throwaway OpenSandbox sandbox (https://github.com/opensandbox-group/OpenSandbox) with
// its own Docker. verify sends the checkout there and runs itself inside with the local target, so the compose logic
// lives in one place (local.ts). The server must allow privileged sandboxes (Docker inside); see runner/.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config";
import type { Contract } from "./contract";
import { cksum, die, out, q, say, secs, step } from "./util";

type Cfg = NonNullable<Config["opensandbox"]>;
const EXECD = 44772; // the port of OpenSandbox's agent inside every sandbox (commands, files)
const RELAY = 9300; // where `up` relays the browser's CDP inside the sandbox

export class Sandbox {
  id = "";
  private constructor(readonly cfg: Cfg, private readonly key: string) {}

  static connect(cfg: Config["opensandbox"], id = ""): Sandbox {
    if (!cfg?.api) die("no [opensandbox] api in ~/.config/verify/config.toml");
    const key = cfg!.key ?? (cfg!.key_cmd ? out(["sh", "-c", cfg!.key_cmd]) : "");
    if (!key) die("no OpenSandbox API key (key or key_cmd in ~/.config/verify/config.toml)");
    const sb = new Sandbox(cfg!, key);
    sb.id = id;
    return sb;
  }

  private async api(path: string, init: RequestInit = {}) {
    const r = await fetch(this.cfg.api + path, { ...init, headers: { "OPEN-SANDBOX-API-KEY": this.key, ...(init.headers ?? {}) } });
    if (!r.ok) throw new Error(`${init.method ?? "GET"} ${path}: ${r.status} ${(await r.text()).slice(0, 300)}`);
    return r;
  }

  async create(meta: Record<string, string>, ttlMinutes: number) {
    const body = {
      image: { uri: this.cfg.image },
      entrypoint: ["/usr/local/bin/verify-runner"],
      resourceLimits: { cpu: String(this.cfg.cpu ?? "4"), memory: this.cfg.memory ?? "8Gi" },
      env: this.cfg.insecure_registries?.length ? { VERIFY_INSECURE_REGISTRIES: this.cfg.insecure_registries.join(",") } : {},
      timeout: ttlMinutes * 60,
      metadata: { tool: "verify", host: hostname(), ...meta },
    };
    try {
      const r: any = await (await this.api("/sandboxes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
      this.id = r.id;
    } catch (e) {
      // The server gives up after a minute when the sandbox can't be scheduled yet (a full quota: other runs), but the
      // sandbox stays and starts when there is room. So wait in line instead of failing.
      const id = String((e as Error).message).match(/POD_READY_TIMEOUT.*sandbox ([0-9a-f-]{36})/)?.[1];
      if (!id) throw e;
      this.id = id;
      say("  waiting for room (other runs are using the quota)…");
    }
    for (let i = 0; i < 900; i++) {
      const s: any = await (await this.api(`/sandboxes/${this.id}`)).json();
      const st = s.status?.state;
      if (st === "Running") return;
      if (st === "Failed" || st === "Terminated") throw new Error(`sandbox ${this.id} ${st}: ${s.status?.message ?? ""}`);
      await Bun.sleep(1000);
    }
    throw new Error(`sandbox ${this.id} not running after 15 min`);
  }

  async delete() {
    if (this.id) await this.api(`/sandboxes/${this.id}`, { method: "DELETE" }).catch(() => {});
  }

  // Where a port inside the sandbox can be reached from here (the server decides: pod address or its gateway).
  async endpoint(port: number): Promise<string> {
    const r: any = await (await this.api(`/sandboxes/${this.id}/endpoints/${port}`)).json();
    return r.endpoint;
  }

  // Runs shell text inside; streams its output to stderr (or only collects it). Resolves to the exit code.
  async sh(command: string, opts: { quiet?: boolean; timeoutMin?: number } = {}): Promise<{ code: number; text: string }> {
    const marker = "__verify_exit=";
    // A fresh connection each time (a reused one went silent after a long stream).
    const r = await this.api(`/sandboxes/${this.id}/proxy/${EXECD}/command`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ command: `(\n${command}\n)\necho "${marker}$?"`, timeout: (opts.timeoutMin ?? 60) * 60_000 }),
    });
    let text = "", buf = "", code = 1;
    const dec = new TextDecoder();
    for await (const chunk of r.body as any) {
      buf += dec.decode(chunk, { stream: true });
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).replace(/^data:/, "").trim();
        buf = buf.slice(nl + 1);
        let e: any;
        try { e = JSON.parse(line); } catch { continue; }
        if ((e.type !== "stdout" && e.type !== "stderr") || !e.text) continue;
        let t: string = e.text;
        const m = t.match(new RegExp(`${marker}(\\d+)`));
        if (m) { code = Number(m[1]); t = t.replace(new RegExp(`${marker}\\d+\\r?\\n?`), ""); }
        if (!t) continue;
        if (!t.endsWith("\n")) t += "\n"; // events carry lines without their newline
        text += t;
        if (!opts.quiet) process.stderr.write(t);
      }
    }
    return { code, text };
  }

  async upload(local: string, remote: string) {
    const fd = new FormData();
    fd.append("metadata", new Blob([JSON.stringify({ path: remote })], { type: "application/json" }), "metadata");
    fd.append("file", new Blob([await Bun.file(local).arrayBuffer()], { type: "application/octet-stream" }), remote.split("/").pop());
    await this.api(`/sandboxes/${this.id}/proxy/${EXECD}/files/upload`, { method: "POST", body: fd });
  }

  // In 4 MB ranges: a single response of a few tens of MB stalls in the server's proxy.
  async download(remote: string, local: string) {
    const parts: Uint8Array[] = [];
    const size = 4_000_000;
    for (let at = 0; ; at += size) {
      const r = await this.api(`/sandboxes/${this.id}/proxy/${EXECD}/files/download?path=${encodeURIComponent(remote)}`, {
        headers: { Range: `bytes=${at}-${at + size - 1}`, connection: "close" },
        signal: AbortSignal.timeout(60_000),
      });
      const b = new Uint8Array(await r.arrayBuffer());
      parts.push(b);
      const total = Number(r.headers.get("content-range")?.split("/")[1] ?? NaN);
      if (r.status !== 206 || b.length < size || at + b.length >= total) break;
    }
    await Bun.write(local, new Blob(parts));
  }

  async list(): Promise<any[]> {
    const r: any = await (await this.api(`/sandboxes?metadata=${encodeURIComponent("tool=verify")}&pageSize=100`)).json();
    return r.items ?? [];
  }
}

// Sends the checkout: tracked and new files git doesn't ignore (never .env.local, node_modules or .verify).
async function ship(c: Contract, sb: Sandbox) {
  const tgz = join(tmpdir(), `verify-src-${process.pid}.tgz`);
  const isGit = spawnSync("git", ["-C", c.root, "rev-parse"], { stdio: "ignore" }).status === 0;
  const pack = isGit
    ? `git -C ${q(c.root)} ls-files -z -co --exclude-standard | tar -C ${q(c.root)} --null --ignore-failed-read -T - -czf ${q(tgz)} 2>/dev/null`
    : `tar -C ${q(c.root)} --exclude=node_modules --exclude=.verify -czf ${q(tgz)} .`;
  spawnSync("sh", ["-c", pack]);
  if (!existsSync(tgz)) throw new Error("could not pack the checkout");
  const mb = (Bun.file(tgz).size / 1e6).toFixed(1);
  await sb.upload(tgz, "/work/src.tgz");
  rmSync(tgz, { force: true });
  if ((await sb.sh("mkdir -p /work/src && tar -xzf /work/src.tgz -C /work/src && rm /work/src.tgz", { quiet: true })).code)
    throw new Error("could not unpack the checkout in the sandbox");
  return mb;
}

async function boot(c: Contract, sb: Sandbox, kind: string, ttl: number) {
  const t = Date.now();
  step(`opensandbox (${sb.cfg.cpu ?? 4} CPU, ${sb.cfg.memory ?? "8Gi"}, ${ttl} min)`);
  await sb.create({ app: c.name, kind, checkout: cksum(c.root) }, ttl);
  const d = await sb.sh("for i in $(seq 1 180); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; tail -20 /var/log/dockerd.log; exit 1", { quiet: true });
  if (d.code) throw new Error(`Docker did not start in sandbox ${sb.id}:\n${d.text}`);
  const ready = secs(t);
  const mb = await ship(c, sb);
  say(`  ${sb.id} ready in ${ready}s, checkout ${mb} MB sent in ${(secs(t) - ready).toFixed(1)}s`);
  return secs(t);
}

const inside = (cfg: Cfg, args: string[]) => {
  const env = ["VERIFY_INSIDE=1", "VERIFY_ON=local"];
  if (process.env.VERIFY_PROGRESS) env.push(`VERIFY_PROGRESS=${q(process.env.VERIFY_PROGRESS)}`); // e.g. plain: every build step
  if (cfg.buildkit) env.push(`VERIFY_BUILDKIT=${q(cfg.buildkit)}`);
  else if (cfg.cache) env.push(`VERIFY_CACHE=${q(cfg.cache)}`);
  return `cd /work/src && ${env.join(" ")} verify ${args.map(q).join(" ")}`;
};

// Deletes the sandbox however the run ends: success, failure, Ctrl-C, or a stream that stalls and would let the
// process exit quietly (an interval keeps it alive; beforeExit catches the rest).
function guard(sb: Sandbox) {
  let done = false;
  const alive = setInterval(() => {}, 1000);
  const release = async () => { if (!done) { done = true; clearInterval(alive); await sb.delete(); } };
  const onSignal = () => { say("\n✗ interrupted: removing the sandbox"); release().then(() => process.exit(130)); };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("beforeExit", () => { if (!done) { say("✗ verify stopped early: removing the sandbox"); process.exitCode = 1; release(); } });
  return release;
}

export async function runSuites(c: Contract, cfg: Config["opensandbox"], words: string[]): Promise<boolean> {
  const sb = Sandbox.connect(cfg);
  const release = guard(sb);
  const t0 = Date.now();
  try {
    const bootS = await boot(c, sb, "run", sb.cfg.ttl_minutes ?? 60);
    const r = await sb.sh(inside(sb.cfg, ["run", ...words]), { timeoutMin: sb.cfg.ttl_minutes ?? 60 });
    step("results");
    const tgz = join(tmpdir(), `verify-out-${process.pid}.tgz`);
    await sb.sh("cd /work/src && tar -czf /work/out.tgz .verify", { quiet: true });
    await sb.download("/work/out.tgz", tgz);
    const dir = join(c.root, ".verify");
    rmSync(dir, { recursive: true, force: true });
    spawnSync("tar", ["-xzf", tgz, "-C", c.root]);
    rmSync(tgz, { force: true });
    const f = join(dir, "verify.json");
    if (existsSync(f)) {
      const j = JSON.parse(readFileSync(f, "utf8"));
      Object.assign(j, { on: "opensandbox", sandbox: { id: sb.id, boot_seconds: bootS, total_seconds: secs(t0) } });
      writeFileSync(f, JSON.stringify(j, null, 2));
    }
    say(`  total ${secs(t0)}s (sandbox ${bootS}s)`);
    return r.code === 0;
  } finally {
    await release();
  }
}

export type SandboxUp = { on: "opensandbox"; id: string; project: string; cdp?: string; open?: string; login?: string };

// Leaves a sandbox running (until its TTL) with the app and its browser up. The browser publishes CDP on the
// sandbox's own localhost; a relay on RELAY makes it reachable at the address the server gives for that port.
export async function up(c: Contract, cfg: Config["opensandbox"], ttl: number): Promise<SandboxUp> {
  const sb = Sandbox.connect(cfg);
  try {
    await boot(c, sb, "up", ttl);
    const r = await sb.sh(inside(sb.cfg, ["up", "--json"]), { timeoutMin: ttl });
    if (r.code) throw new Error("verify up failed inside the sandbox");
    const j = JSON.parse(r.text.split("\n").filter((l) => l.startsWith("{")).pop() ?? "{}");
    const u: SandboxUp = { on: "opensandbox", id: sb.id, project: j.project, open: c.open, login: c.login };
    if (j.cdp) {
      const port = j.cdp.split(":").pop();
      await sb.sh(`setsid nohup socat TCP-LISTEN:${RELAY},fork,reuseaddr TCP:127.0.0.1:${port} >/dev/null 2>&1 &`, { quiet: true });
      const ep = await sb.endpoint(RELAY);
      u.cdp = ep.startsWith("http") ? ep : `http://${ep}`;
      for (let i = 0; i < 30; i++) {
        if (await fetch(`${u.cdp}/json/version`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)) break;
        await Bun.sleep(500);
      }
    }
    mkdirSync(join(c.root, ".verify"), { recursive: true });
    writeFileSync(join(c.root, ".verify", "up.json"), JSON.stringify(u, null, 2));
    return u;
  } catch (e) {
    await sb.delete();
    throw e;
  }
}

export const down = (cfg: Config["opensandbox"], st: SandboxUp) => Sandbox.connect(cfg, st.id).delete();

export const sh = async (cfg: Config["opensandbox"], st: SandboxUp, command: string) => (await Sandbox.connect(cfg, st.id).sh(command)).code;
