import { spawn, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";

export const say = (s: string) => process.stderr.write(s + "\n");
export const step = (s: string) => say(`▶ ${s}`);
export const die = (s: string): never => { say(`✗ verify: ${s}`); process.exit(2); };

// Runs a command with live output; optionally also writes it to a file. Resolves to the exit code.
export function run(cmd: string[], opts: { env?: Record<string, string>; cwd?: string; tee?: string; quiet?: boolean } = {}): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(cmd[0]!, cmd.slice(1), {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ["ignore", opts.tee || opts.quiet ? "pipe" : 2, opts.tee || opts.quiet ? "pipe" : 2], // stdout stays free for --json
    });
    if (opts.tee || opts.quiet) {
      const file = opts.tee ? createWriteStream(opts.tee) : undefined;
      for (const s of [p.stdout!, p.stderr!]) s.on("data", (d) => { file?.write(d); if (!opts.quiet) process.stderr.write(d); });
      p.on("close", (code) => { file?.end(); resolve(code ?? 1); });
    } else p.on("close", (code) => resolve(code ?? 1));
  });
}

export function out(cmd: string[], opts: { env?: Record<string, string>; cwd?: string } = {}): string {
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: opts.cwd, env: { ...process.env, ...opts.env }, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

export const has = (bin: string) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;
export const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
export const secs = (t0: number) => Math.round((Date.now() - t0) / 100) / 10;
export const cksum = (s: string) => out(["sh", "-c", `printf '%s\\n' ${q(s)} | cksum | cut -d' ' -f1`]);
