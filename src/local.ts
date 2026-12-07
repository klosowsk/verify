// The `local` target: the app's compose on this machine's Docker (or a runner's, or the one inside a sandbox).
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Contract, Suite } from "./contract";
import { cksum, out, run, say, secs, step } from "./util";

export type Result = { app: string; on: string; ok: boolean; seconds: number; phases: { name: string; ok: boolean; seconds: number }[] };

const env = (project: string) => ({ COMPOSE_PROJECT_NAME: project, VERIFY_IMAGE: project, COMPOSE_PROGRESS: process.env.VERIFY_PROGRESS ?? "quiet" });
const dc = (c: Contract, project: string, args: string[], extra: { tee?: string; quiet?: boolean } = {}) =>
  run(["docker", "compose", "-f", c.file, ...c.profiles.flatMap((p) => ["--profile", p]), ...args], { env: env(project), cwd: c.root, ...extra });
const dcOut = (c: Contract, project: string, args: string[]) =>
  out(["docker", "compose", "-f", c.file, ...c.profiles.flatMap((p) => ["--profile", p]), ...args], { env: env(project), cwd: c.root });

export const upProject = (c: Contract) => `${c.name}-qa-${cksum(c.root)}`;

async function clean(c: Contract, project: string) {
  await dc(c, project, ["down", "-v", "--remove-orphans", "--rmi", "local"], { quiet: true });
  // Images named after VERIFY_IMAGE (some apps add -api, -web…).
  const imgs = out(["docker", "images", "--format", "{{.Repository}}:{{.Tag}}"]).split("\n").filter((i) => i.startsWith(project));
  if (imgs.length) await run(["docker", "image", "rm", ...imgs], { quiet: true });
}

function toBuild(c: Contract, extra: string[]) {
  return [...new Set([...c.build, ...extra.filter((s) => c.built.has(s))])];
}

// Which BuildKit builds, set by the opensandbox target inside a sandbox (both are optional; default: Docker's own):
//   VERIFY_BUILDKIT=tcp://host:port  a shared, long-lived BuildKit: its cache survives between sandboxes
//   VERIFY_CACHE=<registry>/<path>   a BuildKit of the sandbox's own, with its cache kept in a registry
// Returns the extra compose files and environment for `docker compose build`.
async function builder(c: Contract, services: string[]): Promise<{ files: string[]; env: Record<string, string> }> {
  const remote = process.env.VERIFY_BUILDKIT, cache = process.env.VERIFY_CACHE;
  if (!remote && !cache) return { files: ["-f", c.file], env: {} };
  if (await run(["docker", "buildx", "inspect", "verify"], { quiet: true })) {
    const create = remote
      ? ["--driver", "remote", remote]
      : ["--driver", "docker-container", "--driver-opt", "network=host",
         ...(existsSync("/etc/verify/buildkitd.toml") ? ["--buildkitd-config", "/etc/verify/buildkitd.toml"] : [])];
    await run(["docker", "buildx", "create", "--name", "verify", ...create, "--bootstrap"], { quiet: true });
  }
  if (remote) return { files: ["-f", c.file], env: { BUILDX_BUILDER: "verify" } };
  const lines = ["services:"];
  for (const s of services) {
    const ref = `${cache}/${c.name}-${s}:cache`;
    lines.push(`  ${s}:`, `    build:`, `      cache_from: ["type=registry,ref=${ref}"]`,
      `      cache_to: ["type=registry,ref=${ref},mode=max,image-manifest=true,oci-mediatypes=true,ignore-error=true"]`);
  }
  const f = join(c.root, ".verify", "cache.compose.yaml");
  mkdirSync(join(c.root, ".verify"), { recursive: true });
  writeFileSync(f, lines.join("\n") + "\n");
  return { files: ["-f", c.file, "-f", f], env: { BUILDX_BUILDER: "verify" } };
}

async function build(c: Contract, project: string, services: string[]) {
  if (!services.length) return 0;
  const b = await builder(c, services);
  const one = (svcs: string[]) =>
    run(["docker", "compose", ...b.files, ...c.profiles.flatMap((p) => ["--profile", p]), "build", ...svcs], { env: { ...env(project), ...b.env }, cwd: c.root });
  if (!c.serialBuild) return one(services);
  for (const s of services) { const code = await one([s]); if (code) return code; }
  return 0;
}

export async function runSuites(c: Contract, suites: Suite[], args: string[]): Promise<Result> {
  const project = `${c.name}-verify-${process.pid}`;
  const dir = join(c.root, ".verify");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  const res: Result = { app: c.name, on: process.env.VERIFY_INSIDE ? "opensandbox" : "local", ok: false, seconds: 0, phases: [] };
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
    let failed = false;
    for (const s of suites) {
      if (interrupted) break;
      const extra = s.args ? args : [];
      const cmd = [...(s.command ?? []), ...extra];
      const code = await phase(s.name, async () => {
        if (!s.results) return dc(c, project, ["run", "--rm", "-T", s.service, ...cmd], { tee: s.log ? join(dir, `${s.name}.log`) : undefined });
        const name = `${project}-${s.name}`;
        const code = await dc(c, project, ["run", "-T", "--name", name, s.service, ...cmd], { tee: s.log ? join(dir, `${s.name}.log`) : undefined });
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
    res.seconds = secs(t0);
    writeFileSync(join(dir, "verify.json"), JSON.stringify(res, null, 2));
    say(res.ok ? `✓ verified in ${res.seconds}s` : `✗ failed after ${res.seconds}s: see .verify/`);
  }
}

export type Up = { on: "local"; project: string; cdp?: string; open?: string; login?: string };

export async function up(c: Contract): Promise<Up> {
  const project = upProject(c);
  const services = [...c.start, ...(c.browser?.services ?? [])];
  step("building");
  if (await build(c, project, toBuild(c, []))) throw new Error("build failed");
  step("starting");
  if (await dc(c, project, ["up", "-d", "--wait", "--no-build", ...services])) throw new Error("start failed (verify logs)");
  const cdp = c.browser ? dcOut(c, project, ["port", c.network, String(c.browser.port)]) : undefined;
  const u: Up = { on: "local", project, cdp: cdp ? `http://${cdp}` : undefined, open: c.open, login: c.login };
  mkdirSync(join(c.root, ".verify"), { recursive: true });
  writeFileSync(join(c.root, ".verify", "up.json"), JSON.stringify(u, null, 2));
  return u;
}

// The host port where `network` publishes a port of the copy (e.g. 3003 → 32771), or "" if it doesn't.
export const publishedPort = (c: Contract, project: string, port: number) =>
  dcOut(c, project, ["port", c.network, String(port)]).split(":").pop() ?? "";

export async function down(c: Contract) {
  await clean(c, upProject(c));
  rmSync(join(c.root, ".verify", "up.json"), { force: true });
}

export const logs = (c: Contract, services: string[], follow: boolean) =>
  dc(c, upProject(c), ["logs", ...(follow ? ["-f"] : []), ...(services.length ? services : c.logs)]);

export const exec = (c: Contract, service: string, cmd: string[]) => dc(c, upProject(c), ["exec", "-T", service, ...cmd]);

export function upState(c: Contract): any {
  const f = join(c.root, ".verify", "up.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : undefined;
}

export function list(): { project: string; status: string }[] {
  const raw = out(["docker", "compose", "ls", "--format", "json"]);
  if (!raw) return [];
  return JSON.parse(raw)
    .filter((p: any) => /-(qa|verify)-\d+$/.test(p.Name))
    .map((p: any) => ({ project: p.Name, status: p.Status }));
}
