// Where things run is the machine's business, not the app's: ~/.config/verify/config.toml (or VERIFY_CONFIG).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Config = {
  on: string; // the default environment; VERIFY_ON or --on override it
  watch?: boolean; // every run as with --watch (VERIFY_WATCH=1 too)
  opensandbox?: {
    api: string; // http(s)://<server>/v1 of an OpenSandbox server that allows privileged sandboxes
    key?: string; // its API key, or
    key_cmd?: string; // a command that prints it
    image: string; // the runner image (runner/), pushed where the server can pull it
    buildkit?: string; // tcp://host:port of a shared BuildKit the sandboxes build on (its cache outlives them)
    server_proxy?: boolean; // reach sandboxes through the server, for servers without an ingress gateway
    cpu?: string;
    memory?: string;
    ttl_minutes?: number;
  };
  devices?: Record<string, { provider: string; [setting: string]: unknown }>; // [devices.android] provider = "kubernetes"…
};

export function config(): Config {
  const f = process.env.VERIFY_CONFIG ?? join(homedir(), ".config", "verify", "config.toml");
  const c: any = existsSync(f) ? Bun.TOML.parse(readFileSync(f, "utf8")) : {};
  return { ...c, on: process.env.VERIFY_ON ?? c.on ?? "local" };
}
