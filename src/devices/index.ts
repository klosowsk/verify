// The devices verify knows: <device>/<provider> → its implementation. A device without a provider of its own is
// the app's script (devices.<name>.script).
import type { Config } from "../config";
import { androidKubernetes } from "./android-kubernetes";
import { macTart } from "./mac-tart";
import type { Device } from "./device";
import { script } from "./script";

export type { Device, DeviceContext } from "./device";

const PROVIDERS: Record<string, (cfg: any) => Device> = {
  "android/kubernetes": androidKubernetes,
  "mac/tart": macTart,
};

export function device(name: string, spec: any, cfg: Config): Device {
  if (spec.script) return script;
  const machine = cfg.devices?.[name];
  if (!machine?.provider) throw new Error(`no [devices.${name}] provider in ~/.config/verify/config.toml (${Object.keys(PROVIDERS).join(", ")})`);
  const make = PROVIDERS[`${name}/${machine.provider}`];
  if (!make) throw new Error(`no provider ${machine.provider} for ${name} (${Object.keys(PROVIDERS).join(", ")})`);
  return make(machine);
}
