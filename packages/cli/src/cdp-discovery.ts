import type { CdpAddress } from "@ma-browser/shared";

function getArgValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index < 0) return undefined;
  return process.argv[index + 1];
}

const preferred: CdpAddress[] = [];

/** Make a cold daemon start use `addr` as its default browser (`cdp attach` before the daemon runs). */
export function preferCdpEndpoint(addr: CdpAddress): void {
  preferred.push(addr);
}

/**
 * Pick the CDP endpoint for a cold daemon start. Same policy as the daemon's
 * bring-up loop (see resolveCdpEndpoint): BB_BROWSER_CDP_URL[S] / --port >
 * running managed browser > discovered browser > managed launch.
 */
export function preferredCdpEndpoint(): CdpAddress | undefined {
  const explicitPort = Number.parseInt(getArgValue("--port") ?? "", 10);
  return preferred[0] ?? (Number.isInteger(explicitPort) && explicitPort > 0
    ? { host: "127.0.0.1", port: explicitPort }
    : undefined);
}
