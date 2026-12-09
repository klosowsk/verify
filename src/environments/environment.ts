// An environment is where a copy of the app runs: this machine's Docker (local.ts), a sandbox (opensandbox.ts)…
// Each one builds, starts, tests and removes copies the same way, from the same contract; main.ts and the devices
// only ever talk to this interface.
import type { Contract } from "../contract";

export type Phase = { name: string; ok: boolean; seconds: number };

// What a run leaves in .verify/verify.json (and prints with --json).
export type Result = { app: string; on: string; ok: boolean; seconds: number; phases: Phase[]; sandbox?: { id: string; boot_seconds: number } };

// A copy left running (verify up), as kept in .verify/up/up.json.
export type Up = {
  on: string; // the environment's name
  project: string; // its compose project
  id?: string; // the environment's own handle (e.g. the sandbox)
  ports: Record<string, number>; // port of the copy → where the environment publishes it
  cdp?: string; // the browser's DevTools URL, when the app has a browser
  open?: string;
  login?: string;
};

// watch: the browsers the suites open, live on a page (watch.ts).
export type RunOptions = { watch?: boolean };

export type Running = { on: string; name: string; status: string };

export interface Environment {
  readonly name: string;
  /** Builds, starts and tests a copy, then removes it, also on failure. `words` as typed (suites, then args). */
  run(c: Contract, words: string[], opts?: RunOptions): Promise<Result>;
  /** Leaves a copy running, with the app's browser if it has one, for `ttlMinutes` where that applies. */
  up(c: Contract, ttlMinutes: number): Promise<Up>;
  down(c: Contract, up: Up): Promise<void>;
  logs(c: Contract, up: Up, services: string[], follow: boolean): Promise<number>;
  exec(c: Contract, up: Up, service: string, cmd: string[]): Promise<number>;
  /** The URL at which this machine reaches a port of the copy (e.g. 3003 → http://127.0.0.1:32771). */
  reach(up: Up, port: number): Promise<string>;
  /** Copies of any app running here, for `verify ls`. */
  list(): Promise<Running[]>;
  /** Why this machine can't use it, or "" if it can (verify doctor). */
  check(): Promise<string>;
}
