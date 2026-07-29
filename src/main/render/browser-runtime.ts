import { resolve } from "node:path";

export const PACKAGED_BROWSER_DIRECTORY = "hyperframes-browser";
export const HEADLESS_SHELL_EXECUTABLE = "chrome-headless-shell";

export interface BrowserRuntimePathOptions {
  isPackaged: boolean;
  resourcesPath: string;
  developmentRoot?: string;
  environment?: NodeJS.ProcessEnv;
}

/**
 * Resolve the one browser binary passed to HyperFrames' producer process.
 * Packaged builds never consult Puppeteer's mutable user cache.
 */
export function resolveProducerHeadlessShellPath(
  options: BrowserRuntimePathOptions,
): string {
  const environment = options.environment ?? process.env;
  const explicit = environment.PRODUCER_HEADLESS_SHELL_PATH?.trim();
  if (explicit) return resolve(explicit);

  if (options.isPackaged) {
    return resolve(
      options.resourcesPath,
      PACKAGED_BROWSER_DIRECTORY,
      HEADLESS_SHELL_EXECUTABLE,
    );
  }

  return resolve(
    options.developmentRoot ?? process.cwd(),
    ".runtime",
    PACKAGED_BROWSER_DIRECTORY,
    HEADLESS_SHELL_EXECUTABLE,
  );
}
