// The `android` device: a throwaway emulator (a pod the machine's config describes), with the app installed and its
// copy (verify up, local target) reachable from the phone's localhost through adb reverse. The app declares:
//
//   devices:
//     android:
//       app: bin/mobile-apk path        # prints the path of the APK to install
//       reach: [3003, 9000]             # ports of the copy the phone sees on its own localhost
//       dev-server:                     # optional: a bundler run here, from the checkout (e.g. Metro)
//         cwd: apps/mobile
//         run: npx expo start --dev-client --port {port} --localhost
//         ready: /apps/mobile/index.bundle?platform=android&dev=true   # requested until it answers
//       flows: apps/mobile/.maestro     # Maestro flows `verify device android` runs
//       flow-env: { METRO_URL: "{dev-server-url-encoded}" }   # also {port}, {dev-server-url}
//
// Placeholders are in braces, not $VARS: compose interpolates $ everywhere in the file, x- blocks included.
//
// The machine's config ([android] pod = a pod manifest with NAME in it, namespace) says where the emulator runs.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config";
import type { Contract } from "./contract";
import * as local from "./local";
import { cksum, die, has, out, run, say, step } from "./util";

type State = { pod: string; namespace: string; serial?: string; devServerPid?: number; port?: number; startedCopy: boolean };

const sh = (cmd: string[]) => out(cmd);
const adb = (serial: string, ...args: string[]) => run(["adb", "-s", serial, ...args], { quiet: true });

function expand(v: string, vars: Record<string, string>) {
  return v.replace(/\{([a-z-]+)\}/g, (m, k) => vars[k] ?? m);
}

function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  return p;
}

async function until(what: string, tries: number, ms: number, ok: () => Promise<boolean> | boolean) {
  for (let i = 0; i < tries; i++) { if (await ok()) return; await Bun.sleep(ms); }
  throw new Error(`timed out waiting for ${what}`);
}

export async function device(c: Contract, cfg: Config["android"], words: string[]): Promise<number> {
  const d = c.devices.android;
  if (!d?.app) die("x-verify.devices.android has no `app` (the command that prints the APK path)");
  if (!cfg?.pod) die("no [android] pod in ~/.config/verify/config.toml (the emulator pod's manifest)");
  for (const bin of ["kubectl", "adb", ...(d.flows ? ["maestro"] : [])]) if (!has(bin)) die(`verify device android needs ${bin}`);

  const mode = words[0] === "up" || words[0] === "down" ? words.shift()! : "run";
  const dir = join(c.root, ".verify", "android");
  const stateFile = join(c.root, ".verify", "android.json");
  const ns = cfg!.namespace ?? "default";

  const teardown = async (st: State) => {
    if (st.serial) await run(["adb", "disconnect", st.serial], { quiet: true });
    if (st.devServerPid) try { process.kill(-st.devServerPid); } catch {}
    await run(["kubectl", "delete", "pod", "-n", st.namespace, st.pod, "--ignore-not-found", "--wait=false"], { quiet: true });
    if (st.startedCopy) await local.down(c);
    rmSync(stateFile, { force: true });
  };

  if (mode === "down") {
    if (existsSync(stateFile)) await teardown(JSON.parse(readFileSync(stateFile, "utf8")));
    say("✓ removed");
    return 0;
  }
  if (existsSync(stateFile)) die("the android device is already up (verify device android down first)");
  if (local.upState(c)?.on === "opensandbox") die("the android device reaches a local copy for now: verify down, then retry");

  mkdirSync(dir, { recursive: true });
  const st: State = { pod: `${c.name}-android-${cksum(c.root)}`, namespace: ns, startedCopy: false };
  const save = () => writeFileSync(stateFile, JSON.stringify(st, null, 2));
  try {
    step("the app's APK");
    const apk = sh(["sh", "-c", `cd '${c.root}' && ${d.app}`]).split("\n").pop()!;
    if (!apk || !existsSync(apk)) throw new Error(`\`${d.app}\` printed no APK path`);

    step(`emulator ${st.pod}`);
    const manifest = readFileSync(cfg!.pod.replace(/^~/, homedir()), "utf8").replaceAll("NAME", st.pod);
    const p = Bun.spawnSync(["kubectl", "apply", "-n", ns, "-f", "-"], { stdin: new TextEncoder().encode(manifest) });
    if (p.exitCode) throw new Error(`kubectl apply: ${p.stderr.toString()}`);
    save();

    if (!local.upState(c)) {
      step("the copy (verify up)");
      st.startedCopy = true; save();
      await local.up(c);
    }
    const project = local.upProject(c);
    const reach = (d.reach ?? []).map((port: number) => ({ port, at: local.publishedPort(c, project, port) }));
    for (const r of reach) if (!r.at) throw new Error(`port ${r.port} isn't published by ${c.network} in compose.test.yaml`);

    const vars: Record<string, string> = {};
    if (d["dev-server"]) {
      const ds = d["dev-server"];
      st.port = freePort();
      vars.port = String(st.port);
      vars["dev-server-url"] = `http://localhost:${st.port}`;
      vars["dev-server-url-encoded"] = encodeURIComponent(vars["dev-server-url"]);
      step(`dev server on :${st.port}`);
      const log = openSync(join(dir, "dev-server.log"), "w");
      const child = spawn("sh", ["-c", expand(ds.run, vars)], { cwd: join(c.root, ds.cwd ?? "."), detached: true, stdio: ["ignore", log, log], env: { ...process.env, CI: "1" } });
      child.unref();
      st.devServerPid = child.pid; save();
      if (ds.ready) {
        const url = `${vars["dev-server-url"]}${ds.ready}`;
        await until("the dev server (see .verify/android/dev-server.log)", 150, 2000, () => fetch(url).then((r) => r.ok, () => false));
      }
    }

    step("waiting for the emulator");
    if (await run(["kubectl", "wait", "-n", ns, `pod/${st.pod}`, "--for=condition=Ready", "--timeout=600s"], { quiet: true }))
      throw new Error(`the emulator did not start (kubectl describe pod -n ${ns} ${st.pod})`);
    st.serial = `${sh(["kubectl", "get", "pod", "-n", ns, st.pod, "-o", "jsonpath={.status.podIP}"])}:5555`; save();
    // The first tries are refused while adbd starts; later ones may answer "already connected to …".
    await until("adb", 60, 2000, () => /\bconnected to\b/.test(sh(["adb", "connect", st.serial!])));
    await until("Android to boot", 120, 3000, () => sh(["adb", "-s", st.serial!, "shell", "getprop", "sys.boot_completed"]) === "1");
    for (const k of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) await adb(st.serial, "shell", "settings", "put", "global", k, "0");
    if (await adb(st.serial, "install", "-r", "-g", apk)) throw new Error("adb install failed");
    for (const r of reach) await adb(st.serial, "reverse", `tcp:${r.port}`, `tcp:${r.at}`);
    if (st.port) await adb(st.serial, "reverse", `tcp:${st.port}`, `tcp:${st.port}`);

    const flowEnv = Object.entries<string>(d["flow-env"] ?? {}).flatMap(([k, v]) => ["-e", `${k}=${expand(v, vars)}`]);
    if (mode === "up") {
      say(`✓ android up (verify device android down to remove it)`);
      say(`device   ${st.serial}   (agent-device --serial ${st.serial}, maestro --device ${st.serial}, adb -s ${st.serial})`);
      say(`screen   kubectl port-forward -n ${ns} pod/${st.pod} <port>:6080, then http://<this machine>:<port>`);
      if (flowEnv.length) say(`flows    maestro --device ${st.serial} test ${d.flows ?? "<flow>"} ${flowEnv.join(" ")}`);
      return 0;
    }
    if (!d.flows) { say("✓ android ready, no flows declared"); return 0; }
    step("flows");
    const code = await run(["maestro", "--device", st.serial, "test", join(c.root, d.flows), ...flowEnv, "--test-output-dir", join(dir, "maestro"), ...words]);
    say(code === 0 ? "✓ verified (android)" : "✗ failed: see .verify/android/");
    return code;
  } catch (e) {
    say(`✗ ${(e as Error).message}`);
    await teardown(st);
    return 1;
  } finally {
    if (mode === "run" && existsSync(stateFile)) await teardown(st);
  }
}
