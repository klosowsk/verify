// Any device as the app's own script (x-verify devices.<name>.script), run from the repo root with the arguments
// given: `verify device windows up` runs `<script> up`.
import { spawnSync } from "node:child_process";
import type { Device, DeviceContext } from "./device";

const call = ({ c, spec }: DeviceContext, args: string[]) =>
  Promise.resolve(spawnSync(`${c.root}/${spec.script}`, args, { cwd: c.root, stdio: "inherit" }).status ?? 1);

export const script: Device = {
  run: (ctx, args) => call(ctx, args),
  up: (ctx) => call(ctx, ["up"]),
  down: (ctx) => call(ctx, ["down"]),
};
