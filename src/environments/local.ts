// `local`: the app's compose on this machine's Docker (or a CI runner's, or the one inside a sandbox).
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pickSuites, type Contract } from "../contract";
import { cksum, clearResults, has, out, resultsDir, run, say, secs, stateDir, step } from "../util";
import { prepareWatch, WATCH_PORT } from "../watch";
import type { Environment, Result, Up } from "./environment";

const env = (project: string) => ({ COMPOSE_PROJECT_NAME: project, VERIFY_IMAGE: project, COMPOSE_PROGRESS: process.env.VERIFY_PROGRESS ?? "quiet" });
const exposed = (c: Contract) => join(stateDir(c.root), "expose.compose.yaml");
// Extra compose files of a run (verify run --watch), by compose project.
const extraFiles: Record<string, string[]> = {};
const compose = (c: Contract, project?: string) => [
  "docker", "compose", "-f", c.file, ...(existsSync(exposed(c)) ? ["-f", exposed(c)] : []),
  ...(extraFiles[project ?? ""] ?? []).flatMap((f) => ["-f", f]), ...c.profiles.flatMap((p) => ["--profile", p]),
];
const dc = (c: Contract, project: string, args: string[], extra: { tee?: string; quiet?: boolean; env?: Record<string, string> } = {}) =>
  run([...compose(c, project), ...args], { cwd: c.root, ...extra, env: { ...env(project), ...extra.env } });
const dcOut = (c: Contract, project: string, args: string[]) => out([...compose(c, project), ...args], { env: env(project), cwd: c.root });

// One per checkout, so several checkouts of an app can each have theirs up.
const upProject = (c: Contract) => `${c.name}-qa-${cksum(c.root)}`;

async function clean(c: Contract, project: string) {
  await dc(c, project, ["down", "-v", "--remove-orphans", "--rmi", "local"], { quiet: true });
  // Images named after VERIFY_IMAGE (some apps add -api, -web…).
  const imgs = out(["docker", "images", "--format", "{{.Repository}}:{{.Tag}}"]).split("\n").filter((i) => i.startsWith(project));
  if (imgs.length) await run(["docker", "image", "rm", ...imgs], { quiet: true });
}

// What to build: the contract's list, plus the images the chosen suites need.
const toBuild = (c: Contract, services: string[]) => [...new Set([...c.build, ...services.filter((s) => c.built.has(s))])];

// VERIFY_BUILDKIT=tcp://host:port builds on a shared, long-lived BuildKit, whose cache outlives this machine
// (the opensandbox environment sets it inside its sandboxes). Without it, Docker's own builder.
async function build(c: Contract, project: string, services: string[]) {
  if (!services.length) return 0;
  const remote = process.env.VERIFY_BUILDKIT;
  if (remote && (await run(["docker", "buildx", "inspect", "verify"], { quiet: true })))
    await run(["docker", "buildx", "create", "--name", "verify", "--driver", "remote", remote, "--bootstrap"], { quiet: true });
  const builder = remote ? { BUILDX_BUILDER: "verify" } : undefined;
  const one = (svcs: string[]) => dc(c, project, ["build", ...svcs], { env: builder });
  if (!c.serialBuild) return one(services);
  for (const s of services) { const code = await one([s]); if (code) return code; }
  return 0;
}

// Apps publish their ports on 127.0.0.1, for the machine they run on only. VERIFY_EXPOSE (set inside a sandbox, whose
// only way in is its environment's gateway) publishes them on every address instead, so the gateway reaches them.
function expose(c: Contract, project: string) {
  rmSync(exposed(c), { force: true });
  if (!process.env.VERIFY_EXPOSE) return;
  const ports = JSON.parse(dcOut(c, project, ["config", "--format", "json"])).services?.[c.network]?.ports ?? [];
  const lines = ["services:", `  ${c.network}:`, "    ports: !override"];
  for (const p of ports) lines.push(`      - { target: ${p.target}${p.published ? `, published: "${p.published}"` : ""}, protocol: ${p.protocol ?? "tcp"} }`);
  mkdirSync(stateDir(c.root), { recursive: true });
  writeFileSync(exposed(c), lines.join("\n") + "\n");
}

// Where `network` publishes each port of the copy: { "3003": 32771, "9223": 32772 }.
function published(c: Contract, project: string): Record<string, number> {
  const ports: Record<string, number> = {};
  for (const line of dcOut(c, project, ["ps", "--format", "json", c.network]).split("\n").filter(Boolean))
    for (const p of JSON.parse(line).Publishers ?? []) if (p.PublishedPort) ports[p.TargetPort] = p.PublishedPort;
  return ports;
}

export const local: Environment = {
  name: "local",

  async run(c, words, opts) {
    const { suites, args } = pickSuites(c, words);
    const project = `${c.name}-verify-${process.pid}`;
    const dir = resultsDir(c.root);
    clearResults(c.root);
    if (opts?.watch) {
      const watched = suites.filter((s) => s.command).map((s) => s.service);
      if (!watched.length) say("  --watch: no chosen suite has a command in x-verify: nothing to watch");
      else extraFiles[project] = [prepareWatch(c, dir, watched)];
    }
    const t0 = Date.now();
    const res: Result = { app: c.name, on: process.env.VERIFY_INSIDE ?? "local", ok: false, seconds: 0, phases: [] };
    const phase = async (name: string, f: () => Promise<number>) => {
      step(name);
      const t = Date.now();
      const code = await f();
      res.phases.push({ name, ok: code === 0, seconds: secs(t) });
      return code;
    };
    let interrupted = false;
    const stop = () => { interrupted = true; };
    process.on("SIGINT", stop); process.on("SIGTERM", stop);
    try {
      if (await phase("building", () => build(c, project, toBuild(c, suites.map((s) => s.service))))) return res;
      if (await phase("starting", () => dc(c, project, ["up", "-d", "--wait", "--no-build", ...c.start]))) return res;
      // Inside a sandbox the outer verify prints the gateway's address instead.
      if (extraFiles[project] && !process.env.VERIFY_INSIDE) {
        const port = published(c, project)[WATCH_PORT];
        const host = out(["sh", "-c", "ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i==\"src\") print $(i+1)}'"]) || "127.0.0.1";
        if (port) say(`  watch the browsers: http://${host}:${port}/`);
      }
      let failed = false;
      for (const s of suites) {
        if (interrupted) break;
        const cmd = [...(s.command ?? []), ...(s.args ? args : [])];
        const tee = s.log ? join(dir, `${s.name}.log`) : undefined;
        const code = await phase(s.name, async () => {
          if (!s.results) return dc(c, project, ["run", "--rm", "-T", s.service, ...cmd], { tee });
          const name = `${project}-${s.name}`;
          const code = await dc(c, project, ["run", "-T", "--name", name, s.service, ...cmd], { tee });
          await run(["docker", "cp", "-q", `${name}:${s.results}/.`, `${dir}/`], { quiet: true });
          await run(["docker", "rm", "-f", name], { quiet: true });
          return code;
        });
        if (code) failed = true;
      }
      res.ok = !failed && !interrupted;
      return res;
    } finally {
      await dc(c, project, ["logs", "--no-color", ...c.logs], { tee: join(dir, "services.log"), quiet: true });
      await clean(c, project);
      delete extraFiles[project];
      res.seconds = secs(t0);
      writeFileSync(join(dir, "verify.json"), JSON.stringify(res, null, 2));
      say(res.ok ? `✓ verified in ${res.seconds}s` : `✗ failed after ${res.seconds}s: see .verify/`);
    }
  },

  async up(c) {
    const project = upProject(c);
    expose(c, project);
    step("building");
    if (await build(c, project, toBuild(c, []))) throw new Error("build failed");
    step("starting");
    if (await dc(c, project, ["up", "-d", "--wait", "--no-build", ...c.start, ...(c.browser?.services ?? [])]))
      throw new Error("start failed (verify logs)");
    const ports = published(c, project);
    const cdp = c.browser && ports[c.browser.port] ? `http://127.0.0.1:${ports[c.browser.port]}` : undefined;
    return { on: "local", project, ports, cdp, open: c.open, login: c.login };
  },

  down: (c, up) => clean(c, up.project),
  logs: (c, up, services, follow) => dc(c, up.project, ["logs", ...(follow ? ["-f"] : []), ...(services.length ? services : c.logs)]),
  exec: (c, up, service, cmd) => dc(c, up.project, ["exec", "-T", service, ...cmd]),

  async reach(up, port) {
    if (!up.ports[port]) throw new Error(`port ${port} isn't published by the copy (compose.test.yaml)`);
    return `http://127.0.0.1:${up.ports[port]}`;
  },

  async list() {
    if (!has("docker")) return [];
    const raw = out(["docker", "compose", "ls", "--format", "json"]);
    return (raw ? JSON.parse(raw) : [])
      .filter((p: any) => /-(qa|verify)-\d+$/.test(p.Name))
      .map((p: any) => ({ on: "local", name: p.Name, status: p.Status }));
  },

  async check() {
    if (!has("docker")) return "no docker";
    return (await run(["docker", "info"], { quiet: true })) ? "docker isn't running or isn't reachable" : "";
  },
};
