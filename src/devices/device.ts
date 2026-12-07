// A device is where the app's client is exercised against a copy: an Android phone, a Windows or Mac desktop…
// The app declares what to do on it (x-verify devices.<name>); the machine's config says who provides it
// ([devices.<name>] provider = …). A device reaches the copy only through Environment.reach, so any device works
// with a copy in any environment.
import type { Contract } from "../contract";
import type { Environment, Up } from "../environments";

export type DeviceContext = {
  c: Contract;
  name: string; // the device's name in x-verify (android, windows…)
  spec: any; // its x-verify block
  env: Environment; // where the copy runs (or will, if none is up)
  copy: () => Promise<{ up: Up; started: boolean }>; // the copy that's up, started if there's none
  release: () => Promise<void>; // removes the copy that's up (a device calls it only for a copy it started)
};

export interface Device {
  /** Gets a device, installs the app, runs its flows against the copy, removes everything. Resolves to the exit code. */
  run(ctx: DeviceContext, args: string[]): Promise<number>;
  /** Leaves the device up, with the app installed and reaching the copy. */
  up(ctx: DeviceContext): Promise<number>;
  down(ctx: DeviceContext): Promise<number>;
  /** A command on the device that's up, from the checkout (when the device has a shell, e.g. a Mac). */
  exec?(ctx: DeviceContext, cmd: string[]): Promise<number>;
}
