import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { resolveProducerHeadlessShellPath } from "./browser-runtime";

describe("resolveProducerHeadlessShellPath", () => {
  it("uses the packaged extraResources browser", () => {
    expect(resolveProducerHeadlessShellPath({
      isPackaged: true,
      resourcesPath: "/Applications/EAC.app/Contents/Resources",
      environment: {},
    })).toBe(resolve(
      "/Applications/EAC.app/Contents/Resources",
      "hyperframes-browser",
      "chrome-headless-shell",
    ));
  });

  it("uses the ignored staged browser during development", () => {
    expect(resolveProducerHeadlessShellPath({
      isPackaged: false,
      resourcesPath: "/unused",
      developmentRoot: "/workspace",
      environment: {},
    })).toBe(resolve(
      "/workspace",
      ".runtime",
      "hyperframes-browser",
      "chrome-headless-shell",
    ));
  });

  it("honors HyperFrames' explicit producer override", () => {
    expect(resolveProducerHeadlessShellPath({
      isPackaged: true,
      resourcesPath: "/unused",
      environment: { PRODUCER_HEADLESS_SHELL_PATH: "/custom/headless-shell" },
    })).toBe(resolve("/custom/headless-shell"));
  });
});
