import { spawn } from "node:child_process";
import { open, stat } from "node:fs/promises";

import type {
  OutputValidationExpectation,
  ProbeDocument,
} from "./types";

const MAX_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024;
const FASTSTART_SCAN_BYTES = 4 * 1024 * 1024;

export async function probeMedia(
  filePath: string,
  ffprobePath: string,
  signal?: AbortSignal,
): Promise<ProbeDocument> {
  const output = await runAndCapture(
    ffprobePath,
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", filePath],
    signal,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error("ffprobe returned invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ffprobe returned an invalid document");
  }
  return parsed as ProbeDocument;
}

export async function validateMp4Output(
  filePath: string,
  expectation: OutputValidationExpectation,
  ffprobePath: string,
  signal?: AbortSignal,
): Promise<void> {
  const file = await stat(filePath);
  if (!file.isFile() || file.size <= 0) throw new Error("Rendered MP4 is empty");

  const document = await probeMedia(filePath, ffprobePath, signal);
  validateProbeDocument(document, expectation);
  await assertFastStart(filePath, file.size);
}

export function validateProbeDocument(
  document: ProbeDocument,
  expectation: OutputValidationExpectation,
): void {
  const streams = document.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  if (!video) throw new Error("Rendered MP4 has no video stream");
  if (video.codec_name !== "h264") {
    throw new Error(`Rendered video codec must be H.264; got ${video.codec_name ?? "unknown"}`);
  }
  if (video.pix_fmt !== "yuv420p") {
    throw new Error(`Rendered pixel format must be yuv420p; got ${video.pix_fmt ?? "unknown"}`);
  }
  if (video.width !== expectation.width || video.height !== expectation.height) {
    throw new Error(
      `Rendered dimensions ${video.width ?? "?"}x${video.height ?? "?"} do not match ${expectation.width}x${expectation.height}`,
    );
  }

  const audio = streams.filter((stream) => stream.codec_type === "audio");
  if (expectation.expectAudio && audio.length === 0) {
    throw new Error("Rendered MP4 is missing its audio stream");
  }
  if (audio.some((stream) => stream.codec_name !== "aac")) {
    throw new Error("Rendered audio codec must be AAC");
  }

  const actualFps = parseFrameRate(video.avg_frame_rate ?? video.r_frame_rate);
  if (!Number.isFinite(actualFps) || Math.abs(actualFps - expectation.fps) > 0.05) {
    throw new Error(
      `Rendered frame rate ${Number.isFinite(actualFps) ? actualFps.toFixed(3) : "unknown"} does not match ${expectation.fps} fps`,
    );
  }

  const durationSeconds = Number(document.format?.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("Rendered MP4 has no valid duration");
  }
  const expectedSeconds = expectation.durationMs / 1000;
  const tolerance = Math.max(0.25, 2 / expectation.fps);
  if (Math.abs(durationSeconds - expectedSeconds) > tolerance) {
    throw new Error(
      `Rendered duration ${durationSeconds}s does not match ${expectedSeconds}s (±${tolerance}s)`,
    );
  }
}

function parseFrameRate(value: string | undefined): number {
  if (!value) return Number.NaN;
  const [numeratorText, denominatorText] = value.split("/", 2);
  const numerator = Number(numeratorText);
  const denominator = denominatorText === undefined ? 1 : Number(denominatorText);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return Number.NaN;
  }
  return numerator / denominator;
}

export async function assertFastStart(filePath: string, fileSize?: number): Promise<void> {
  const size = fileSize ?? (await stat(filePath)).size;
  const bytesToRead = Math.min(size, FASTSTART_SCAN_BYTES);
  const buffer = Buffer.alloc(bytesToRead);
  const handle = await open(filePath, "r");
  let bytesRead = 0;
  try {
    ({ bytesRead } = await handle.read(buffer, 0, bytesToRead, 0));
  } finally {
    await handle.close();
  }
  const atoms = readTopLevelAtoms(buffer.subarray(0, bytesRead), size);
  const moov = atoms.find((atom) => atom.type === "moov");
  const mdat = atoms.find((atom) => atom.type === "mdat");
  if (mdat && (!moov || moov.offset > mdat.offset)) {
    throw new Error("Rendered MP4 is not fast-start optimized");
  }
  if (!moov) throw new Error("Rendered MP4 is missing fast-start metadata near the file head");
}

interface Mp4AtomLocation {
  type: string;
  offset: number;
}

function readTopLevelAtoms(buffer: Buffer, fileSize: number): Mp4AtomLocation[] {
  const atoms: Mp4AtomLocation[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const compactSize = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    let atomSize: number;
    let headerSize = 8;
    if (compactSize === 1) {
      if (offset + 16 > buffer.length) break;
      const extendedSize = buffer.readBigUInt64BE(offset + 8);
      if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) break;
      atomSize = Number(extendedSize);
      headerSize = 16;
    } else if (compactSize === 0) {
      atomSize = fileSize - offset;
    } else {
      atomSize = compactSize;
    }
    if (atomSize < headerSize || offset + atomSize > fileSize) break;
    atoms.push({ type, offset });
    if (type === "mdat" && !atoms.some((atom) => atom.type === "moov")) break;
    offset += atomSize;
  }
  return atoms;
}

async function runAndCapture(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw abortError();
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = (): void => {
      child.kill("SIGTERM");
      finish(() => reject(abortError()));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_PROBE_OUTPUT_BYTES) {
        child.kill("SIGTERM");
        finish(() => reject(new Error("ffprobe output exceeded its safety limit")));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) => {
      finish(() => {
        if (code === 0) resolve(Buffer.concat(stdout).toString("utf8"));
        else reject(new Error(`ffprobe exited with code ${String(code)}: ${Buffer.concat(stderr).toString("utf8").trim()}`));
      });
    });
  });
}

function abortError(): Error {
  const error = new Error("Operation cancelled");
  error.name = "AbortError";
  return error;
}
