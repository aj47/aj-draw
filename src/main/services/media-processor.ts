import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { extname } from "node:path";
import { z } from "zod";

const MAX_TOOL_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_DERIVATIVE_BYTES = 512 * 1024 * 1024;

const ProbeSchema = z.object({
  streams: z.array(z.object({
    codec_type: z.string().optional(),
    codec_name: z.string().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    duration: z.string().optional(),
  }).passthrough()).max(128),
  format: z.object({
    duration: z.string().optional(),
    format_name: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

export type MediaKind = "video" | "audio";

export type MediaProbe = {
  kind: MediaKind;
  durationMs: number;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string;
  formatNames: string[];
  requiresProxy: boolean;
};

export type MediaToolRunner = (
  executable: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: MediaToolRunner = (executable, args) => new Promise((resolve, reject) => {
  execFile(
    executable,
    [...args],
    {
      encoding: "utf8",
      maxBuffer: MAX_TOOL_OUTPUT_BYTES,
      timeout: 120_000,
      windowsHide: true,
    },
    (error, stdout, stderr) => {
      if (error) {
        const detail = stderr.trim().slice(0, 4_096);
        reject(new Error(`${executable} failed${detail ? `: ${detail}` : ""}`, { cause: error }));
        return;
      }
      resolve({ stdout, stderr });
    },
  );
});

function durationMs(document: z.infer<typeof ProbeSchema>): number {
  const streamDurations = document.streams
    .map((stream) => Number(stream.duration))
    .filter((value) => Number.isFinite(value) && value > 0);
  const formatDuration = Number(document.format?.duration);
  const seconds = Number.isFinite(formatDuration) && formatDuration > 0
    ? formatDuration
    : Math.max(0, ...streamDurations);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 24 * 60 * 60) {
    throw new Error("Media duration is missing or outside the 24-hour import limit");
  }
  return Math.round(seconds * 1000);
}
export async function probeMedia(
  filePath: string,
  ffprobePath: string,
  expectedKind: MediaKind,
  run: MediaToolRunner = defaultRunner,
): Promise<MediaProbe> {
  const { stdout } = await run(ffprobePath, [
    "-v", "error",
    "-show_entries", "format=duration,format_name:stream=codec_type,codec_name,width,height,duration",
    "-of", "json",
    filePath,
  ]);
  const document = ProbeSchema.parse(JSON.parse(stdout) as unknown);
  const video = document.streams.find((stream) => stream.codec_type === "video");
  const audio = document.streams.find((stream) => stream.codec_type === "audio");
  if (expectedKind === "video" && !video) throw new Error("The selected file has no decodable video stream");
  if (expectedKind === "audio" && !audio) throw new Error("The selected file has no decodable audio stream");

  const formats = (document.format?.format_name ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const suffix = extname(filePath).toLowerCase();
  const videoSafe = expectedKind === "video" && video?.codec_name === "h264" &&
    suffix === ".mp4" && (!audio || audio.codec_name === "aac");
  const audioSafe = expectedKind === "audio" && (
    (suffix === ".m4a" && audio?.codec_name === "aac") ||
    (suffix === ".mp3" && audio?.codec_name === "mp3")
  );

  return {
    kind: expectedKind,
    durationMs: durationMs(document),
    ...(video?.width ? { width: video.width } : {}),
    ...(video?.height ? { height: video.height } : {}),
    ...(video?.codec_name ? { videoCodec: video.codec_name } : {}),
    ...(audio?.codec_name ? { audioCodec: audio.codec_name } : {}),
    formatNames: formats,
    requiresProxy: !(videoSafe || audioSafe),
  };
}

export async function createBrowserSafeProxy(
  inputPath: string,
  outputPath: string,
  kind: MediaKind,
  ffmpegPath: string,
  run: MediaToolRunner = defaultRunner,
): Promise<void> {
  const common = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", inputPath];
  const args = kind === "video"
    ? [
      ...common,
      "-map", "0:v:0",
      "-map", "0:a:0?",
      "-c:v", "libx264",
      "-preset", "medium",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "192k",
      "-movflags", "+faststart",
      outputPath,
    ]
    : [
      ...common,
      "-map", "0:a:0",
      "-vn",
      "-c:a", "aac",
      "-b:a", "192k",
      "-movflags", "+faststart",
      outputPath,
    ];
  await run(ffmpegPath, args);
  await assertDerivative(outputPath, "Media proxy");
}

export async function createVideoPoster(
  inputPath: string,
  outputPath: string,
  ffmpegPath: string,
  run: MediaToolRunner = defaultRunner,
): Promise<void> {
  await run(ffmpegPath, [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-ss", "0",
    "-i", inputPath,
    "-frames:v", "1",
    "-an",
    "-vf", "scale=1280:-2:force_original_aspect_ratio=decrease",
    "-q:v", "3",
    outputPath,
  ]);
  await assertDerivative(outputPath, "Video poster");
}

async function assertDerivative(path: string, label: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_DERIVATIVE_BYTES) {
    throw new Error(`${label} is empty, unsafe, or exceeds 512 MB`);
  }
}
