import { randomUUID } from "node:crypto";

import { utilityProcess, type UtilityProcess } from "electron";

import type { RenderBackend, RenderBackendInput } from "./types.js";

type WorkerMessage =
  | { type: "progress"; requestId: string; progress: number; stage: string }
  | { type: "succeeded"; requestId: string }
  | { type: "failed"; requestId: string; error: string };

/** Runs the pinned HyperFrames producer outside Electron main. */
export class UtilityProcessRenderBackend implements RenderBackend {
  constructor(
    private readonly workerPath: string,
    private readonly producerHeadlessShellPath?: string,
  ) {}

  render(input: RenderBackendInput): Promise<void> {
    if (input.signal.aborted) return Promise.reject(abortError());
    const requestId = randomUUID();
    const child = utilityProcess.fork(this.workerPath, [], {
      serviceName: "Excalidraw Agent Canvas Renderer",
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        EAC_RENDER_UTILITY: "1",
        ...(this.producerHeadlessShellPath
          ? { PRODUCER_HEADLESS_SHELL_PATH: this.producerHeadlessShellPath }
          : {}),
      },
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let forceKill: ReturnType<typeof setTimeout> | undefined;
      const stderr: Buffer[] = [];
      let stderrLength = 0;

      const cleanup = () => {
        input.signal.removeEventListener("abort", onAbort);
        child.removeListener("message", onMessage);
        child.removeListener("exit", onExit);
        if (forceKill) clearTimeout(forceKill);
      };
      const settle = (callback: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        child.kill();
        callback();
      };
      const onAbort = () => {
        child.postMessage({ type: "cancel", requestId });
        forceKill = setTimeout(() => child.kill(), 4_000);
        forceKill.unref?.();
      };
      const onMessage = (message: WorkerMessage) => {
        if (!message || message.requestId !== requestId) return;
        if (message.type === "progress") {
          input.onProgress(message.progress, message.stage);
        } else if (message.type === "succeeded") {
          settle(resolve);
        } else if (message.type === "failed") {
          settle(() => reject(new Error(message.error)));
        }
      };
      const onExit = (code: number) => {
        if (settled) return;
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        settle(() => reject(input.signal.aborted
          ? abortError()
          : new Error(`Render utility exited with code ${code}${detail ? `: ${detail}` : ""}`)));
      };

      input.signal.addEventListener("abort", onAbort, { once: true });
      child.on("message", onMessage);
      child.once("exit", onExit);
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrLength >= 16_384) return;
        const remaining = 16_384 - stderrLength;
        const slice = chunk.subarray(0, remaining);
        stderr.push(slice);
        stderrLength += slice.byteLength;
      });
      child.once("spawn", () => {
        child.postMessage({
          type: "start",
          requestId,
          input: {
            projectDir: input.projectDir,
            entryFile: input.entryFile,
            outputPath: input.outputPath,
            fps: input.fps,
            quality: input.quality,
            ffmpegPath: input.ffmpegPath,
            ffprobePath: input.ffprobePath,
          },
        });
      });
    });
  }
}

function abortError(): Error {
  const error = new Error("Render cancelled");
  error.name = "AbortError";
  return error;
}
