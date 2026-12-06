// The `local` target: the app's compose on this machine's Docker (or a runner's, or the one inside a sandbox).
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Contract, Suite } from "./contract";
import { cksum, out, run, say, secs, step } from "./util";

export type Result = { app: string; on: string; ok: boolean; seconds: number; phases: { name: string; ok: boolean; seconds: number }[] };

const env = (project: string) => ({ COMPOSE_PROJECT_NAME: project, VERIFY_IMAGE: project, COMPOSE_PROGRESS: "quiet" });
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

// VERIFY_CACHE=<registry>/<path>: build with BuildKit's registry cache there (one ref per app and service), so a
// fresh machine (a sandbox) starts from the layers the last run made instead of from nothing.
async function cacheFiles(c: Contract, services: string[]): Promise<string[]> {
  const cache = process.env.VERIFY_CACHE;
  if (!cache) return [];
  if (await run(["docker", "buildx", "inspect", "verify"], { quiet: true })) {
    const cfg = existsSync("/etc/verify/buildkitd.toml") ? ["--buildkitd-config", "/etc/verify/buildkitd.toml"] : [];
    await run(["docker", "buildx", "create", "--name", "verify", "--driver", "docker-container", "--driver-opt", "network=host", ...cfg, "--bootstrap"], { quiet: true });
  }
  process.env.BUILDX_BUILDER = "verify";
  const lines = ["services:"];
  for (const s of services) {
    const ref = `${cache}/${c.name}-${s}:cache`;
    lines.push(`  ${s}:`, `    build:`, `      cache_from: ["type=registry,ref=${ref}"]`, `      cache_to: ["type=registry,ref=${ref},mode=max,image-manifest=true,oci-mediatypes=true,ignore-error=true"]`);
  }
  const f = join(c.root, ".verify", "cache.compose.yaml");
  mkdirSync(join(c.root, ".verify"), { recursive: true });
  writeFileSync(f, lines.join("\n") + "\n");
  return ["-f", c.file, "-f", f];
}

async function build(c: Contract, project: string, services: string[]) {
  if (!services.length) return 0;
  const files = await cacheFiles(c, services);
  const b = (svcs: string[]) => files.length
    ? run(["docker", "compose", ...files, ...c.profiles.flatMap((p) => ["--profile", p]), "build", ...svcs], { env: { ...env(project), BUILDX_BUILDER: "verify" }, cwd: c.root })
    : dc(c, project, ["build", ...svcs]);
  if (!c.serialBuild) return b(services);
  for (const s of services) { const code = await b([s]); if (code) return code; }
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
