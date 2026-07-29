import { describe, expect, it } from "vitest";

import { createRenderAssetSource } from "./render-asset";

describe("createRenderAssetSource", () => {
  it("preserves a browser-servable extension for SVG-derived canvas shapes", () => {
    expect(createRenderAssetSource("shape-asset", "image/svg+xml")).toEqual({
      src: "assets/shape-asset.svg",
      mimeType: "image/svg+xml",
    });
  });

  it("maps normalized video and audio proxies to browser-safe extensions", () => {
    expect(createRenderAssetSource("video", "video/mp4").src).toBe("assets/video.mp4");
    expect(createRenderAssetSource("audio", "audio/mp4").src).toBe("assets/audio.m4a");
  });

  it("refuses assets the deterministic renderer cannot serve", () => {
    expect(() => createRenderAssetSource("unknown", "application/octet-stream"))
      .toThrow("Unsupported render asset MIME type");
  });
});
