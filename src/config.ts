// Where things run is the machine's business, not the app's: ~/.config/verify/config.toml (or VERIFY_CONFIG).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const TARGETS = ["local", "opensandbox"] as const;
export type Target = (typeof TARGETS)[number];

export type Config = {
  on: Target; // the default target; VERIFY_ON or --on override it
  opensandbox?: {
    api: string; // http(s)://<server>/v1 of an OpenSandbox server that allows privileged sandboxes
    key?: string; // its API key, or
    key_cmd?: string; // a command that prints it
    image: string; // the runner image (runner/), pushed where the server can pull it
    buildkit?: string; // tcp://host:port of a shared BuildKit the sandboxes build on (its cache outlives them)
    cache?: string; // or <registry>/<path>: BuildKit's registry cache, when there is no shared BuildKit
    insecure_registries?: string[]; // plain-HTTP registries Docker and BuildKit inside may use (e.g. the cache's)
    cpu?: string;
    memory?: string;
    ttl_minutes?: number;
  };
  android?: {
    pod: string; // a pod manifest for the emulator, NAME where its name goes (verify creates and deletes it)
    namespace?: string;
  };
};

export function config(): Config {
  const f = process.env.VERIFY_CONFIG ?? join(homedir(), ".config", "verify", "config.toml");
  const c: any = existsSync(f) ? Bun.TOML.parse(readFileSync(f, "utf8")) : {};
  return { ...c, on: process.env.VERIFY_ON ?? c.on ?? "local" };
}
