import { EventEmitter } from "node:events";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import { materializeArtifact, removeMaterializedArtifact } from "./artifact-store";
import { assertFastStart, validateMp4Output, validateProbeDocument } from "./probe";
import { HyperframesProducerBackend } from "./producer-backend";
import type {
  OutputValidationExpectation,
  RenderBackend,
  RenderJobSnapshot,
  RenderJobState,
  RenderServiceOptions,
  StartRenderRequest,
} from "./types";

const DEFAULT_FFMPEG_PATH = "/opt/homebrew/bin/ffmpeg";
const DEFAULT_FFPROBE_PATH = "/opt/homebrew/bin/ffprobe";
const TERMINAL_STATES = new Set<RenderJobState>(["cancelled", "failed", "succeeded"]);
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const JOB_METADATA_FILENAME = "job.json";
const MAX_JOB_METADATA_BYTES = 64 * 1024;

const ALLOWED_TRANSITIONS: Readonly<Record<RenderJobState, readonly RenderJobState[]>> = {
  queued: ["running", "cancelled"],
  running: ["cancelling", "failed", "succeeded"],
  cancelling: ["cancelled"],
  cancelled: [],
  failed: [],
  succeeded: [],
};

interface RenderJobRecord {
  snapshot: RenderJobSnapshot;
  request: StartRenderRequest;
  controller: AbortController;
  completion: Promise<RenderJobSnapshot>;
  resolveCompletion: (snapshot: RenderJobSnapshot) => void;
  publishing: boolean;
}

interface PersistedRenderJobV1 {
  schemaVersion: 1;
  jobId: string;
  compositionId: string;
  outputPath: string;
  partialPath: string;
  createdAt: string;
}

type OutputValidator = (
  filePath: string,
  expectation: OutputValidationExpectation,
  ffprobePath: string,
  signal?: AbortSignal,
) => Promise<void>;

export class RenderService {
  private readonly jobs = new Map<string, RenderJobRecord>();
  private readonly queue: RenderJobRecord[] = [];
  private readonly events = new EventEmitter();
  private readonly backend: RenderBackend;
  private readonly validator: OutputValidator;
  private readonly jobsRoot: string;
  private readonly ffmpegPath: string;
  private readonly ffprobePath: string;
  private readonly runtimeSourcePath?: string;
  private readonly maxConcurrent: number;
  private running = 0;
  private initialized = false;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: RenderServiceOptions) {
    this.jobsRoot = resolve(options.jobsRoot);
    this.ffmpegPath = resolve(options.ffmpegPath ?? DEFAULT_FFMPEG_PATH);
    this.ffprobePath = resolve(options.ffprobePath ?? DEFAULT_FFPROBE_PATH);
    this.runtimeSourcePath = options.runtimeSourcePath;
    this.maxConcurrent = Math.max(1, Math.trunc(options.maxConcurrent ?? 1));
    this.backend = options.backend ?? new HyperframesProducerBackend();
    if (options.validateOutput) {
      this.validator = options.validateOutput;
    } else if (options.probe) {
      this.validator = async (filePath, expectation, ffprobePath, signal) => {
        const file = await stat(filePath);
        if (!file.isFile() || file.size <= 0) throw new Error("Rendered MP4 is empty");
        const document = await options.probe?.(filePath, ffprobePath, signal);
        if (!document) throw new Error("ffprobe returned no document");
        validateProbeDocument(document, expectation);
        await assertFastStart(filePath, file.size);
      };
    } else {
      this.validator = validateMp4Output;
    }
  }

  /** Remove render artifacts and partial outputs left by a previous process. */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.jobsRoot, { recursive: true, mode: 0o700 });
    await cleanupOrphanedRenderState(this.jobsRoot);
    this.initialized = true;
  }

  start(request: StartRenderRequest): RenderJobSnapshot {
    if (this.shuttingDown) throw new Error("The render service is shutting down");
    validateStartRequest(request);
    const id = request.jobId ?? randomUUID();
    if (!JOB_ID_PATTERN.test(id)) throw new Error("Render job id is invalid");
    if (this.jobs.has(id)) throw new Error(`Render job ${id} already exists`);

    let resolveCompletion: (snapshot: RenderJobSnapshot) => void = () => undefined;
    const completion = new Promise<RenderJobSnapshot>((resolvePromise) => {
      resolveCompletion = resolvePromise;
    });
    const record: RenderJobRecord = {
      request,
      controller: new AbortController(),
      snapshot: {
        id,
        compositionId: request.artifact.manifest.compositionId,
        state: "queued",
        progress: 0,
        stage: "Queued",
        createdAt: new Date().toISOString(),
      },
      completion,
      resolveCompletion,
      publishing: false,
    };
    this.jobs.set(id, record);
    this.queue.push(record);
    this.emit(record);
    queueMicrotask(() => this.drain());
    return cloneSnapshot(record.snapshot);
  }

  get(jobId: string): RenderJobSnapshot | undefined {
    const record = this.jobs.get(jobId);
    return record ? cloneSnapshot(record.snapshot) : undefined;
  }

  list(): RenderJobSnapshot[] {
    return [...this.jobs.values()]
      .map((record) => cloneSnapshot(record.snapshot))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  waitFor(jobId: string): Promise<RenderJobSnapshot> {
    const record = this.jobs.get(jobId);
    if (!record) return Promise.reject(new Error(`Unknown render job: ${jobId}`));
    return record.completion.then(cloneSnapshot);
  }

  async cancel(jobId: string): Promise<boolean> {
    const record = this.jobs.get(jobId);
    if (!record || TERMINAL_STATES.has(record.snapshot.state)) return false;
    if (record.snapshot.state === "queued") {
      const index = this.queue.indexOf(record);
      if (index >= 0) this.queue.splice(index, 1);
      this.transition(record, "cancelled", "Cancelled before start");
      this.finish(record);
      return true;
    }
    if (record.snapshot.state === "running") {
      // Once the same-directory atomic rename begins, cancellation can no
      // longer be guaranteed without risking removal of a valid published
      // file. Report the request as too late and let the job finish.
      if (record.publishing) return false;
      this.transition(record, "cancelling", "Cancelling");
      record.controller.abort();
      return true;
    }
    return record.snapshot.state === "cancelling";
  }

  /** Cancel every pending job and wait for workers/encoders to terminate. */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      const active = [...this.jobs.values()].filter(
        (record) => !TERMINAL_STATES.has(record.snapshot.state),
      );
      await Promise.all(active.map((record) => this.cancel(record.snapshot.id)));
      await Promise.all(active.map((record) => record.completion));
    })();
    return this.shutdownPromise;
  }

  onJob(listener: (snapshot: RenderJobSnapshot) => void): () => void {
    this.events.on("job", listener);
    return () => this.events.off("job", listener);
  }

  private drain(): void {
    while (this.running < this.maxConcurrent) {
      const record = this.queue.shift();
      if (!record) return;
      if (record.snapshot.state !== "queued") continue;
      this.running += 1;
      void this.run(record).finally(() => {
        this.running -= 1;
        this.drain();
      });
    }
  }

  private async run(record: RenderJobRecord): Promise<void> {
    const { request, controller } = record;
    const jobDirectory = join(this.jobsRoot, record.snapshot.id);
    const projectDirectory = join(jobDirectory, "artifact");
    const partialPath = partialOutputPath(request.outputPath, record.snapshot.id);

    this.transition(record, "running", "Checking render tools", {
      startedAt: new Date().toISOString(),
    });
    try {
      await persistRenderJob(jobDirectory, {
        schemaVersion: 1,
        jobId: record.snapshot.id,
        compositionId: record.snapshot.compositionId,
        outputPath: request.outputPath,
        partialPath,
        createdAt: record.snapshot.createdAt,
      });
      await Promise.all([
        assertExecutable(this.ffmpegPath, "ffmpeg"),
        assertExecutable(this.ffprobePath, "ffprobe"),
      ]);
      await mkdir(dirname(request.outputPath), { recursive: true });
      await rm(partialPath, { force: true });

      this.updateProgress(record, 0.01, "Materializing composition");
      await materializeArtifact({
        artifact: request.artifact,
        destinationDir: projectDirectory,
        resolveAssetPath: request.resolveAssetPath,
        ...(this.runtimeSourcePath ? { runtimeSourcePath: this.runtimeSourcePath } : {}),
      });
      throwIfAborted(controller.signal);

      await this.backend.render({
        projectDir: projectDirectory,
        entryFile: request.artifact.manifest.entryFile,
        outputPath: partialPath,
        fps: request.artifact.manifest.fps,
        quality: request.quality ?? "standard",
        ffmpegPath: this.ffmpegPath,
        ffprobePath: this.ffprobePath,
        signal: controller.signal,
        onProgress: (progress, stage) => this.updateProgress(record, progress * 0.9, stage),
      });
      throwIfAborted(controller.signal);

      this.updateProgress(record, 0.93, "Validating MP4");
      await this.validator(
        partialPath,
        {
          width: request.artifact.manifest.width,
          height: request.artifact.manifest.height,
          fps: request.artifact.manifest.fps,
          durationMs: request.artifact.manifest.durationMs,
          expectAudio: request.expectAudio ?? artifactHasAudio(request.artifact.html),
        },
        this.ffprobePath,
        controller.signal,
      );
      throwIfAborted(controller.signal);

      record.publishing = true;
      this.updateProgress(record, 0.98, "Publishing MP4");
      await rename(partialPath, request.outputPath);
      this.transition(record, "succeeded", "Complete", {
        progress: 1,
        outputPath: request.outputPath,
        finishedAt: new Date().toISOString(),
      });
    } catch (error) {
      await rm(partialPath, { force: true }).catch(() => undefined);
      if (record.snapshot.state === "cancelling" || controller.signal.aborted || isAbortError(error)) {
        if (record.snapshot.state === "running") this.transition(record, "cancelling", "Cancelling");
        this.transition(record, "cancelled", "Cancelled", { finishedAt: new Date().toISOString() });
      } else {
        this.transition(record, "failed", "Failed", {
          error: errorMessage(error),
          finishedAt: new Date().toISOString(),
        });
      }
    } finally {
      await removeMaterializedArtifact(jobDirectory).catch(() => undefined);
      this.finish(record);
    }
  }

  private updateProgress(record: RenderJobRecord, progress: number, stage: string): void {
    if (record.snapshot.state !== "running") return;
    record.snapshot.progress = Math.max(record.snapshot.progress, Math.min(0.99, Math.max(0, progress)));
    record.snapshot.stage = stage;
    this.emit(record);
  }

  private transition(
    record: RenderJobRecord,
    next: RenderJobState,
    stage: string,
    patch: Partial<RenderJobSnapshot> = {},
  ): void {
    const current = record.snapshot.state;
    if (!ALLOWED_TRANSITIONS[current].includes(next)) {
      throw new Error(`Invalid render state transition: ${current} -> ${next}`);
    }
    record.snapshot = { ...record.snapshot, ...patch, state: next, stage };
    this.emit(record);
  }

  private emit(record: RenderJobRecord): void {
    this.events.emit("job", cloneSnapshot(record.snapshot));
  }

  private finish(record: RenderJobRecord): void {
    if (!TERMINAL_STATES.has(record.snapshot.state)) return;
    record.resolveCompletion(cloneSnapshot(record.snapshot));
  }
}

export function partialOutputPath(outputPath: string, jobId: string): string {
  const extension = extname(outputPath);
  const stem = basename(outputPath, extension);
  return join(dirname(outputPath), `${stem}.partial-${jobId}${extension}`);
}

export async function cleanupOrphanedPartialOutputs(
  directory: string,
  olderThanMs = 24 * 60 * 60 * 1000,
): Promise<string[]> {
  const removed: string[] = [];
  const now = Date.now();
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || !/\.partial-[A-Za-z0-9._-]+\.mp4$/.test(entry.name)) continue;
    const path = join(directory, entry.name);
    const info = await stat(path).catch(() => null);
    if (!info || now - info.mtimeMs < olderThanMs) continue;
    await rm(path, { force: true });
    removed.push(path);
  }
  return removed;
}

export async function cleanupOrphanedRenderJobDirectories(
  jobsRoot: string,
  olderThanMs = 24 * 60 * 60 * 1000,
): Promise<string[]> {
  const root = resolve(jobsRoot);
  const removed: string[] = [];
  const now = Date.now();
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const info = await stat(directory).catch(() => null);
    if (!info || now - info.mtimeMs < olderThanMs) continue;
    await rm(directory, { recursive: true, force: true });
    removed.push(directory);
  }
  return removed;
}

/**
 * Recover the only external side effect a crashed render can leave: its
 * same-directory partial MP4. Metadata is bounded and validated before use.
 */
export async function cleanupOrphanedRenderState(jobsRoot: string): Promise<string[]> {
  const root = resolve(jobsRoot);
  const removed: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const metadata = await readPersistedRenderJob(directory, entry.name);
    if (metadata) {
      await rm(metadata.partialPath, { force: true }).catch(() => undefined);
    }
    await rm(directory, { recursive: true, force: true });
    removed.push(directory);
  }
  return removed;
}

function validateStartRequest(request: StartRenderRequest): void {
  if (request.artifact.manifest.runtimeId !== "hyperframes") {
    throw new Error("Only HyperFrames artifacts can be rendered in v1");
  }
  if (extname(request.outputPath).toLowerCase() !== ".mp4") {
    throw new Error("Render output must be an MP4 file");
  }
  if (request.outputPath.includes("\0")) throw new Error("Render output path is invalid");
}

async function assertExecutable(path: string, label: string): Promise<void> {
  try {
    await access(path, constants.X_OK);
  } catch {
    throw new Error(`${label} is unavailable or not executable at ${path}`);
  }
}

function artifactHasAudio(html: string): boolean {
  return /<audio\b/i.test(html);
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const error = new Error("Render cancelled");
  error.name = "AbortError";
  throw error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "RenderCancelledError");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function cloneSnapshot(snapshot: RenderJobSnapshot): RenderJobSnapshot {
  return { ...snapshot };
}

async function persistRenderJob(
  jobDirectory: string,
  metadata: PersistedRenderJobV1,
): Promise<void> {
  await mkdir(jobDirectory, { recursive: true, mode: 0o700 });
  const destination = join(jobDirectory, JOB_METADATA_FILENAME);
  const temporary = join(jobDirectory, `${JOB_METADATA_FILENAME}.tmp-${process.pid}`);
  await writeFile(temporary, `${JSON.stringify(metadata, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  await rename(temporary, destination);
}

async function readPersistedRenderJob(
  jobDirectory: string,
  expectedJobId: string,
): Promise<PersistedRenderJobV1 | null> {
  const path = join(jobDirectory, JOB_METADATA_FILENAME);
  const info = await lstat(path).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > MAX_JOB_METADATA_BYTES) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (
    input.schemaVersion !== 1 ||
    input.jobId !== expectedJobId ||
    typeof input.compositionId !== "string" ||
    typeof input.outputPath !== "string" ||
    typeof input.partialPath !== "string" ||
    typeof input.createdAt !== "string" ||
    !JOB_ID_PATTERN.test(input.jobId)
  ) {
    return null;
  }
  const outputPath = resolve(input.outputPath);
  const expectedPartialPath = partialOutputPath(outputPath, expectedJobId);
  if (
    extname(outputPath).toLowerCase() !== ".mp4" ||
    resolve(input.partialPath) !== expectedPartialPath
  ) {
    return null;
  }
  return {
    schemaVersion: 1,
    jobId: expectedJobId,
    compositionId: input.compositionId,
    outputPath,
    partialPath: expectedPartialPath,
    createdAt: input.createdAt,
  };
}
