// TCP proxy in front of a test browser's CDP port, for scripts/windows-tray-e2e.ps1.
// While <stallFile> exists, connections open at that moment stop forwarding in both
// directions but stay open: a half-dead CDP socket (commands time out, the socket
// still looks connected). Connections opened later pass, so a reconnect recovers.
//
//   node cdp-stall-proxy.mjs <listenPort> <targetPort> <stallFile>
import { existsSync } from "node:fs";
import { createServer, connect } from "node:net";

const [listenPort, targetPort, stallFile] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]];
const live = new Set();
let stalled = false;

createServer((client) => {
  const upstream = connect(targetPort, "127.0.0.1");
  const pair = { client, upstream, frozen: false };
  live.add(pair);
  const forward = (from, to) => from.on("data", (chunk) => { if (!pair.frozen) to.write(chunk); });
  forward(client, upstream);
  forward(upstream, client);
  const close = () => { live.delete(pair); client.destroy(); upstream.destroy(); };
  client.on("close", close).on("error", close);
  upstream.on("close", close).on("error", close);
}).listen(listenPort, "127.0.0.1", () => console.log(`stall proxy 127.0.0.1:${listenPort} -> ${targetPort}`));

setInterval(() => {
  const now = existsSync(stallFile);
  if (now && !stalled) for (const pair of live) pair.frozen = true;
  stalled = now;
}, 100);
