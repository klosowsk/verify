# verify

Builds, starts and tests a whole throwaway copy of an app from its checkout, then removes it.

The app says **how**: its `compose.test.yaml`, plus an `x-verify` block in it. The machine says **where**, in
`~/.config/verify/config.toml`: this machine's Docker (`local`), or a sandbox on an
[OpenSandbox](https://github.com/opensandbox-group/OpenSandbox) server (`opensandbox`), a microVM with its own Docker.
People, CI and coding agents run the same command and get the same results in `.verify/`.

```sh
verify                            # the app's default suites: build, start, test, remove
verify e2e -g "signs in"          # one suite; what follows goes to it (here, to Playwright)
verify critical --on opensandbox  # somewhere else
verify up                         # leave one running, with a browser: playwright-cli attach --cdp=…
verify logs api                   # …its logs; verify exec api <cmd>; verify down
verify device android             # the app on a throwaway Android emulator, against its copy
verify suites · verify ls · verify doctor · --json
```

## The contract

`compose.test.yaml` already starts the whole app for tests: built from the checkout, empty databases, fakes instead
of outside services, no secrets. The `x-verify` block (Docker ignores `x-` keys) tells verify what to do with it:

```yaml
x-verify:
  name: shop                 # names the compose projects and images (default: the folder's name)
  network: postgres          # the service whose network the others join (network_mode: service:postgres);
                             #   it publishes the ports, e.g. the browser's (default: postgres)
  build: [migrate]           # built before anything starts, in this order; the images suites need are added
  serial-build: false        # true: one image at a time (small machines, heavy builds)
  start: [auth, api, web]    # started and waited for (healthchecks) before the suites
  open: http://localhost:3000            # where a person or the browser starts
  login: any e-mail, code 000000         # how to sign in to the copy
  logs: [auth, api, web]     # kept in .verify/services.log after a run (default: start)
  profiles: [tests]          # compose profiles to enable (default: [tests])
  browser:                   # for `verify up` (default: services browser and cdp, if they exist)
    services: [browser, cdp]
    port: 9223               # the CDP port published by `network`
  suites:
    smoke: { service: smoke }                     # docker compose run smoke; output to .verify/smoke.log
    e2e:
      service: e2e
      command: [npx, playwright, test]            # run instead of the service's command
      results: /e2e/results                       # copied from the container to .verify/
      args: true                                  # takes the extra arguments: verify e2e -g "…"
    critical: { extends: e2e, add-args: [--grep, "@critical"] }   # a variant of another suite
  default: [smoke, e2e]      # what plain `verify` runs (default: every suite that doesn't extend another)
  devices:
    android:                 # verify device android [up|down]: a throwaway emulator against this copy
      app: bin/mobile-apk path                    # prints the APK to install
      reach: [3003, 9000]                         # ports of the copy the phone sees on its localhost (adb reverse)
      dev-server:                                 # optional, run here from the checkout (e.g. Metro)
        cwd: apps/mobile
        run: npx expo start --dev-client --port {port} --localhost
        ready: /apps/mobile/index.bundle?platform=android&dev=true
      flows: apps/mobile/.maestro                 # Maestro flows to run
      flow-env: { METRO_URL: "{dev-server-url-encoded}" }   # also {port}, {dev-server-url}
    windows: { script: scripts/windows-test.sh }  # any other device: the app's own script, from the repo root
```

Placeholders use braces, not `$VARS`: compose interpolates `$` everywhere in the file, `x-` blocks included.

Arguments are read like this: suite names first (`all` means the defaults), then everything else goes to the suites
with `args: true`. `--` ends the suite names. So `verify all --grep @critical` runs the defaults and passes the grep to
e2e, and `verify e2e -- smoke` runs e2e with the argument `smoke`.

Nothing in the contract names a machine, a cluster or an address, so it belongs in a public repo as much as a private
one. An app's `bin/verify` can stay, as one line: `exec verify "$@"`.

## Targets

**local** runs `docker compose` here. Project names are unique per run (`<name>-verify-<pid>`) and per checkout for
`up` (`<name>-qa-<hash of the path>`), so parallel runs and several checkouts never collide. Everything, images
included, is removed at the end, also when a suite fails.

**opensandbox** creates a sandbox from the runner image (`runner/`), sends the checkout (`git ls-files`: tracked and
new files, never ignored ones such as `.env.local`), runs verify inside with the local target, brings `.verify/` back
and deletes the sandbox, also on failure or Ctrl-C. With `cache` set, builds use BuildKit's registry cache, so a new
sandbox starts from the layers of the last run. `up` leaves the sandbox running until its TTL and relays the
browser's CDP to the address the server gives for it.

The OpenSandbox server must allow privileged sandboxes (Docker runs inside). On Kata, the privilege stays inside the
microVM. `runner/verify-runner` holds what Docker needs there: an ext4 loop disk, MTU 1400, dockerd started by the
entrypoint.

## Config

```toml
on = "local"                       # default target; VERIFY_ON or --on override it

[opensandbox]
api = "https://sandboxes.example.com/v1"
key_cmd = "pass show opensandbox"  # or key = "…"
image = "registry.example.com/verify-runner:v0.1.0"
buildkit = "tcp://buildkitd.example.svc:1234"   # a shared BuildKit; or cache = "<registry>/verify-cache"
insecure_registries = []           # plain-HTTP registries (e.g. the cache's) Docker and BuildKit may use inside
cpu = "4"
memory = "8Gi"
ttl_minutes = 60

[android]                          # for verify device android
pod = "~/.config/verify/android-emulator.yaml"   # the emulator pod (NAME is replaced); needs kubectl, adb, maestro
namespace = "android"
```

The device itself is infrastructure, so it lives here and not in the app: an emulator pod with `/dev/kvm` and adb on
port 5555, e.g. [docker-android](https://github.com/budtmo/docker-android).

## In CI

CI runners are throwaway already: use the local target.

```yaml
- run: curl -fsSL https://github.com/klosowsk/verify/releases/latest/download/verify-linux-x64 -o /usr/local/bin/verify && chmod +x /usr/local/bin/verify
- run: bin/verify critical
- uses: actions/upload-artifact@v4
  if: failure()
  with: { name: verify, path: .verify, include-hidden-files: true }
```

## Building

```sh
bun install && bun test
bin/build                      # dist/verify
bin/build release              # Linux and macOS binaries (a v* tag does this on GitHub and attaches them)
bin/build image <registry>     # the runner image, pushed with crane
```

MIT licensed.
