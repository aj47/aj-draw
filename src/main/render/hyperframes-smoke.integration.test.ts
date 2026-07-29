import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import type { CompositionV1 } from "@eac/model";
import { compileHyperframesComposition } from "@eac/runtime";

import { RenderService } from "./render-service";

const smokeTest = process.env.EAC_HYPERFRAMES_SMOKE === "1" ? it : it.skip;

smokeTest("renders and validates a real half-second HyperFrames MP4", async () => {
  const root = await mkdtemp(join(tmpdir(), "eac-hyperframes-smoke-"));
  try {
    const now = new Date(0).toISOString();
    const composition: CompositionV1 = {
      schemaVersion: 1,
      id: "smoke-composition",
      name: "Smoke",
      width: 320,
      height: 180,
      fps: 30,
      durationMs: 500,
      background: "#101010",
      runtimeId: "hyperframes",
      sourceBindings: [],
      layers: [{
        schemaVersion: 1,
        id: "smoke-text",
        name: "Smoke text",
        type: "text",
        sourceElementIds: [],
        zIndex: 1,
        startMs: 0,
        durationMs: 500,
        sourceInMs: 0,
        playbackRate: 1,
        baseTransform: {
          x: 40,
          y: 65,
          width: 240,
          height: 50,
          scaleX: 1,
          scaleY: 1,
          rotation: 0,
          opacity: 1,
        },
        keyframes: [],
        transitions: [],
        text: "HyperFrames smoke",
      }],
      acceptedPromptHistory: [],
      createdAt: now,
      updatedAt: now,
    };
    const outputPath = join(root, "smoke.mp4");
    const service = new RenderService({ jobsRoot: join(root, "jobs") });
    const job = service.start({
      artifact: compileHyperframesComposition(composition),
      outputPath,
      resolveAssetPath: () => { throw new Error("Unexpected asset request"); },
    });

    const result = await service.waitFor(job.id);
    expect(result.state, result.error).toBe("succeeded");
    expect((await stat(outputPath)).size).toBeGreaterThan(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
