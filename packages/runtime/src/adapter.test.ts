import { describe, expect, it, vi } from "vitest";

import type { CompositionV1 } from "@eac/model";

import { HyperframesRuntimeAdapter } from "./adapter";

const composition = {
  schemaVersion: 1,
  id: "comp",
  name: "Comp",
  width: 1920,
  height: 1080,
  fps: 30,
  durationMs: 1_000,
  background: "#000",
  runtimeId: "hyperframes",
  sourceBindings: [],
  layers: [],
  acceptedPromptHistory: [],
  createdAt: "2026-07-28T00:00:00.000Z",
  updatedAt: "2026-07-28T00:00:00.000Z",
} satisfies CompositionV1;

describe("HyperframesRuntimeAdapter", () => {
  it("compiles, creates a preview, and delegates render/cancel", async () => {
    const render = vi.fn(async (request) => ({ jobId: request.jobId, outputId: "render-1" }));
    const cancel = vi.fn(async () => true);
    const adapter = new HyperframesRuntimeAdapter({ render, cancel });

    expect(adapter.supports(composition)).toEqual({ supported: true });
    const artifact = await adapter.compile({ composition });
    const preview = adapter.createPreview({ artifact, projectId: "project" });
    await expect(adapter.render({
      artifact,
      projectId: "project",
      compositionId: composition.id,
      jobId: "job",
    })).resolves.toEqual({ jobId: "job", outputId: "render-1" });
    await expect(adapter.cancel("job")).resolves.toBe(true);

    expect(preview.entryUrl).toContain(artifact.manifest.artifactId);
    expect(render).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith("job");
  });

  it("does not silently fall back for unsupported output", () => {
    const adapter = new HyperframesRuntimeAdapter();
    expect(adapter.supports({ ...composition, width: 1919 }).supported).toBe(false);
    expect(adapter.supports({ ...composition, fps: 25 }).supported).toBe(false);
  });
});
