import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load, pickSuites } from "./contract";

const app = (yaml: string) => {
  const dir = mkdtempSync(join(tmpdir(), "verify-test-"));
  writeFileSync(join(dir, "compose.test.yaml"), yaml);
  return load(dir);
};

const compose = `
services:
  postgres: { image: postgres }
  migrate: { build: ., command: migrate }
  api: { image: x }
  smoke: { image: x, profiles: [tests] }
  e2e: { build: ./e2e, profiles: [tests] }
  browser: { image: chrome, profiles: [tests] }
  cdp: { image: socat, profiles: [tests] }
x-verify:
  name: demo
  build: [migrate]
  start: [api]
  login: any e-mail, code 000000
  suites:
    smoke: { service: smoke }
    e2e: { service: e2e, command: [npx, playwright, test], results: /e2e/results, args: true }
    critical: { extends: e2e, add-args: [--grep, "@critical"] }
  default: [smoke, e2e]
`;

test("reads the contract", () => {
  const c = app(compose);
  expect(c.name).toBe("demo");
  expect(c.network).toBe("postgres");
  expect(c.profiles).toEqual(["tests"]);
  expect([...c.built].sort()).toEqual(["e2e", "migrate"]);
  expect(c.browser).toEqual({ services: ["browser", "cdp"], port: 9223 });
  expect(c.suites.critical.command).toEqual(["npx", "playwright", "test", "--grep", "@critical"]);
  expect(c.suites.critical.args).toBe(true);
  expect(c.suites.smoke.log).toBe(true);
  expect(c.suites.e2e.log).toBe(false);
});

test("picks suites and arguments like bin/verify did", () => {
  const c = app(compose);
  const names = (w: string[]) => pickSuites(c, w).suites.map((s) => s.name);
  expect(names([])).toEqual(["smoke", "e2e"]);
  expect(names(["all"])).toEqual(["smoke", "e2e"]);
  expect(names(["critical"])).toEqual(["critical"]);
  expect(pickSuites(c, ["e2e", "-g", "signs in"]).args).toEqual(["-g", "signs in"]);
  expect(pickSuites(c, ["all", "--grep", "@critical"]).args).toEqual(["--grep", "@critical"]);
  expect(pickSuites(c, ["e2e", "--", "smoke"]).args).toEqual(["smoke"]);
  expect(() => pickSuites(c, ["smoke", "-g", "x"])).toThrow(/takes arguments/);
});

test("refuses what it can't run", () => {
  expect(() => app("services: { a: { image: x } }\n")).toThrow(/no x-verify/);
  expect(() => app("services: { a: { image: x } }\nx-verify: { suites: { e2e: { service: nope } } }\n")).toThrow(/no service nope/);
});
