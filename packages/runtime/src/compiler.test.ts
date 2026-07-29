import { describe, expect, it } from "vitest";

import type { CompositionV1, LayerV1 } from "@eac/model";

import {
  compileHyperframesComposition,
  createAssetUrl,
  createPreviewArtifact,
  sha256Hex,
} from "./compiler";

function layer(overrides: Partial<LayerV1> = {}): LayerV1 {
  return {
    schemaVersion: 1,
    id: "layer-1",
    name: "Title",
    type: "text",
    sourceElementIds: [],
    zIndex: 2,
    startMs: 500,
    durationMs: 2_000,
    sourceInMs: 0,
    playbackRate: 1,
    baseTransform: {
      x: 100,
      y: 80,
      width: 640,
      height: 180,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      opacity: 1,
    },
    keyframes: [],
    transitions: [],
    text: "A title",
    ...overrides,
  };
}

function composition(overrides: Partial<CompositionV1> = {}): CompositionV1 {
  return {
    schemaVersion: 1,
    id: "composition-1",
    name: "Launch",
    width: 1920,
    height: 1080,
    fps: 30,
    durationMs: 5_000,
    background: "#101010",
    runtimeId: "hyperframes",
    sourceBindings: [],
    layers: [layer()],
    acceptedPromptHistory: [],
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:00:00.000Z",
    ...overrides,
  };
}

describe("compileHyperframesComposition", () => {
  it("produces a byte-identical artifact for the same semantic layer set", () => {
    const lower = layer({ id: "lower", zIndex: 1, text: "Lower" });
    const upper = layer({ id: "upper", zIndex: 4, text: "Upper" });
    const first = compileHyperframesComposition(composition({ layers: [upper, lower] }));
    const second = compileHyperframesComposition(composition({ layers: [lower, upper] }));

    expect(first).toEqual(second);
    expect(first.manifest.htmlSha256).toBe(sha256Hex(first.html));
    expect(first.manifest.artifactId).toMatch(/^[a-f0-9]{64}$/);
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("escapes authored text and ships a closed network policy", () => {
    const malicious = `</style><script src="https://evil.invalid/a.js">alert('x')</script>&`;
    const artifact = compileHyperframesComposition(
      composition({ name: malicious, layers: [layer({ text: malicious })] }),
    );

    expect(artifact.html).not.toContain("<script src=\"https://");
    expect(artifact.html).toContain("&lt;/style&gt;&lt;script");
    expect(artifact.html).toContain("default-src 'none'");
    expect(artifact.html).toContain("connect-src 'none'");
    expect(artifact.html).toContain("object-src 'none'");
    expect(artifact.html).toContain("data-hyperframes-preview-runtime");
    expect(() => compileHyperframesComposition(
      composition({ layers: [layer({ type: "image", assetId: "photo" })] }),
      { resolveAsset: () => ({ src: "https://example.com/hotlink.jpg" }) },
    )).toThrow(/project-relative/);
  });

  it("preserves validated canvas text styling", () => {
    const artifact = compileHyperframesComposition(composition({
      layers: [layer({
        textStyle: {
          fontFamily: "Helvetica,Arial,sans-serif",
          fontSize: 36,
          fontWeight: "bold",
          color: "#ffbf66",
          textAlign: "center",
          lineHeight: 1.25,
        },
      })],
    }));

    expect(artifact.html).toContain("font-family:Helvetica,Arial,sans-serif");
    expect(artifact.html).toContain("font-size:36px");
    expect(artifact.html).toContain("font-weight:bold");
    expect(artifact.html).toContain("color:#ffbf66");
    expect(artifact.html).toContain("text-align:center");
    expect(artifact.html).toContain("line-height:1.25");
  });

  it("compiles frame timing, transforms, keyframes, and transitions declaratively", () => {
    const animated = layer({
      id: "animated",
      startMs: 500,
      durationMs: 2_000,
      keyframes: [
        { id: "x0", property: "x", atMs: 0, value: 100, easing: "linear" },
        { id: "x1", property: "x", atMs: 1_000, value: 300, easing: "ease-out" },
        { id: "r1", property: "rotation", atMs: 2_000, value: 45, easing: "linear" },
      ],
      transitions: [
        { kind: "fade", phase: "in", durationMs: 500, easing: "ease-out" },
        { kind: "slide", phase: "out", durationMs: 250, easing: "ease-in", direction: "right" },
      ],
    });
    const artifact = compileHyperframesComposition(composition({ layers: [animated] }));

    expect(artifact.html).toContain('data-start="0.5"');
    expect(artifact.html).toContain('data-duration="2"');
    expect(artifact.html).toContain("animation-duration:2s");
    expect(artifact.html).toContain("25%{");
    expect(artifact.html).toContain("50%{");
    expect(artifact.html).toContain("87.5%{");
    expect(artifact.html).toContain("translate3d(300px,80px,0)");
    expect(artifact.html).toContain("rotate(45deg)");
    expect(artifact.html).not.toMatch(/Date\.now|Math\.random|setTimeout|fetch\(/);
  });

  it("emits media timing and a deduplicated asset manifest", () => {
    const video = layer({
      id: "video",
      type: "video",
      assetId: "asset-1",
      audio: { gain: 1.5, muted: false },
    });
    const image = layer({ id: "image", type: "image", assetId: "asset-1", zIndex: 3 });
    const artifact = compileHyperframesComposition(
      composition({ layers: [video, image] }),
      { resolveAsset: () => ({ src: "assets/asset-1.mp4", mimeType: "video/mp4" }) },
    );

    expect(artifact.manifest.assets).toEqual([
      {
        assetId: "asset-1",
        layerIds: ["image", "video"],
        src: "assets/asset-1.mp4",
        mimeType: "video/mp4",
      },
    ]);
    expect(artifact.html).toContain("<video");
    expect(artifact.html).toContain("<audio");
    expect(artifact.html).toContain('data-volume="1.5"');
    expect(artifact.html).toContain('data-media-start="0"');
    expect(artifact.html).toContain("muted playsinline");
  });

  it("rejects odd H.264 dimensions before preview or export", () => {
    expect(() => compileHyperframesComposition(composition({ width: 1919 }))).toThrow(/even/);
    expect(() => compileHyperframesComposition(composition({ height: 1079 }))).toThrow(/even/);
  });
});

describe("preview URL helpers", () => {
  it("creates stable custom-protocol URLs and rejects traversal", () => {
    const artifact = compileHyperframesComposition(composition());
    const preview = createPreviewArtifact(artifact, "project-1");

    expect(preview.entryUrl).toBe(
      `eac-preview://artifact/project-1/composition-1/${artifact.manifest.artifactId}/index.html`,
    );
    expect(preview.manifestUrl).toMatch(/\/manifest\.json$/);
    expect(createAssetUrl("project-1", "asset-1")).toBe("eac-asset://asset/project-1/asset-1");
    expect(() => createAssetUrl("../project", "asset-1")).toThrow(/safe identifier/);
  });
});
