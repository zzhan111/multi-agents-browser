// Helpers for the batch-2 targeting checks (items 7–11); this directory is not loaded as a check.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The ref whose accessible name is `name` in a CLI snapshot result. */
export const refByName = (snap, name) => Object.entries(snap.data.snapshotData.refs).find(([, r]) => r.name === name)?.[0];

/** Minimal raw CDP client on the browser endpoint, standing in for the user's own actions. */
export async function rawCdp(cdpPort) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let next = 0;
  const pending = new Map();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}, sessionId) => new Promise((r) => {
    const id = ++next;
    pending.set(id, r);
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return {
    send,
    /** Open a tab the way the user would (not through ma-browser). */
    async userTab(url) {
      const { result } = await send("Target.createTarget", { url });
      return result.targetId;
    },
    /** Send one command to a tab on our own CDP session; returns the CDP reply. */
    async inTab(targetId, method, params) {
      const { result } = await send("Target.attachToTarget", { targetId, flatten: true });
      try { return await send(method, params, result.sessionId); }
      finally { await send("Target.detachFromTarget", { sessionId: result.sessionId }); }
    },
    /**
     * Whether a JavaScript dialog is blocking the tab right now. A CDP session
     * attached after the dialog opened cannot see or answer it, but anything
     * it evaluates waits for the dialog, so a hang means it is still showing.
     */
    async dialogBlocks(targetId, ms = 2000) {
      const { result } = await send("Target.attachToTarget", { targetId, flatten: true });
      const reply = send("Runtime.evaluate", { expression: "1", returnByValue: true }, result.sessionId);
      return (await Promise.race([reply, sleep(ms).then(() => "blocked")])) === "blocked";
    },
    close: () => ws.close(),
  };
}

/** Close every tab on these origins (127.0.0.1 or localhost), so later checks never pick a tab whose server is gone. */
export async function closeTabsOn(cli, origins) {
  const prefixes = origins.flatMap((o) => [o, o.replace("127.0.0.1", "localhost")]);
  for (const t of (await cli("cleanup", ["tab", "list"])).data.tabs) {
    if (prefixes.some((p) => t.url.startsWith(p))) await cli("cleanup", ["tab", "close", "--id", t.tab], { allowFailure: true });
  }
}
