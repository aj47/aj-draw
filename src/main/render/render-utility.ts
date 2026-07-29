import { HyperframesProducerBackend } from "./producer-backend.js";

type StartMessage = {
  type: "start";
  requestId: string;
  input: {
    projectDir: string;
    entryFile: string;
    outputPath: string;
    fps: number;
    quality: "draft" | "standard" | "high";
    ffmpegPath: string;
    ffprobePath: string;
  };
};

type CancelMessage = { type: "cancel"; requestId: string };
type ParentMessage = StartMessage | CancelMessage;

const backend = new HyperframesProducerBackend();
const controllers = new Map<string, AbortController>();

process.parentPort.on("message", (event) => {
  const message = event.data as ParentMessage;
  if (!message || typeof message !== "object" || typeof message.requestId !== "string") return;
  if (message.type === "cancel") {
    controllers.get(message.requestId)?.abort();
    return;
  }
  if (message.type !== "start" || controllers.has(message.requestId)) return;
  const controller = new AbortController();
  controllers.set(message.requestId, controller);
  void backend.render({
    ...message.input,
    signal: controller.signal,
    onProgress: (progress, stage) => {
      process.parentPort.postMessage({
        type: "progress",
        requestId: message.requestId,
        progress,
        stage,
      });
    },
  }).then(() => {
    process.parentPort.postMessage({ type: "succeeded", requestId: message.requestId });
  }).catch((error: unknown) => {
    process.parentPort.postMessage({
      type: "failed",
      requestId: message.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }).finally(() => {
    controllers.delete(message.requestId);
  });
});
