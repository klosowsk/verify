// `verify run --watch`: the browsers a suite opens, live, on a page. verify can't change how an app's tests start their
// browser, so the suite's container gets a copy of Playwright's browser folder whose browsers open a DevTools port each
// (entry.sh), and a small server there (viewer.mjs) shows what every one of them displays (CDP screencast).
// Needs Node and Playwright's browsers in the suite's image (the Playwright images have both), and the suite on the
// shared network (`network`), which publishes the page.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Contract } from "./contract";

export const WATCH_PORT = 49323; // the page, in the copy's network
const CDP_FIRST = 49324; // the browsers' DevTools ports: one each, from here
const CDP_COUNT = 16;

const ENTRY = `#!/bin/sh
# verify --watch: browsers that can be watched, the viewer, then the suite's own command.
src=\${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}
if [ -d "$src" ] && command -v node >/dev/null; then
  shadow=/tmp/verify-watch/browsers
  rm -rf /tmp/verify-watch && mkdir -p "$shadow" /tmp/verify-watch/ports
  cp -rs "$src/." "$shadow/"
  find "$shadow" -type l \\( -name chrome -o -name headless_shell -o -name chrome-headless-shell \\) | while read -r f; do
    real=$(readlink "$f")
    rm "$f"
    {
      echo '#!/bin/sh'
      echo 'for p in $(seq ${CDP_FIRST} ${CDP_FIRST + CDP_COUNT - 1}); do'
      echo "  mkdir /tmp/verify-watch/ports/\\$p 2>/dev/null && exec '$real' --remote-debugging-port=\\$p \\"\\$@\\""
      echo 'done'
      echo "exec '$real' \\"\\$@\\""
    } > "$f"
    chmod +x "$f"
  done
  export PLAYWRIGHT_BROWSERS_PATH="$shadow"
  node /verify-watch/viewer.mjs &
else
  echo "verify --watch: no Playwright browsers or no node in this image: nothing to watch" >&2
fi
exec "$@"
`;

const VIEWER = `// verify --watch: what each browser of the suite shows, at http://…:${WATCH_PORT}/
import http from "node:http";
const browsers = new Map(); // DevTools port → { frame, url, title, closed }

async function discover() {
  for (let port = ${CDP_FIRST}; port < ${CDP_FIRST + CDP_COUNT}; port++) {
    const b = browsers.get(port);
    if (b && !b.closed) continue;
    const v = await fetch(\`http://127.0.0.1:\${port}/json/version\`, { signal: AbortSignal.timeout(300) }).then((r) => r.json(), () => null);
    if (v?.webSocketDebuggerUrl) attach(port, v.webSocketDebuggerUrl);
  }
}

function attach(port, url) {
  const b = { frame: null, url: "", title: "", closed: false, at: Date.now() };
  browsers.set(port, b);
  const ws = new WebSocket(url);
  let n = 0;
  const send = (method, params = {}, sessionId) => ws.send(JSON.stringify({ id: ++n, method, params, sessionId }));
  ws.onopen = () => send("Target.setDiscoverTargets", { discover: true });
  ws.onclose = ws.onerror = () => { b.closed = true; };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "Target.targetCreated" && m.params.targetInfo.type === "page")
      send("Target.attachToTarget", { targetId: m.params.targetInfo.targetId, flatten: true });
    else if (m.method === "Target.attachedToTarget")
      send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 900 }, m.params.sessionId);
    else if (m.method === "Target.targetInfoChanged" && m.params.targetInfo.type === "page")
      Object.assign(b, { url: m.params.targetInfo.url, title: m.params.targetInfo.title });
    else if (m.method === "Page.screencastFrame") {
      send("Page.screencastFrameAck", { sessionId: m.params.sessionId }, m.sessionId);
      b.frame = Buffer.from(m.params.data, "base64");
      b.at = Date.now();
    }
  };
}

const PAGE = \`<!doctype html><meta charset="utf-8"><title>verify --watch</title>
<style>body{margin:0;font:13px system-ui,sans-serif;background:#111;color:#ddd}#g{display:grid;gap:8px;padding:8px;grid-template-columns:repeat(auto-fit,minmax(480px,1fr))}
figure{margin:0;background:#000}figcaption{padding:4px 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}img{width:100%;display:block}.closed{opacity:.45}p{padding:8px}</style>
<div id="g"></div><p id="s">waiting for a browser…</p>
<script>
const g = document.getElementById("g"), s = document.getElementById("s"), tiles = {};
async function tick() {
  let list; try { list = await (await fetch("browsers")).json(); } catch { s.textContent = "the suite has ended"; return setTimeout(tick, 2000); }
  s.textContent = list.length ? "" : "waiting for a browser…";
  for (const b of list) {
    let t = tiles[b.port];
    if (!t) { t = tiles[b.port] = document.createElement("figure"); t.innerHTML = "<figcaption></figcaption><img>"; g.append(t); }
    t.className = b.closed ? "closed" : "";
    t.firstChild.textContent = (b.closed ? "(closed) " : "") + (b.title || "") + "  " + (b.url || "");
    if (b.at !== t.at && b.has) { t.at = b.at; t.lastChild.src = "frame/" + b.port + "?" + b.at; }
  }
  setTimeout(tick, 250);
}
tick();
</script>\`;

http.createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/browsers") {
    const list = [...browsers].map(([port, b]) => ({ port, url: b.url, title: b.title, closed: b.closed, at: b.at, has: !!b.frame }));
    return res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(list));
  }
  const f = path.match(/^\\/frame\\/(\\d+)$/);
  if (f) {
    const b = browsers.get(Number(f[1]));
    if (!b?.frame) return res.writeHead(404).end();
    return res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" }).end(b.frame);
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
}).listen(${WATCH_PORT}, "0.0.0.0");
setInterval(discover, 500);
`;

// Writes the viewer and a compose file that adds it to the suites (those whose command verify knows) and publishes
// its page from `network`: on every address at the same port inside a sandbox (its gateway's way in), on a free
// port of this machine otherwise. Returns the compose file.
export function prepareWatch(c: Contract, dir: string, services: string[]): string {
  const d = join(dir, "watch");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "entry.sh"), ENTRY);
  writeFileSync(join(d, "viewer.mjs"), VIEWER);
  const bind = process.env.VERIFY_EXPOSE ? `0.0.0.0:${WATCH_PORT}:${WATCH_PORT}` : `0.0.0.0::${WATCH_PORT}`;
  const lines = ["services:", `  ${c.network}:`, `    ports: ["${bind}"]`];
  for (const s of new Set(services))
    lines.push(`  ${s}:`, `    entrypoint: [sh, /verify-watch/entry.sh]`, `    volumes: ["${d}:/verify-watch:ro"]`);
  const file = join(d, "compose.yaml");
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}
