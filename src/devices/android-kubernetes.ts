// android, provided by Kubernetes: a throwaway emulator pod (e.g. https://github.com/budtmo/docker-android, which
// needs /dev/kvm on the node), driven with adb from here. The phone sees the copy's ports on its own localhost
// (adb reverse), wherever the copy runs. The app declares:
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
// The machine's config says where the emulator runs:
//
//   [devices.android]
//   provider = "kubernetes"
//   pod = "~/.config/verify/android-emulator.yaml"   # a pod manifest, NAME where its name goes; adb on port 5555
//   namespace = "android"
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cksum, has, out, resultsDir, run, say, stateDir, step } from "../util";
import type { Device, DeviceContext } from "./device";

type Machine = { pod: string; namespace?: string };
type State = { pod: string; namespace: string; serial?: string; devServerPid?: number; port?: number; startedCopy?: boolean };

const adb = (serial: string, ...args: string[]) => run(["adb", "-s", serial, ...args], { quiet: true });
const expand = (v: string, vars: Record<string, string>) => v.replace(/\{([a-z-]+)\}/g, (m, k) => vars[k] ?? m);
const isHere = (url: string) => ["127.0.0.1", "localhost"].includes(new URL(url).hostname);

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

// A port here that forwards HTTP to a copy elsewhere (adb reverse only reaches this machine). Lives as long as this
// process, so only `run` can use it. No WebSocket.
function relay(target: string): number {
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.delete("host");
      return fetch(target + u.pathname + u.search, { method: req.method, headers, body: req.body, redirect: "manual" });
    },
  });
  return s.port!;
}

export function androidKubernetes(machine: Machine): Device {
  if (!machine.pod) throw new Error("no pod in [devices.android] of ~/.config/verify/config.toml (the emulator pod's manifest)");
  const ns = machine.namespace ?? "default";
  const stateFile = (ctx: DeviceContext) => join(stateDir(ctx.c.root), "android.json");

  const teardown = async (ctx: DeviceContext, st: State) => {
    if (st.serial) await run(["adb", "disconnect", st.serial], { quiet: true });
    if (st.devServerPid) try { process.kill(-st.devServerPid); } catch {}
    await run(["kubectl", "delete", "pod", "-n", st.namespace, st.pod, "--ignore-not-found", "--wait=false"], { quiet: true });
    if (st.startedCopy) await ctx.release();
    rmSync(stateFile(ctx), { force: true });
  };

  // Everything up to "the app is installed and reaches the copy". Returns what the flows need.
  async function start(ctx: DeviceContext, st: State, keep: boolean) {
    const { c, spec: d } = ctx;
    if (!d.app) throw new Error("x-verify.devices.android has no `app` (the command that prints the APK path)");
    for (const bin of ["kubectl", "adb", ...(d.flows ? ["maestro"] : [])]) if (!has(bin)) throw new Error(`verify device android needs ${bin}`);
    const dir = join(resultsDir(c.root), "android");
    mkdirSync(dir, { recursive: true });
    mkdirSync(stateDir(c.root), { recursive: true });
    const save = () => writeFileSync(stateFile(ctx), JSON.stringify(st, null, 2));

    step("the app's APK");
    const apk = out(["sh", "-c", `cd '${c.root}' && ${d.app}`]).split("\n").pop()!;
    if (!apk || !existsSync(apk)) throw new Error(`\`${d.app}\` printed no APK path`);

    step(`emulator ${st.pod}`);
    const manifest = readFileSync(machine.pod.replace(/^~/, homedir()), "utf8").replaceAll("NAME", st.pod);
    const p = Bun.spawnSync(["kubectl", "apply", "-n", ns, "-f", "-"], { stdin: new TextEncoder().encode(manifest) });
    if (p.exitCode) throw new Error(`kubectl apply: ${p.stderr.toString()}`);
    save();

    // The copy, wherever it runs; each port the phone needs becomes a port on this machine.
    const { up, started } = await ctx.copy();
    st.startedCopy = started; save();
    const reach: { port: number; here: number }[] = [];
    for (const port of d.reach ?? []) {
      const url = await ctx.env.reach(up, port);
      if (!isHere(url) && keep) throw new Error(`the copy is on ${up.on}: \`verify device android up\` needs a local copy (plain \`verify device android\` works)`);
      reach.push({ port, here: isHere(url) ? Number(new URL(url).port) : relay(url) });
    }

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
    st.serial = `${out(["kubectl", "get", "pod", "-n", ns, st.pod, "-o", "jsonpath={.status.podIP}"])}:5555`; save();
    // The first tries are refused while adbd starts; later ones may answer "already connected to …".
    await until("adb", 60, 2000, () => /\bconnected to\b/.test(out(["adb", "connect", st.serial!])));
    await until("Android to boot", 120, 3000, () => out(["adb", "-s", st.serial!, "shell", "getprop", "sys.boot_completed"]) === "1");
    for (const k of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) await adb(st.serial, "shell", "settings", "put", "global", k, "0");
    if (await adb(st.serial, "install", "-r", "-g", apk)) throw new Error("adb install failed");
    for (const r of reach) await adb(st.serial, "reverse", `tcp:${r.port}`, `tcp:${r.here}`);
    if (st.port) await adb(st.serial, "reverse", `tcp:${st.port}`, `tcp:${st.port}`);

    const flowEnv = Object.entries<string>(d["flow-env"] ?? {}).flatMap(([k, v]) => ["-e", `${k}=${expand(v, vars)}`]);
    return { dir, flowEnv, serial: st.serial };
  }

  const fresh = (ctx: DeviceContext): State => {
    if (existsSync(stateFile(ctx))) throw new Error("the android device is already up (verify device android down first)");
    return { pod: `${ctx.c.name}-android-${cksum(ctx.c.root)}`, namespace: ns };
  };

  return {
    async run(ctx, args) {
      const st = fresh(ctx);
      try {
        const { dir, flowEnv, serial } = await start(ctx, st, false);
        if (!ctx.spec.flows) { say("✓ android ready, no flows declared"); return 0; }
        step("flows");
        const code = await run(["maestro", "--device", serial, "test", join(ctx.c.root, ctx.spec.flows), ...flowEnv, "--test-output-dir", join(dir, "maestro"), ...args]);
        say(code === 0 ? "✓ verified (android)" : "✗ failed: see .verify/android/");
        return code;
      } catch (e) {
        say(`✗ ${(e as Error).message}`);
        return 1;
      } finally {
        await teardown(ctx, st);
      }
    },

    async up(ctx) {
      const st = fresh(ctx);
      try {
        const { flowEnv, serial } = await start(ctx, st, true);
        say(`✓ android up (verify device android down to remove it)`);
        say(`device   ${serial}   (agent-device --serial ${serial}, maestro --device ${serial}, adb -s ${serial})`);
        say(`screen   kubectl port-forward -n ${ns} pod/${st.pod} <port>:6080, then http://<this machine>:<port>`);
        if (flowEnv.length) say(`flows    maestro --device ${serial} test ${ctx.spec.flows ?? "<flow>"} ${flowEnv.join(" ")}`);
        return 0;
      } catch (e) {
        say(`✗ ${(e as Error).message}`);
        await teardown(ctx, st);
        return 1;
      }
    },

    async down(ctx) {
      if (existsSync(stateFile(ctx))) await teardown(ctx, JSON.parse(readFileSync(stateFile(ctx), "utf8")));
      say("✓ removed");
      return 0;
    },
  };
}
