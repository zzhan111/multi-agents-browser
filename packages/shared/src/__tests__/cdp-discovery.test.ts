import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";

// MANAGED_PORT_FILE is derived from BB_BROWSER_HOME at import time.
const home = mkdtempSync(path.join(os.tmpdir(), "ma-cdp-discovery-"));
process.env.BB_BROWSER_HOME = home;
const {
  browserIdFor,
  discoverCdpEndpoints,
  envCdpAddresses,
  explainCdpFailure,
  parseCdpAddress,
  resolveCdpEndpoint,
  splitCommandLine,
} = await import("../cdp-discovery.js");

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
  rmSync(home, { recursive: true, force: true });
});

/** A fake browser endpoint: answers /json/version and /json/list like Chrome. */
async function fakeCdp(
  kind: "chrome" | "node-inspector" | "plain-http" = "chrome",
  pages = 2,
  bindHost = "127.0.0.1",
): Promise<number> {
  const server = createServer((req, res) => {
    const port = (server.address() as { port: number }).port;
    res.setHeader("content-type", "application/json");
    if (kind === "plain-http") return res.end("<html>not cdp</html>");
    if (req.url === "/json/version") {
      return res.end(JSON.stringify(kind === "chrome"
        ? { Browser: "Chrome/130.0.0.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake-${port}` }
        : { Browser: "node.js/v22.0.0", "Protocol-Version": "1.1" }));
    }
    if (req.url === "/json/list") {
      return res.end(JSON.stringify([...Array(pages)].map(() => ({ type: "page" })).concat({ type: "service_worker" })));
    }
    res.statusCode = 404;
    res.end();
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, bindHost, resolve);
  });
  return (server.address() as { port: number }).port;
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  await new Promise((r) => server.close(r));
  return port;
}

function setManagedPort(port: number | null): void {
  const file = path.join(home, "browser", "cdp-port");
  const urlFile = path.join(home, "browser", "debugger-url");
  if (port === null) {
    rmSync(file, { force: true });
    rmSync(urlFile, { force: true });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, String(port));
  writeFileSync(urlFile, "ws://127.0.0.1:" + port + "/devtools/browser/fake-" + port);
}

const isolated = (ports: number[]) => ({ ports, processes: false });

test("parseCdpAddress accepts ports, host:port, URLs and ws debugger URLs", () => {
  assert.deepEqual(parseCdpAddress("9222"), { host: "127.0.0.1", port: 9222 });
  assert.deepEqual(parseCdpAddress(9222), { host: "127.0.0.1", port: 9222 });
  assert.deepEqual(parseCdpAddress("10.0.0.5:9222"), { host: "10.0.0.5", port: 9222 });
  assert.deepEqual(parseCdpAddress("http://localhost:9333/json"), { host: "localhost", port: 9333 });
  assert.deepEqual(parseCdpAddress("ws://127.0.0.1:9222/devtools/browser/abc"), { host: "127.0.0.1", port: 9222 });
  assert.equal(parseCdpAddress("[::1]:9222")?.port, 9222);
  assert.equal(parseCdpAddress("nope"), null);
  assert.equal(parseCdpAddress("70000"), null);
});

test("splitCommandLine unquotes Windows args with spaces", () => {
  assert.deepEqual(
    splitCommandLine('"C:\\Program Files\\chrome.exe" "--user-data-dir=C:\\Users\\A B\\p" --remote-debugging-port=9222'),
    ["C:\\Program Files\\chrome.exe", "--user-data-dir=C:\\Users\\A B\\p", "--remote-debugging-port=9222"],
  );
});

test("browserIdFor folds every loopback form to the bare port", () => {
  assert.equal(browserIdFor("127.0.0.1", 9222), "9222");
  assert.equal(browserIdFor("[::1]", 9222), "9222");
  assert.equal(browserIdFor("localhost", 9222), "9222");
  assert.equal(browserIdFor("10.0.0.5", 9222), "10.0.0.5:9222");
});

test("envCdpAddresses merges BB_BROWSER_CDP_URL and BB_BROWSER_CDP_URLS without duplicates", () => {
  process.env.BB_BROWSER_CDP_URL = "http://127.0.0.1:9222";
  process.env.BB_BROWSER_CDP_URLS = "http://localhost:9222, 19825 ,bogus";
  try {
    assert.deepEqual(envCdpAddresses().map((a) => browserIdFor(a.host, a.port)), ["9222", "19825"]);
  } finally {
    delete process.env.BB_BROWSER_CDP_URL;
    delete process.env.BB_BROWSER_CDP_URLS;
  }
});

test("discovery lists browsers with tab counts and ignores non-browser endpoints", async () => {
  const chrome = await fakeCdp("chrome", 3);
  const inspector = await fakeCdp("node-inspector");
  const plain = await fakeCdp("plain-http");
  const closed = await closedPort();
  const found = await discoverCdpEndpoints(isolated([chrome, inspector, plain, closed]));
  assert.deepEqual(found.map((e) => [e.id, e.tabs, e.managed]), [[String(chrome), 3, false]]);
});

/** Scanning is opt-in (batch 6 item 8): these tests turn it on. */
function discoveryOn(): () => void {
  process.env.BB_CDP_DISCOVERY = "1";
  return () => { delete process.env.BB_CDP_DISCOVERY; };
}

test("resolve priority: explicit > running managed > discovered > launch", async () => {
  const explicit = await fakeCdp();
  const managed = await fakeCdp();
  const user = await fakeCdp();
  setManagedPort(managed);
  const off = discoveryOn();
  try {
    const discover = isolated([user, managed]);
    const a = await resolveCdpEndpoint({ explicit: [{ host: "127.0.0.1", port: explicit }], discover, launch: false });
    assert.deepEqual([a?.port, a?.source], [explicit, "explicit"]);

    const b = await resolveCdpEndpoint({ discover, launch: false });
    assert.deepEqual([b?.port, b?.source], [managed, "managed"], "a running managed browser keeps the agent profile");

    setManagedPort(null);
    const c = await resolveCdpEndpoint({ discover, launch: false });
    assert.equal(c?.source, "discovered");
    assert.ok([user, managed].includes(c!.port));
  } finally {
    setManagedPort(null);
    off();
  }
});

test("tray resolution never substitutes another Chrome for its managed browser", async () => {
  const managed = await fakeCdp();
  const other = await fakeCdp();
  const options = {
    explicit: [{ host: "127.0.0.1", port: other }],
    discover: isolated([other]),
    managedOnly: true,
    launch: false,
  };
  setManagedPort(managed);
  try {
    assert.deepEqual(await resolveCdpEndpoint(options), { host: "127.0.0.1", port: managed, source: "managed" });
    setManagedPort(await closedPort());
    assert.equal(await resolveCdpEndpoint(options), null);
  } finally {
    setManagedPort(null);
  }
});

test("resolve skips unreachable explicit endpoints and excluded browsers", async () => {
  const user = await fakeCdp();
  const other = await fakeCdp();
  const dead = await closedPort();
  const discover = isolated([user, other]);
  const off = discoveryOn();
  const r = await resolveCdpEndpoint({
    explicit: [{ host: "127.0.0.1", port: dead }],
    exclude: new Set([String(Math.min(user, other))]),
    discover,
    launch: false,
  });
  assert.deepEqual([r?.port, r?.source], [Math.max(user, other), "discovered"]);
  assert.equal(await resolveCdpEndpoint({ exclude: new Set([String(user), String(other)]), discover, launch: false }), null);
  off();
});

// A browser can end up on [::1] only, when 127.0.0.1:<port> was taken as it
// started. With launching disabled the cold start must still find it, since no
// managed launch would come along to probe both loopback forms.
test("MA_BROWSER_NO_LAUNCH=1 still finds a browser bound only to [::1]", async (t) => {
  let port: number;
  try {
    port = await fakeCdp("chrome", 1, "::1");
  } catch (err) {
    // CI runners have ::1; only a dev machine without IPv6 may skip this (#43/#55 regression).
    if (process.env.CI) throw err;
    t.skip("no IPv6 loopback on this machine");
    return;
  }
  const previous = process.env.MA_BROWSER_NO_LAUNCH;
  process.env.MA_BROWSER_NO_LAUNCH = "1";
  const off = discoveryOn();
  try {
    assert.deepEqual(
      await resolveCdpEndpoint({ discover: isolated([port]) }),
      { host: "[::1]", port, source: "discovered" },
    );
    assert.deepEqual(
      await resolveCdpEndpoint({ explicit: [{ host: "127.0.0.1", port }], discover: isolated([]) }),
      { host: "[::1]", port, source: "explicit" },
      "an explicit 127.0.0.1 address reaches the [::1]-only browser",
    );
  } finally {
    off();
    if (previous === undefined) delete process.env.MA_BROWSER_NO_LAUNCH;
    else process.env.MA_BROWSER_NO_LAUNCH = previous;
  }
});

test("by default no other browser is picked up; BB_CDP_DISCOVERY=1 turns scanning on (batch 6 item 8)", async () => {
  const user = await fakeCdp();
  for (const value of [undefined, "", "0", "off", "yes"]) {
    if (value === undefined) delete process.env.BB_CDP_DISCOVERY;
    else process.env.BB_CDP_DISCOVERY = value;
    assert.equal(await resolveCdpEndpoint({ discover: isolated([user]), launch: false }), null, `BB_CDP_DISCOVERY=${value}`);
  }
  const off = discoveryOn();
  try {
    assert.deepEqual(await resolveCdpEndpoint({ discover: isolated([user]), launch: false }), { host: "127.0.0.1", port: user, source: "discovered" });
  } finally {
    off();
  }
});

test("explainCdpFailure tells a closed port from a non-CDP service", async () => {
  const closed = await explainCdpFailure("127.0.0.1", await closedPort());
  assert.match(closed.error, /Nothing is listening/);
  assert.match(closed.hint, /--remote-debugging-port/);
  assert.match((await explainCdpFailure("127.0.0.1", await fakeCdp("plain-http"))).error, /is open but is not a Chrome DevTools endpoint/);
});
