// The app's side of the deal: compose.test.yaml, with an `x-verify` block that says what to build, what to start,
// which suites exist and how a person gets in. Nothing in it says where things run.
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "yaml";

export type Suite = {
  name: string;
  service: string; // compose service that runs it (docker compose run)
  command?: string[]; // what to run in it; the service's own command when absent
  results?: string; // a folder in the container copied to .verify/ afterwards
  args: boolean; // whether extra arguments (after the suites) go to this suite
  log: boolean; // keep its output in .verify/<name>.log
};

export type Contract = {
  root: string;
  name: string;
  file: string;
  profiles: string[];
  network: string; // the service whose network everyone shares (and that publishes the ports)
  build: string[];
  serialBuild: boolean;
  start: string[];
  browser?: { services: string[]; port: number };
  open?: string;
  login?: string;
  logs: string[];
  suites: Record<string, Suite>;
  defaults: string[];
  devices: Record<string, any>;
  built: Set<string>; // services with a `build:`
};

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);

export function load(root: string): Contract {
  const file = join(root, "compose.test.yaml");
  if (!existsSync(file)) throw new Error(`no compose.test.yaml in ${root}`);
  const doc = parse(readFileSync(file, "utf8")) ?? {};
  const x = doc["x-verify"];
  if (!x) throw new Error(`${file} has no x-verify block (see the verify README)`);
  const services: Record<string, any> = doc.services ?? {};
  const built = new Set(Object.entries(services).filter(([, s]) => s && s.build).map(([n]) => n));

  const suites: Record<string, Suite> = {};
  for (const [name, raw] of Object.entries<any>(x.suites ?? {})) {
    if (raw?.extends) continue;
    const s = typeof raw === "string" ? { service: raw } : raw ?? {};
    const service = s.service ?? name;
    if (!services[service]) throw new Error(`suite ${name}: no service ${service} in compose.test.yaml`);
    suites[name] = {
      name,
      service,
      command: s.command ? (Array.isArray(s.command) ? s.command.map(String) : ["sh", "-c", String(s.command)]) : undefined,
      results: s.results,
      args: s.args ?? false,
      log: s.log ?? !s.results,
    };
  }
  for (const [name, raw] of Object.entries<any>(x.suites ?? {})) {
    if (raw?.extends) {
      const base = suites[raw.extends];
      if (!base) throw new Error(`suite ${name} extends unknown suite ${raw.extends}`);
      suites[name] = { ...base, name, command: [...(base.command ?? []), ...list(raw["add-args"])] };
    }
  }

  const b = x.browser === false ? undefined : x.browser ?? (services.browser && services.cdp ? {} : undefined);
  return {
    root,
    file,
    name: x.name ?? basename(root),
    profiles: list(x.profiles ?? ["tests"]),
    network: x.network ?? "postgres",
    build: list(x.build),
    serialBuild: x["serial-build"] ?? false,
    start: list(x.start),
    browser: b ? { services: list(b.services ?? ["browser", "cdp"]), port: Number(b.port ?? 9223) } : undefined,
    open: x.open,
    login: x.login,
    logs: list(x.logs ?? x.start),
    suites,
    defaults: list(x.default ?? Object.keys(suites).filter((n) => !(x.suites[n] as any)?.extends)),
    devices: x.devices ?? {},
    built,
  };
}

// `verify smoke e2e -g x` → suites [smoke, e2e], args [-g, x]. `all` means the defaults.
export function pickSuites(c: Contract, words: string[]): { suites: Suite[]; args: string[] } {
  const names: string[] = [];
  let i = 0;
  for (; i < words.length; i++) {
    const w = words[i];
    if (w === "--") { i++; break; }
    if (w === "all") { names.push(...c.defaults); continue; }
    if (c.suites[w]) { names.push(w); continue; }
    break;
  }
  const args = words.slice(i);
  const chosen = [...new Set(names.length ? names : c.defaults)].map((n) => c.suites[n]);
  if (args.length && !chosen.some((s) => s.args))
    throw new Error(`no chosen suite takes arguments (${args.join(" ")}); suites: ${Object.keys(c.suites).join(", ")}`);
  return { suites: chosen, args };
}
