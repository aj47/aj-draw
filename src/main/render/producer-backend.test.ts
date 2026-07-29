import { describe, expect, it, vi } from "vitest";

import { HyperframesProducerBackend } from "./producer-backend";

describe("HyperframesProducerBackend", () => {
  it("uses the pinned public producer API, forwards cancellation, and restores binary env", async () => {
    const originalFfmpeg = process.env.HYPERFRAMES_FFMPEG_PATH;
    const originalFfprobe = process.env.HYPERFRAMES_FFPROBE_PATH;
    process.env.HYPERFRAMES_FFMPEG_PATH = "before-ffmpeg";
    process.env.HYPERFRAMES_FFPROBE_PATH = "before-ffprobe";
    const createRenderJob = vi.fn((config) => ({ progress: 0, currentStage: "Queued", config }));
    const executeRenderJob = vi.fn(async (job, projectDir, outputPath, progress, signal) => {
      expect(projectDir).toBe("/project");
      expect(outputPath).toBe("/output.partial.mp4");
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(process.env.HYPERFRAMES_FFMPEG_PATH).toBe("/custom/ffmpeg");
      expect(process.env.HYPERFRAMES_FFPROBE_PATH).toBe("/custom/ffprobe");
      job.progress = 55;
      job.currentStage = "Capturing";
      await progress(job, "Capturing");
    });
    const backend = new HyperframesProducerBackend({
      loadProducer: async () => ({ createRenderJob, executeRenderJob }),
    });
    const onProgress = vi.fn();

    try {
      await backend.render({
        projectDir: "/project",
        entryFile: "index.html",
        outputPath: "/output.partial.mp4",
        fps: 30,
        quality: "standard",
        ffmpegPath: "/custom/ffmpeg",
        ffprobePath: "/custom/ffprobe",
        signal: new AbortController().signal,
        onProgress,
      });
      expect(createRenderJob).toHaveBeenCalledWith(expect.objectContaining({
        fps: 30,
        format: "mp4",
        useGpu: false,
        strictness: "strict",
        hdrMode: "force-sdr",
      }));
      expect(executeRenderJob).toHaveBeenCalledOnce();
      expect(onProgress).toHaveBeenCalledWith(0.55, "Capturing");
      expect(process.env.HYPERFRAMES_FFMPEG_PATH).toBe("before-ffmpeg");
      expect(process.env.HYPERFRAMES_FFPROBE_PATH).toBe("before-ffprobe");
    } finally {
      if (originalFfmpeg === undefined) delete process.env.HYPERFRAMES_FFMPEG_PATH;
      else process.env.HYPERFRAMES_FFMPEG_PATH = originalFfmpeg;
      if (originalFfprobe === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH;
      else process.env.HYPERFRAMES_FFPROBE_PATH = originalFfprobe;
    }
  });

  it("fails closed instead of fetching a CLI when the API is unavailable", async () => {
    const backend = new HyperframesProducerBackend({ loadProducer: async () => ({}) });
    await expect(backend.render({
      projectDir: "/project",
      entryFile: "index.html",
      outputPath: "/output.mp4",
      fps: 30,
      quality: "standard",
      ffmpegPath: "/ffmpeg",
      ffprobePath: "/ffprobe",
      signal: new AbortController().signal,
      onProgress: () => undefined,
    })).rejects.toThrow(/no local HyperFrames CLI fallback/);
  });
});
