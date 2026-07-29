import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { CompositionV1 } from "@eac/model";
import { compileHyperframesComposition } from "@eac/runtime";

import { RenderService, partialOutputPath } from "./render-service";
import type { RenderBackend } from "./types";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function setup(): Promise<{ root: string; ffmpeg: string; ffprobe: string }> {
  const root = await mkdtemp(join(tmpdir(), "eac-render-test-"));
  temporaryDirectories.push(root);
  const ffmpeg = join(root, "ffmpeg");
  const ffprobe = join(root, "ffprobe");
  await Promise.all([writeFile(ffmpeg, "#!/bin/sh\n"), writeFile(ffprobe, "#!/bin/sh\n")]);
  await Promise.all([chmod(ffmpeg, 0o700), chmod(ffprobe, 0o700)]);
  return { root, ffmpeg, ffprobe };
}

function artifact() {
  const composition: CompositionV1 = {
    schemaVersion: 1,
    id: "composition",
    name: "Composition",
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
  };
  return compileHyperframesComposition(composition);
}

describe("RenderService", () => {
  it("runs queued jobs through validation and atomically publishes the partial", async () => {
    const { root, ffmpeg, ffprobe } = await setup();
    const outputPath = join(root, "renders", "composition.mp4");
    const backend: RenderBackend = {
      render: vi.fn(async (input) => {
        input.onProgress(0.5, "Capturing frames");
        await writeFile(input.outputPath, "ftyp....moov....mdat....video");
      }),
    };
    const validateOutput = vi.fn(async () => undefined);
    const service = new RenderService({
      jobsRoot: join(root, "jobs"),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      backend,
      validateOutput,
    });
    const states: string[] = [];
    let lateCancel: Promise<boolean> | undefined;
    service.onJob((job) => {
      states.push(job.state);
      if (job.stage === "Publishing MP4") lateCancel = service.cancel(job.id);
    });

    const queued = service.start({
      jobId: "job-success",
      artifact: artifact(),
      outputPath,
      resolveAssetPath: () => "unused",
    });
    expect(queued.state).toBe("queued");

    const result = await service.waitFor(queued.id);
    expect(result).toMatchObject({
      state: "succeeded",
      progress: 1,
      stage: "Complete",
      outputPath,
    });
    expect(await readFile(outputPath, "utf8")).toContain("video");
    await expect(readFile(partialOutputPath(outputPath, queued.id))).rejects.toThrow();
    expect(states[0]).toBe("queued");
    expect(states).toContain("running");
    expect(states.at(-1)).toBe("succeeded");
    await expect(lateCancel).resolves.toBe(false);
    expect(validateOutput).toHaveBeenCalledOnce();
  });

  it("enters cancelling, aborts the backend, removes the partial, and ends cancelled", async () => {
    const { root, ffmpeg, ffprobe } = await setup();
    const outputPath = join(root, "render.mp4");
    let announceStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { announceStarted = resolve; });
    const backend: RenderBackend = {
      render: async (input) => {
        await writeFile(input.outputPath, "partial bytes");
        announceStarted();
        await new Promise<void>((_resolve, reject) => {
          input.signal.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
      },
    };
    const service = new RenderService({
      jobsRoot: join(root, "jobs"),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      backend,
      validateOutput: async () => undefined,
    });
    const states: string[] = [];
    service.onJob((job) => states.push(job.state));
    const job = service.start({
      jobId: "job-cancel",
      artifact: artifact(),
      outputPath,
      resolveAssetPath: () => "unused",
    });
    await started;

    await expect(service.cancel(job.id)).resolves.toBe(true);
    expect(service.get(job.id)?.state).toBe("cancelling");
    const result = await service.waitFor(job.id);

    expect(result.state).toBe("cancelled");
    expect(states).toContain("cancelling");
    expect(states.at(-1)).toBe("cancelled");
    await expect(readFile(outputPath)).rejects.toThrow();
    await expect(readFile(partialOutputPath(outputPath, job.id))).rejects.toThrow();
  });

  it("keeps an existing output intact when validation fails", async () => {
    const { root, ffmpeg, ffprobe } = await setup();
    const outputPath = join(root, "render.mp4");
    await writeFile(outputPath, "previous-good-render");
    const backend: RenderBackend = {
      render: async (input) => writeFile(input.outputPath, "bad-new-render"),
    };
    const service = new RenderService({
      jobsRoot: join(root, "jobs"),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      backend,
      validateOutput: async () => { throw new Error("codec mismatch"); },
    });
    const job = service.start({ artifact: artifact(), outputPath, resolveAssetPath: () => "unused" });

    const result = await service.waitFor(job.id);
    expect(result).toMatchObject({ state: "failed", error: "codec mismatch" });
    expect(await readFile(outputPath, "utf8")).toBe("previous-good-render");
    await expect(readFile(partialOutputPath(outputPath, job.id))).rejects.toThrow();
  });

  it("cancels a queued job without starting its backend", async () => {
    const { root, ffmpeg, ffprobe } = await setup();
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const backend: RenderBackend = { render: vi.fn(async () => firstGate) };
    const service = new RenderService({
      jobsRoot: join(root, "jobs"),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      backend,
      validateOutput: async () => undefined,
      maxConcurrent: 1,
    });
    const first = service.start({ artifact: artifact(), outputPath: join(root, "one.mp4"), resolveAssetPath: () => "unused" });
    await vi.waitFor(() => expect(service.get(first.id)?.state).toBe("running"));
    const second = service.start({ artifact: artifact(), outputPath: join(root, "two.mp4"), resolveAssetPath: () => "unused" });
    expect(service.get(second.id)?.state).toBe("queued");

    await service.cancel(second.id);
    expect((await service.waitFor(second.id)).state).toBe("cancelled");
    releaseFirst();
    await service.waitFor(first.id);
    expect(backend.render).toHaveBeenCalledOnce();
  });

  it("removes a crashed job artifact and its recorded partial on startup", async () => {
    const { root, ffmpeg, ffprobe } = await setup();
    const jobsRoot = join(root, "jobs");
    const jobId = "orphan-job";
    const jobDirectory = join(jobsRoot, jobId);
    const outputPath = join(root, "exports", "orphan.mp4");
    const partialPath = partialOutputPath(outputPath, jobId);
    await mkdir(jobDirectory, { recursive: true });
    await mkdir(join(root, "exports"), { recursive: true });
    await writeFile(partialPath, "abandoned partial");
    await writeFile(join(jobDirectory, "job.json"), JSON.stringify({
      schemaVersion: 1,
      jobId,
      compositionId: "composition",
      outputPath,
      partialPath,
      createdAt: "2026-07-28T00:00:00.000Z",
    }));

    const service = new RenderService({
      jobsRoot,
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      backend: { render: async () => undefined },
      validateOutput: async () => undefined,
    });
    await service.initialize();

    await expect(readFile(partialPath)).rejects.toThrow();
    await expect(readFile(join(jobDirectory, "job.json"))).rejects.toThrow();
  });

  it("cancels and waits for active work during shutdown", async () => {
    const { root, ffmpeg, ffprobe } = await setup();
    let announceStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { announceStarted = resolve; });
    const service = new RenderService({
      jobsRoot: join(root, "jobs"),
      ffmpegPath: ffmpeg,
      ffprobePath: ffprobe,
      backend: {
        render: async (input) => {
          announceStarted();
          await new Promise<void>((_resolve, reject) => {
            input.signal.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            }, { once: true });
          });
        },
      },
      validateOutput: async () => undefined,
    });
    const job = service.start({
      jobId: "shutdown-job",
      artifact: artifact(),
      outputPath: join(root, "shutdown.mp4"),
      resolveAssetPath: () => "unused",
    });
    await started;

    await service.shutdown();

    expect((await service.waitFor(job.id)).state).toBe("cancelled");
    expect(() => service.start({
      artifact: artifact(),
      outputPath: join(root, "after-shutdown.mp4"),
      resolveAssetPath: () => "unused",
    })).toThrow(/shutting down/);
  });
});
