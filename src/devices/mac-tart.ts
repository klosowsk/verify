// mac, provided by Tart (https://tart.run) on a Mac reached over SSH: a throwaway clone of a prepared macOS VM for
// each use (an APFS clone: instant, and it starts with the base's tools and caches). The checkout is copied there,
// the app's own commands run in it, and .verify/ comes back. The app declares:
//
//   devices:
//     mac:
//       setup: scripts/mac-test.sh up    # first, on the fresh Mac (tools, backend, the app)
//       run: scripts/mac-test.sh e2e     # what `verify device mac [args…]` runs, with the args
//
// The machine's config says which Mac and which VM to clone:
//
//   [devices.mac]
//   provider = "tart"
//   host = "me@my-mac.local"     # the Mac with Tart, by SSH (with nc and this machine's key)
//   base = "macos-base"          # a stopped VM to clone: SSH with this machine's key, sudo without a password
//   tart = "tart"                # tart's path there (default: tart)
//   user = "admin"               # in the VM (default: admin)
//   max = 2                      # macOS VMs running at once on that Mac: Apple's license allows two
//   env = { AGENT_DEVICE_MACOS_APP_BACKEND = "native" }   # set for every command there
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cksum, clearResults, q, run, say, secs, stateDir, step } from "../util";
import type { Device, DeviceContext } from "./device";

type Machine = { host: string; base: string; tart?: string; user?: string; max?: number; cpu?: number; memory?: number; env?: Record<string, string> };
type State = { vm: string };

export function macTart(m: Machine): Device {
  if (!m.host || !m.base) throw new Error("[devices.mac] needs host and base in ~/.config/verify/config.toml");
  const tart = m.tart ?? "tart", user = m.user ?? "admin", max = m.max ?? 2;
  const onHost = (cmd: string, quiet = true) => run(["ssh", "-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", m.host, cmd], { quiet });
  const stateFile = (ctx: DeviceContext) => join(stateDir(ctx.c.root), "mac.json");
  const dir = (ctx: DeviceContext) => ctx.c.name; // the checkout's folder in the VM's home

  // ssh into the VM through the Mac (the VM's address is only reachable from there), as a script rsync can use too.
  const sshScript = (ctx: DeviceContext, vm: string) => {
    mkdirSync(stateDir(ctx.c.root), { recursive: true });
    const f = join(stateDir(ctx.c.root), `ssh-${vm}`);
    const proxy = `ssh -o BatchMode=yes ${m.host} ${q(`nc $(${tart} ip ${vm}) 22`)}`;
    writeFileSync(f, `#!/bin/sh\nexec ssh -o ${q(`ProxyCommand=${proxy}`)} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \\
  -o LogLevel=ERROR -o BatchMode=yes -o ConnectTimeout=20 -o ControlMaster=auto -o ControlPersist=5m -o ControlPath=/tmp/verify-mac-%C "$@"\n`);
    chmodSync(f, 0o755);
    return f;
  };
  const env = Object.entries(m.env ?? {}).map(([k, v]) => ` ${k}=${q(v)}`).join("");
  const inVm = (ctx: DeviceContext, vm: string, cmd: string, quiet = false) =>
    run([sshScript(ctx, vm), `${user}@${vm}`, `cd ~/${dir(ctx)} 2>/dev/null; export PATH=/opt/homebrew/bin:$PATH${env}; ${cmd}`], { quiet });

  // Clones the base and starts the clone, waiting while `max` macOS VMs already run there (a lock on the Mac, so
  // two verifies don't both take the last place).
  async function start(ctx: DeviceContext, vm: string) {
    const t = Date.now();
    step(`mac ${vm} (a clone of ${m.base})`);
    const take = `L=/tmp/verify-tart.lock
until mkdir $L 2>/dev/null; do [ $(( $(date +%s) - $(stat -f %m $L) )) -gt 120 ] && rmdir $L; sleep 1; done
n=$(${tart} list --source local --format json | grep -c '"Running" : true')
if [ "$n" -ge ${max} ]; then rmdir $L; exit 75; fi
${tart} clone ${q(m.base)} ${vm} || { rmdir $L; exit 1; }
${m.cpu ? `${tart} set ${vm} --cpu ${m.cpu}\n` : ""}${m.memory ? `${tart} set ${vm} --memory ${m.memory}\n` : ""}nohup caffeinate -i ${tart} run --no-graphics --no-audio ${vm} >/dev/null 2>&1 </dev/null &
${tart} ip --wait 180 ${vm} >/dev/null; r=$?; rmdir $L; exit $r`;
    for (let waited = false; ; ) {
      const code = await onHost(take);
      if (code === 0) break;
      if (code !== 75) throw new Error(`could not start a clone of ${m.base} on ${m.host} (exit ${code})`);
      if (!waited) { say(`  waiting: ${max} macOS VMs are running there already`); waited = true; }
      await Bun.sleep(20_000);
    }
    // Ready once its user is logged in (the Dock is there) and SSH answers.
    for (let i = 0; i < 90; i++) {
      if ((await onHost(`${tart} exec ${vm} pgrep -x Dock`)) === 0 && (await inVm(ctx, vm, "true", true)) === 0) {
        say(`  ready in ${secs(t)}s`);
        return;
      }
      await Bun.sleep(2000);
    }
    throw new Error(`${vm} did not come up`);
  }

  // The checkout, as git sees it (not .git, nor what is built or secret); what was built there before stays.
  const sync = async (ctx: DeviceContext, vm: string) => {
    const t = Date.now();
    const code = await run(["rsync", "-az", "--delete", "--filter=:- .gitignore", "--exclude=.git", "--exclude=node_modules",
      "--exclude=target", "--exclude=.verify", "--exclude=.env*", "-e", sshScript(ctx, vm), `${ctx.c.root}/`, `${user}@${vm}:${dir(ctx)}/`], { quiet: true });
    if (code) throw new Error(`could not copy the checkout to ${vm}`);
    say(`  checkout copied in ${secs(t)}s`);
  };
  const fetch = (ctx: DeviceContext, vm: string) =>
    run(["rsync", "-az", "--exclude=up", "-e", sshScript(ctx, vm), `${user}@${vm}:${dir(ctx)}/.verify/`, `${ctx.c.root}/.verify/`], { quiet: true });

  const stop = async (ctx: DeviceContext, vm: string) => {
    await onHost(`${tart} stop --timeout 10 ${vm}; ${tart} delete ${vm}`);
    rmSync(join(stateDir(ctx.c.root), `ssh-${vm}`), { force: true });
  };
  const setup = async (ctx: DeviceContext, vm: string) => {
    if (!ctx.spec.setup) return;
    step(`setup: ${ctx.spec.setup}`);
    if (await inVm(ctx, vm, ctx.spec.setup)) throw new Error(`setup failed on ${vm}`);
  };
  const saved = (ctx: DeviceContext): State | undefined =>
    existsSync(stateFile(ctx)) ? JSON.parse(readFileSync(stateFile(ctx), "utf8")) : undefined;

  return {
    async run(ctx, args) {
      if (!ctx.spec.run) throw new Error(`devices.mac has no run in x-verify`);
      const vm = `verify-${ctx.c.name}-${process.pid}`;
      clearResults(ctx.c.root);
      try {
        await start(ctx, vm);
        await sync(ctx, vm);
        await setup(ctx, vm);
        step(ctx.spec.run);
        const code = await inVm(ctx, vm, [ctx.spec.run, ...args.map(q)].join(" "));
        await fetch(ctx, vm);
        say(code ? `✗ failed on the Mac: see .verify/` : `✓ verified (mac)`);
        return code;
      } finally {
        await stop(ctx, vm);
      }
    },

    async up(ctx) {
      const prev = saved(ctx);
      if (prev) { say(`already up: ${prev.vm} (verify device mac down)`); return 0; }
      const vm = `verify-${ctx.c.name}-${cksum(ctx.c.root)}`;
      try {
        await start(ctx, vm);
        writeFileSync(stateFile(ctx), JSON.stringify({ vm } satisfies State));
        await sync(ctx, vm);
        await setup(ctx, vm);
      } catch (e) {
        await stop(ctx, vm);
        rmSync(stateFile(ctx), { force: true });
        throw e;
      }
      say(`✓ mac up: ${vm}`);
      say(`run      verify device mac exec <command…>   (copies the checkout first; .verify/ comes back)`);
      say(`remove   verify device mac down`);
      return 0;
    },

    async exec(ctx, cmd) {
      const st = saved(ctx);
      if (!st) throw new Error("no Mac is up (verify device mac up)");
      await sync(ctx, st.vm);
      const code = await inVm(ctx, st.vm, cmd.join(" "));
      await fetch(ctx, st.vm);
      return code;
    },

    async down(ctx) {
      const st = saved(ctx);
      if (st) await stop(ctx, st.vm);
      rmSync(stateFile(ctx), { force: true });
      say("✓ removed");
      return 0;
    },
  };
}
