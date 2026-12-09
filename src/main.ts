#!/usr/bin/env bun
// verify: build, start and test a whole copy of an app from its checkout, somewhere disposable.
// The app says how (compose.test.yaml + x-verify); the machine's config says where (an environment) and with what
// (devices). This file only parses the command line and talks to the two interfaces.
import { spawnSync } from "node:child_process";
import { config } from "./config";
import { load, pickSuites } from "./contract";
import { device, type DeviceContext } from "./devices";
import { configured, current, environment, names, remember } from "./environments";
import { die, say } from "./util";

declare const VERSION: string; // set by bin/build
const version = typeof VERSION === "string" ? VERSION : "dev";

const HELP = `verify ${version} — a whole, throwaway copy of this app, tested

  verify [run] [suite…] [args…]   build, start, run the suites (default: the app's defaults), remove
                                   e.g. verify · verify e2e -g "signs in" · verify critical
  verify run --watch               the same, and a page that shows the browsers the suites open, live
                                   (always: watch = true in the config, or VERIFY_WATCH=1)
  verify up [--ttl 2h]             leave one running, with a browser (playwright-cli attach --cdp=…)
  verify down                      remove it
  verify logs [service…] [-f]      its logs
  verify exec <service> <cmd…>     a command in one of its services
  verify device <name> [up|down]   the app on a device it declares (android, mac, or the app's own script)
  verify device <name> exec <cmd…> a command on the device that's up (mac)
  verify suites                    the app's suites and how to sign in
  verify ls                        what is running, in every environment
  verify doctor                    what this machine has and lacks

  --on ${names.join("|").padEnd(27)} where (default: ~/.config/verify/config.toml, or VERIFY_ON)
  --json                           machine-readable result on stdout (for agents)
`;

const argv = process.argv.slice(2);
const take = (name: string) => { const i = argv.indexOf(name); if (i < 0) return undefined; return argv.splice(i, 2)[1]; };
const flag = (name: string) => { const i = argv.indexOf(name); if (i >= 0) argv.splice(i, 1); return i >= 0; };

const cfg = config();
const on = take("--on") ?? cfg.on;
const json = flag("--json");
const watch = flag("--watch") || process.env.VERIFY_WATCH === "1" || cfg.watch === true;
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
      say(`verify ${c.name}: ${suites.map((s) => s.name).join(", ")}${args.length ? ` (${args.join(" ")})` : ""} on ${process.env.VERIFY_INSIDE ?? on}`);
      const r = await environment(on, cfg).run(c, argv, { watch });
      emit(r);
      return r.ok ? 0 : 1;
    }

    case "up": {
      const c = load(root());
      const prev = current(c, cfg);
      if (prev && prev.up.on !== on) die(`already up on ${prev.up.on}: verify down first`);
      const u = await environment(on, cfg).up(c, ttl);
      remember(c, u);
      if (json) { emit(u); return 0; }
      say(`✓ up on ${u.on}${u.id ? ` (${u.id}, ${ttl} min)` : ""}`);
      if (u.cdp) say(`browser  playwright-cli attach --cdp=${u.cdp} && playwright-cli goto ${c.open ?? "http://localhost"}`);
      if (c.open) say(`open     ${c.open} (from the browser above)`);
      if (c.login) say(`sign in  ${c.login}`);
      say(`logs     verify logs ${c.logs[0] ?? ""}`);
      say(`remove   verify down`);
      return 0;
    }

    case "down": {
      const c = load(root());
      const cur = current(c, cfg);
      if (cur) await cur.env.down(c, cur.up);
      remember(c, undefined);
      say("✓ removed");
      return 0;
    }

    case "logs": case "exec": {
      const c = load(root());
      const follow = cmd === "logs" && flag("-f");
      if (cmd === "exec" && !argv.length) die("verify exec <service> <command…>");
      const cur = current(c, cfg) ?? die("nothing is up (verify up)");
      return cmd === "logs" ? cur.env.logs(c, cur.up, argv, follow) : cur.env.exec(c, cur.up, argv[0], argv.slice(1));
    }

    case "device": {
      const c = load(root());
      const name = argv.shift();
      const spec = name ? c.devices[name] : undefined;
      if (!spec) die(`devices: ${Object.keys(c.devices).join(", ") || "none"} (verify device <name> [up|down] [args…])`);
      const mode = ["up", "down", "exec"].includes(argv[0]) ? argv.shift()! : "run";
      const env = current(c, cfg)?.env ?? environment(on, cfg);
      const ctx: DeviceContext = {
        c, name: name!, spec, env,
        async copy() {
          const cur = current(c, cfg);
          if (cur) return { up: cur.up, started: false };
          say(`▶ the copy (verify up on ${env.name})`);
          const up = await env.up(c, ttl);
          remember(c, up);
          return { up, started: true };
        },
        async release() {
          const cur = current(c, cfg);
          if (cur) await cur.env.down(c, cur.up);
          remember(c, undefined);
        },
      };
      const d = device(name!, spec, cfg);
      if (mode === "exec") {
        if (!d.exec) die(`${name} has no exec`);
        if (!argv.length) die(`verify device ${name} exec <command…>`);
        return d.exec!(ctx, argv);
      }
      return mode === "up" ? d.up(ctx) : mode === "down" ? d.down(ctx) : d.run(ctx, argv);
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
      const rows = (await Promise.all(configured(cfg).map((e) => e.list().catch(() => [])))).flat();
      if (json) emit(rows);
      else if (!rows.length) say("nothing running");
      else for (const r of rows) say(`${r.on.padEnd(12)} ${r.name.padEnd(60)} ${r.status}`);
      return 0;
    }

    case "doctor": {
      let ok = true;
      for (const e of configured(cfg)) {
        const why = await e.check();
        say(`${why ? "✗" : "✓"} ${e.name}${why ? `: ${why}` : ""}`);
        if (why) ok = false;
      }
      for (const [name, d] of Object.entries(cfg.devices ?? {})) say(`· device ${name}: ${d.provider}`);
      say(`default environment: ${on}`);
      return ok ? 0 : 1;
    }
  }
  return 2;
}

process.exitCode = 1; // until main says otherwise: a silent early exit must never look like success
main().then((code) => process.exit(code), (e) => { say(`✗ verify: ${e.message ?? e}`); process.exit(1); });
