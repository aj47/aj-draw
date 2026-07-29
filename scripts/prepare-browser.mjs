#!/usr/bin/env node

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const localRuntimeRoot = resolve(workspaceRoot, ".runtime");
const stageDirectory = resolve(localRuntimeRoot, "hyperframes-browser");
const stagedExecutable = resolve(stageDirectory, "chrome-headless-shell");

if (!stageDirectory.startsWith(`${localRuntimeRoot}${sep}`)) {
  throw new Error("Refusing to stage the browser outside the local runtime directory");
}

// Resolve Puppeteer's browser tooling from the pinned HyperFrames producer,
// rather than from an unrelated package that may be hoisted above this repo.
const producerEntry = import.meta.resolve("@hyperframes/producer");
const producerRequire = createRequire(producerEntry);
const revisionsModule = await import(pathToFileURL(
  producerRequire.resolve("puppeteer-core/internal/revisions.js"),
).href);
const browsersModule = await import(pathToFileURL(
  producerRequire.resolve("@puppeteer/browsers"),
).href);
const puppeteerPackage = await import(pathToFileURL(
  producerRequire.resolve("puppeteer/package.json"),
).href, { with: { type: "json" } });

const buildId = revisionsModule.PUPPETEER_REVISIONS?.["chrome-headless-shell"];
const platform = browsersModule.detectBrowserPlatform();
if (typeof buildId !== "string" || !buildId) {
  throw new Error("The pinned Puppeteer package did not declare a headless-shell revision");
}
if (platform !== browsersModule.BrowserPlatform.MAC_ARM) {
  throw new Error(`The personal v1 package requires macOS arm64; detected ${String(platform)}`);
}

const cacheDirectory = resolve(
  process.env.PUPPETEER_CACHE_DIR || join(homedir(), ".cache", "puppeteer"),
);
let sourceExecutable = process.env.PRODUCER_HEADLESS_SHELL_PATH
  ? resolve(process.env.PRODUCER_HEADLESS_SHELL_PATH)
  : browsersModule.computeExecutablePath({
      browser: browsersModule.Browser.CHROMEHEADLESSSHELL,
      buildId,
      cacheDir: cacheDirectory,
      platform,
    });

if (!(await isExecutable(sourceExecutable))) {
  if (process.env.PRODUCER_HEADLESS_SHELL_PATH) {
    throw new Error(`PRODUCER_HEADLESS_SHELL_PATH is not executable: ${sourceExecutable}`);
  }
  process.stdout.write(`Downloading pinned Chrome headless shell ${buildId}...\n`);
  const installed = await browsersModule.install({
    browser: browsersModule.Browser.CHROMEHEADLESSSHELL,
    buildId,
    cacheDir: cacheDirectory,
    platform,
    unpack: true,
    downloadProgressCallback: "default",
  });
  sourceExecutable = installed.executablePath;
}

const { stdout: versionOutput } = await executeFile(sourceExecutable, ["--version"], {
  timeout: 15_000,
  maxBuffer: 64 * 1024,
});
if (!versionOutput.includes(buildId)) {
  throw new Error(
    `Headless-shell revision mismatch: expected ${buildId}, got ${versionOutput.trim() || "unknown"}`,
  );
}

const sourceDirectory = dirname(sourceExecutable);
await mkdir(localRuntimeRoot, { recursive: true, mode: 0o700 });
await rm(stageDirectory, { recursive: true, force: true });
await cp(sourceDirectory, stageDirectory, {
  recursive: true,
  dereference: true,
  errorOnExist: false,
  force: true,
});
await chmod(stagedExecutable, 0o755);
await writeFile(
  join(stageDirectory, "eac-browser-manifest.json"),
  `${JSON.stringify({
    schemaVersion: 1,
    browser: "chrome-headless-shell",
    buildId,
    platform,
    puppeteerVersion: puppeteerPackage.default.version,
    executable: relative(stageDirectory, stagedExecutable),
  }, null, 2)}\n`,
  { encoding: "utf8", mode: 0o600 },
);

process.stdout.write(`Staged Chrome headless shell ${buildId} at ${stageDirectory}\n`);

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
