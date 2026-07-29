import { spawn } from "node:child_process";

import type { RenderBackend, RenderBackendInput } from "./types";

const FFMPEG_PATH_ENV = "HYPERFRAMES_FFMPEG_PATH";
const FFPROBE_PATH_ENV = "HYPERFRAMES_FFPROBE_PATH";
const MAX_CLI_ERROR_BYTES = 1024 * 1024;

interface ProducerJobLike {
  progress: number;
  currentStage: string;
}

interface ProducerModuleLike {
  createRenderJob?: (config: {
    fps: number;
    quality: "draft" | "standard" | "high";
    format: "mp4";
    useGpu: false;
    strictness: "strict";
    entryFile: string;
    hdrMode: "force-sdr";
  }) => ProducerJobLike;
  executeRenderJob?: (
    job: ProducerJobLike,
    projectDir: string,
    outputPath: string,
    progress?: (job: ProducerJobLike, message: string) => void | Promise<void>,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export interface HyperframesProducerBackendOptions {
  loadProducer?: () => Promise<ProducerModuleLike>;
  /**
   * Explicit local `hyperframes` executable. This is used only when the pinned
   * producer package lacks its public API; no network package install occurs.
   */
  cliPath?: string;
}

/**
 * Adapter for @hyperframes/producer 0.7.78. Binary overrides are process env
 * variables because that is the producer's public configuration surface; the
 * desktop runs this backend in its dedicated utility process.
 */
export class HyperframesProducerBackend implements RenderBackend {
  private readonly loadProducer: () => Promise<ProducerModuleLike>;
  private readonly cliPath?: string;

  constructor(options: HyperframesProducerBackendOptions = {}) {
    this.loadProducer = options.loadProducer ?? (async () => (
      await import("@hyperframes/producer") as unknown as ProducerModuleLike
    ));
    this.cliPath = options.cliPath;
  }

  async render(input: RenderBackendInput): Promise<void> {
    const producer = await this.loadProducer();
    if (producer.createRenderJob && producer.executeRenderJob) {
      await withFfmpegEnvironment(input.ffmpegPath, input.ffprobePath, async () => {
        const job = producer.createRenderJob?.({
          fps: input.fps,
          quality: input.quality,
          format: "mp4",
          useGpu: false,
          strictness: "strict",
          entryFile: input.entryFile,
          hdrMode: "force-sdr",
        });
        if (!job || !producer.executeRenderJob) throw new Error("HyperFrames producer API disappeared during render startup");
        await producer.executeRenderJob(
          job,
          input.projectDir,
          input.outputPath,
          (progressJob) => {
            input.onProgress(progressJob.progress / 100, progressJob.currentStage);
          },
          input.signal,
        );
      });
      return;
    }

    if (!this.cliPath) {
      throw new Error(
        "@hyperframes/producer does not expose createRenderJob/executeRenderJob and no local HyperFrames CLI fallback was configured",
      );
    }
    await runCliFallback(this.cliPath, input);
  }
}

async function withFfmpegEnvironment<T>(
  ffmpegPath: string,
  ffprobePath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previousFfmpeg = process.env[FFMPEG_PATH_ENV];
  const previousFfprobe = process.env[FFPROBE_PATH_ENV];
  process.env[FFMPEG_PATH_ENV] = ffmpegPath;
  process.env[FFPROBE_PATH_ENV] = ffprobePath;
  try {
    return await operation();
  } finally {
    restoreEnvironment(FFMPEG_PATH_ENV, previousFfmpeg);
    restoreEnvironment(FFPROBE_PATH_ENV, previousFfprobe);
  }
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * Compatibility escape hatch for a future producer release that removes the
 * JS API. It invokes only an explicitly configured, already-installed CLI.
 */
async function runCliFallback(command: string, input: RenderBackendInput): Promise<void> {
  if (input.signal.aborted) throw abortError();
  await withFfmpegEnvironment(input.ffmpegPath, input.ffprobePath, () => new Promise<void>((resolve, reject) => {
    const child = spawn(
      command,
      [
        "render",
        "--output",
        input.outputPath,
        "--fps",
        String(input.fps),
        "--quality",
        input.quality,
        "--entry",
        input.entryFile,
        "--no-gpu",
      ],
      {
        cwd: input.projectDir,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      },
    );
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;
    const settle = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = (): void => {
      child.kill("SIGTERM");
      settle(() => reject(abortError()));
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_CLI_ERROR_BYTES) stderr.push(chunk);
    });
    child.on("error", (error) => settle(() => reject(error)));
    child.on("close", (code) => settle(() => {
      if (code === 0) resolve();
      else reject(new Error(`HyperFrames CLI exited with code ${String(code)}: ${Buffer.concat(stderr).toString("utf8").trim()}`));
    }));
  }));
}

function abortError(): Error {
  const error = new Error("Render cancelled");
  error.name = "AbortError";
  return error;
}
