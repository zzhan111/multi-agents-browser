import { createServer } from "node:net";

/**
 * A free loopback port for a test daemon or fake CDP server, the same way
 * scripts/lib/e2e-sessions-harness.mjs picks one: random, checked by binding,
 * and below Linux's ephemeral range (32768+). A port the kernel hands out for
 * port 0 is in that range, so a browser's or another test's outgoing socket can
 * take it between this pick and the daemon's bind (EADDRINUSE).
 */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const free = await new Promise<boolean>((resolve) => {
      const srv = createServer().once("error", () => resolve(false)).listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
    });
    if (free) return port;
  }
}
