#!/usr/bin/env bun
// verify: build, start and test a whole copy of an app from its checkout, somewhere disposable.
// The app says how (compose.test.yaml + x-verify); the machine's config says where (local Docker or OpenSandbox).
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { config, TARGETS, type Target } from "./config";
import { load, pickSuites } from "./contract";
import * as android from "./android";
import * as local from "./local";
import * as opensandbox from "./opensandbox";
import { die, has, q, say } from "./util";

declare const VERSION: string; // set by bin/build
const version = typeof VERSION === "string" ? VERSION : "dev";

const HELP = `verify ${version} — a whole, throwaway copy of this app, tested

  verify [run] [suite…] [args…]   build, start, run the suites (default: the app's defaults), remove
                                   e.g. verify · verify e2e -g "signs in" · verify critical
  verify up [--ttl 2h]             leave one running, with a browser (playwright-cli attach --cdp=…)
  verify down                      remove it
  verify logs [service…] [-f]      its logs
  verify exec <service> <cmd…>     a command in one of its services
  verify device <name> [up|down]   a device the app declares (android built in; others by script)
  verify suites                    the app's suites and how to sign in
  verify ls                        what is running, here and on OpenSandbox
  verify doctor                    what this machine has and lacks

  --on local|opensandbox           where (default: ~/.config/verify/config.toml, or VERIFY_ON)
  --json                           machine-readable result on stdout (for agents)
`;

const argv = process.argv.slice(2);
const take = (name: string) => { const i = argv.indexOf(name); if (i < 0) return undefined; return argv.splice(i, 2)[1]; };
const flag = (name: string) => { const i = argv.indexOf(name); if (i >= 0) argv.splice(i, 1); return i >= 0; };

const cfg = config();
const on = (take("--on") ?? cfg.on) as Target;
if (!TARGETS.includes(on)) die(`unknown target ${on} (${TARGETS.join(" or ")})`);
const json = flag("--json");
const ttlArg = take("--ttl");
const ttl = ttlArg ? parseFloat(ttlArg) * (ttlArg.endsWith("h") ? 60 : 1) : cfg.opensandbox?.ttl_minutes ?? 60;

const COMMANDS = ["run", "up", "down", "logs", "exec", "device", "suites", "ls", "doctor", "help", "--help", "-h", "--version"];
const cmd = COMMANDS.includes(argv[0]) ? argv.shift()! : "run";
const root = () => spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim() || process.cwd();
const emit = (o: unknown) => json && process.stdout.write(JSON.stringify(o) + "\n");

async function main(): Promise<number> {
  switch (cmd) {
    case "help": case "--help": case "-h": process.stdout.write(HELP); return 0;
    case "--version": process.stdout.write(version + "\n"); return 0;

    case "run": {
      const c = load(root());
      const { suites, args } = pickSuites(c, argv); // validates before anything starts
      say(`verify ${c.name}: ${suites.map((s) => s.name).join(", ")}${args.length ? ` (${args.join(" ")})` : ""} on ${on}`);
      if (on === "opensandbox") {
        const ok = await opensandbox.runSuites(c, cfg.opensandbox, argv);
        emit(await Bun.file(`${c.root}/.verify/verify.json`).json().catch(() => ({ ok })));
        return ok ? 0 : 1;
      }
      const r = await local.runSuites(c, suites, args);
      emit(r);
      return r.ok ? 0 : 1;
    }

    case "up": {
      const c = load(root());
      const prev = local.upState(c);
      if (prev?.on === "opensandbox") die(`already up on OpenSandbox (${prev.id}): verify down first`);
      const u = on === "opensandbox" ? await opensandbox.up(c, cfg.opensandbox, ttl) : await local.up(c);
      if (json) { emit(u); return 0; }
      say(`✓ up on ${u.on}${u.on === "opensandbox" ? ` (${u.id}, ${ttl} min)` : ""}`);
      if (u.cdp) say(`browser  playwright-cli attach --cdp=${u.cdp} && playwright-cli goto ${c.open ?? "http://localhost"}`);
      if (c.open) say(`open     ${c.open} (from the browser above)`);
      if (c.login) say(`sign in  ${c.login}`);
      say(`logs     verify logs ${c.logs[0] ?? ""}`);
      say(`remove   verify down`);
      return 0;
    }

    case "down": {
      const c = load(root());
      const st = local.upState(c);
      if (st?.on === "opensandbox") await opensandbox.down(cfg.opensandbox, st);
      else await local.down(c);
      rmSync(`${c.root}/.verify/up.json`, { force: true });
      say("✓ removed");
      return 0;
    }

    case "logs": case "exec": {
      const c = load(root());
      const follow = cmd === "logs" && flag("-f");
      if (cmd === "exec" && !argv.length) die("verify exec <service> <command…>");
      const st = local.upState(c);
      if (st?.on === "opensandbox") {
        const inner = cmd === "logs" ? ["logs", ...(follow ? ["-f"] : []), ...argv] : ["exec", ...argv];
        return opensandbox.sh(cfg.opensandbox, st, `cd /work/src && VERIFY_ON=local verify ${inner.map(q).join(" ")}`);
      }
      return cmd === "logs" ? local.logs(c, argv, follow) : local.exec(c, argv[0], argv.slice(1));
    }

    case "device": {
      // android is built in (android.ts); any device can also be the app's own script (devices.<name>.script).
      const c = load(root());
      const name = argv.shift();
      const d = name ? c.devices[name] : undefined;
      if (!d) die(`devices: ${Object.keys(c.devices).join(", ") || "none"} (verify device <name> [up|down] [args…])`);
      if (d.script) return spawnSync(`${c.root}/${d.script}`, argv, { cwd: c.root, stdio: "inherit" }).status ?? 1;
      if (name === "android") return android.device(c, cfg.android, argv);
      return die(`devices.${name} needs a script`);
    }

    case "suites": {
      const c = load(root());
      if (json) { emit({ name: c.name, suites: c.suites, defaults: c.defaults, open: c.open, login: c.login, devices: Object.keys(c.devices) }); return 0; }
      say(`${c.name}: default ${c.defaults.join(", ")}`);
      for (const s of Object.values(c.suites)) say(`  ${s.name.padEnd(10)} ${s.service}${s.command ? ": " + s.command.join(" ") : ""}${s.args ? "  (takes arguments)" : ""}`);
      if (c.login) say(`sign in: ${c.login}`);
      return 0;
    }

    case "ls": {
      const here = has("docker") ? local.list() : [];
      const there = cfg.opensandbox?.api ? await opensandbox.Sandbox.connect(cfg.opensandbox).list().catch(() => []) : [];
      const rows = [
        ...here.map((p) => ({ on: "local", name: p.project, status: p.status })),
        ...there.map((s) => ({ on: "opensandbox", name: `${s.metadata?.app ?? "?"} ${s.metadata?.kind ?? ""} ${s.id}`, status: `${s.status?.state}, until ${s.expiresAt ?? "?"}` })),
      ];
      if (json) emit(rows);
      else if (!rows.length) say("nothing running");
      else for (const r of rows) say(`${r.on.padEnd(12)} ${r.name.padEnd(60)} ${r.status}`);
      return 0;
    }

    case "doctor": {
      const checks: [string, boolean][] = [["docker (local)", has("docker") && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0]];
      if (cfg.opensandbox?.api) checks.push(["OpenSandbox server", await opensandbox.Sandbox.connect(cfg.opensandbox).list().then(() => true, () => false)]);
      else say("· opensandbox: not configured");
      for (const [n, ok] of checks) say(`${ok ? "✓" : "✗"} ${n}`);
      say(`default target: ${on}`);
      return checks.every(([, ok]) => ok) ? 0 : 1;
    }
  }
  return 2;
}

process.exitCode = 1; // until main says otherwise: a silent early exit must never look like success
main().then((code) => process.exit(code), (e) => { say(`✗ verify: ${e.message ?? e}`); process.exit(1); });
