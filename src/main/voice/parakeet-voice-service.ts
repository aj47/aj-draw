import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { app } from "electron";

const execFileAsync = promisify(execFile);
const PREPARE_TIMEOUT_MS = 120_000;
const TRANSCRIBE_TIMEOUT_MS = 45_000;
const MAX_STDERR_CHARS = 8_000;

type PendingRequest = {
  wavPath: string;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type WorkerMessage =
  | { type: "ready" }
  | { type: "fatal"; error?: unknown }
  | { type: "result"; id?: unknown; text?: unknown }
  | { type: "error"; id?: unknown; error?: unknown };

export type ParakeetVoiceServiceOptions = {
  appDataDirectory: string;
  transcribeAnythingPath?: string;
  parakeetPythonPath?: string;
  workerScriptPath?: string;
};

export class ParakeetVoiceService {
  private readonly tempDirectory: string;
  private readonly transcribeAnythingPath: string;
  private readonly configuredPythonPath?: string;
  private readonly workerScriptPath: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private preparePromise: Promise<void> | null = null;
  private prepareResolve: (() => void) | null = null;
  private prepareReject: ((error: Error) => void) | null = null;
  private prepareTimer: ReturnType<typeof setTimeout> | null = null;
  private stdoutBuffer = "";
  private stderr = "";
  private readonly pending = new Map<string, PendingRequest>();
  private stopping = false;
  private lifecycleVersion = 0;

  constructor(options: ParakeetVoiceServiceOptions) {
    this.tempDirectory = join(options.appDataDirectory, "tmp", "voice");
    this.transcribeAnythingPath = options.transcribeAnythingPath ??
      process.env.EAC_TRANSCRIBE_ANYTHING_PATH ??
      join(homedir(), ".local", "bin", "transcribe-anything");
    this.configuredPythonPath = options.parakeetPythonPath ?? process.env.EAC_PARAKEET_PYTHON_PATH;
    this.workerScriptPath = options.workerScriptPath ?? (app.isPackaged
      ? join(process.resourcesPath, "voice", "parakeet-voice-server.py")
      : resolve(process.cwd(), "scripts", "parakeet-voice-server.py"));
  }

  prepare(): Promise<void> {
    if (this.preparePromise) return this.preparePromise;
    const lifecycleVersion = this.lifecycleVersion;
    const preparation = this.startWorker(lifecycleVersion);
    this.preparePromise = preparation;
    void preparation.catch(() => {
      if (this.preparePromise === preparation) this.preparePromise = null;
    });
    return preparation;
  }

  private async startWorker(lifecycleVersion: number): Promise<void> {
    this.stopping = false;
    const [pythonPath] = await Promise.all([
      this.resolveParakeetPython(),
      access(this.workerScriptPath, constants.R_OK),
      mkdir(this.tempDirectory, { recursive: true, mode: 0o700 }),
    ]);
    if (lifecycleVersion !== this.lifecycleVersion) throw new Error("Voice transcription cancelled");
    const child = spawn(pythonPath, [this.workerScriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        PYTHONUNBUFFERED: "1",
      },
    });
    this.child = child;
    this.stdoutBuffer = "";
    this.stderr = "";
    const ready = new Promise<void>((resolvePrepare, rejectPrepare) => {
      this.prepareResolve = resolvePrepare;
      this.prepareReject = rejectPrepare;
      this.prepareTimer = setTimeout(() => {
        this.failWorker(new Error("Parakeet did not become ready within two minutes"));
      }, PREPARE_TIMEOUT_MS);
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.consumeStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-MAX_STDERR_CHARS);
    });
    child.on("error", (error) => this.failWorker(error));
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      const detail = this.stderr.trim();
      const suffix = detail ? `: ${detail.slice(-1_000)}` : "";
      this.failWorker(new Error(
        this.stopping
          ? "Parakeet stopped"
          : `Parakeet exited unexpectedly (${signal ?? code ?? "unknown"})${suffix}`,
      ));
    });
    return ready;
  }

  async transcribe(samplesBuffer: ArrayBuffer, sampleRate: number): Promise<string> {
    if (sampleRate !== 16_000) throw new Error("Voice audio must be 16 kHz mono PCM");
    if (samplesBuffer.byteLength === 0 || samplesBuffer.byteLength % 4 !== 0) {
      throw new Error("Voice audio is empty or malformed");
    }
    if (samplesBuffer.byteLength > 4 * 16_000 * 35) {
      throw new Error("Voice utterances cannot exceed 35 seconds");
    }
    await this.prepare();
    if (this.pending.size > 0) throw new Error("Parakeet is already transcribing an instruction");
    const child = this.child;
    if (!child || child.stdin.destroyed) throw new Error("Parakeet is not available");
    const id = randomUUID();
    const wavPath = join(this.tempDirectory, `${id}.wav`);
    await writeFile(wavPath, encodeFloat32Wav(samplesBuffer, sampleRate), { mode: 0o600 });
    return new Promise<string>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.stopWorker(new Error("Parakeet transcription timed out"));
      }, TRANSCRIBE_TIMEOUT_MS);
      this.pending.set(id, { wavPath, resolve: resolveRequest, reject: rejectRequest, timer });
      child.stdin.write(`${JSON.stringify({ id, wavPath })}\n`, "utf8", (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        void rm(wavPath, { force: true });
        rejectRequest(error);
      });
    });
  }

  cancel(): void {
    this.lifecycleVersion += 1;
    this.stopWorker(new Error("Voice transcription cancelled"));
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.lifecycleVersion += 1;
    this.stopWorker(new Error("Voice transcription stopped"));
    await rm(this.tempDirectory, { recursive: true, force: true }).catch(() => undefined);
  }

  private async resolveParakeetPython(): Promise<string> {
    if (this.configuredPythonPath) {
      await access(this.configuredPythonPath, constants.X_OK);
      return this.configuredPythonPath;
    }
    await access(this.transcribeAnythingPath, constants.X_OK);
    const resolvedCli = await realpath(this.transcribeAnythingPath);
    const firstLine = (await readFile(resolvedCli, "utf8")).split(/\r?\n/u, 1)[0] ?? "";
    const managerPython = firstLine.startsWith("#!") ? firstLine.slice(2).trim() : "";
    if (!managerPython.startsWith("/") || managerPython.includes("\u0000")) {
      throw new Error("Transcribe Anything has an unsupported launcher");
    }
    await access(managerPython, constants.X_OK);
    const { stdout } = await execFileAsync(managerPython, [
      "-c",
      "import inspect, transcribe_anything.parakeet_mlx as p; print(inspect.getfile(p))",
    ], { timeout: 10_000, maxBuffer: 32_768 });
    const modulePath = stdout.trim().split(/\r?\n/u).at(-1) ?? "";
    if (!modulePath.startsWith("/") || modulePath.includes("\u0000")) {
      throw new Error("Could not locate the Transcribe Anything Parakeet environment");
    }
    const pythonPath = join(dirname(modulePath), "venv", "parakeet_mlx", ".venv", "bin", "python");
    await access(pythonPath, constants.X_OK);
    return pythonPath;
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message: WorkerMessage;
      try {
        message = JSON.parse(line) as WorkerMessage;
      } catch {
        this.stderr = `${this.stderr}\n${line}`.slice(-MAX_STDERR_CHARS);
        continue;
      }
      this.handleMessage(message);
    }
  }

  private handleMessage(message: WorkerMessage): void {
    if (message.type === "ready") {
      if (this.prepareTimer) clearTimeout(this.prepareTimer);
      this.prepareTimer = null;
      this.prepareResolve?.();
      this.prepareResolve = null;
      this.prepareReject = null;
      return;
    }
    if (message.type === "fatal") {
      this.failWorker(new Error(`Parakeet failed to load: ${String(message.error ?? "unknown error")}`));
      return;
    }
    const id = typeof message.id === "string" ? message.id : "";
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    void rm(pending.wavPath, { force: true });
    if (message.type === "result") pending.resolve(typeof message.text === "string" ? message.text.trim() : "");
    else pending.reject(new Error(`Parakeet could not transcribe that utterance: ${String(message.error ?? "unknown error")}`));
  }

  private failWorker(error: Error): void {
    if (this.prepareTimer) clearTimeout(this.prepareTimer);
    this.prepareTimer = null;
    this.prepareReject?.(error);
    this.prepareResolve = null;
    this.prepareReject = null;
    this.preparePromise = null;
    const child = this.child;
    this.child = null;
    if (child && !child.killed) child.kill("SIGTERM");
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      void rm(pending.wavPath, { force: true });
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private stopWorker(error: Error): void {
    this.failWorker(error);
  }
}

export function encodeFloat32Wav(samplesBuffer: ArrayBuffer, sampleRate: number): Buffer {
  const samples = new Float32Array(samplesBuffer);
  const output = Buffer.allocUnsafe(44 + samples.length * 2);
  output.write("RIFF", 0, "ascii");
  output.writeUInt32LE(36 + samples.length * 2, 4);
  output.write("WAVE", 8, "ascii");
  output.write("fmt ", 12, "ascii");
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(sampleRate, 24);
  output.writeUInt32LE(sampleRate * 2, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write("data", 36, "ascii");
  output.writeUInt32LE(samples.length * 2, 40);
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index] ?? 0));
    output.writeInt16LE(value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff), 44 + index * 2);
  }
  return output;
}
