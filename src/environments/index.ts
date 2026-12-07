// The environments verify knows, and the copy of this checkout that is up (if any), wherever it runs.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config";
import type { Contract } from "../contract";
import { stateDir } from "../util";
import type { Environment, Up } from "./environment";
import { local } from "./local";
import { opensandbox } from "./opensandbox";

export type { Environment, Result, Running, Up } from "./environment";

const ENVIRONMENTS: Record<string, (cfg: Config) => Environment> = {
  local: () => local,
  opensandbox: (cfg) => opensandbox(cfg.opensandbox),
};

export const names = Object.keys(ENVIRONMENTS);

export function environment(name: string, cfg: Config): Environment {
  const make = ENVIRONMENTS[name];
  if (!make) throw new Error(`unknown environment ${name} (${names.join(" or ")})`);
  return make(cfg);
}

// Only the ones this machine is configured for (local always is).
export const configured = (cfg: Config) => names.filter((n) => n === "local" || (cfg as any)[n]).map((n) => environment(n, cfg));

const upFile = (c: Contract) => join(stateDir(c.root), "up.json");

export function current(c: Contract, cfg: Config): { env: Environment; up: Up } | undefined {
  if (!existsSync(upFile(c))) return undefined;
  const up: Up = JSON.parse(readFileSync(upFile(c), "utf8"));
  return { env: environment(up.on, cfg), up };
}

export function remember(c: Contract, up: Up | undefined) {
  if (!up) return rmSync(upFile(c), { force: true });
  mkdirSync(stateDir(c.root), { recursive: true });
  writeFileSync(upFile(c), JSON.stringify(up, null, 2));
}
