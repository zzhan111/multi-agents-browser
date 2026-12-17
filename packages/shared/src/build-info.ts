declare const __MA_BROWSER_COMMIT__: string | undefined;

/**
 * Git commit the release build was made from (`git rev-parse HEAD` at build
 * time, see tsup.config.ts), or "unknown" for builds without it, such as the
 * per-package builds and tests.
 */
export const BUILD_COMMIT: string = typeof __MA_BROWSER_COMMIT__ === "string" ? __MA_BROWSER_COMMIT__ : "unknown";
