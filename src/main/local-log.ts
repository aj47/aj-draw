import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 8_000;

function safePart(value: unknown): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}${value.stack ? `\n${value.stack}` : ""}`.slice(0, MAX_LINE_CHARS);
  }
  if (typeof value === "string") return value.slice(0, MAX_LINE_CHARS);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  // Avoid serializing request bodies, tokens, provider credentials, or canvas prompts.
  return Object.prototype.toString.call(value);
}

export class LocalLog {
  readonly directory: string;
  readonly path: string;
  private queue: Promise<void> = Promise.resolve();
  private installed = false;

  constructor(directory: string) {
    this.directory = directory;
    this.path = join(directory, "main.log");
  }

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.rotateIfNeeded();
  }

  write(level: "info" | "warn" | "error", ...parts: unknown[]): Promise<void> {
    const line = `${JSON.stringify({
      at: new Date().toISOString(),
      level,
      message: parts.map(safePart).join(" ").slice(0, MAX_LINE_CHARS),
    })}\n`;
    this.queue = this.queue.catch(() => undefined).then(async () => {
      await this.rotateIfNeeded();
      await appendFile(this.path, line, { encoding: "utf8", mode: 0o600 });
    });
    return this.queue;
  }

  installConsoleMirror(): void {
    if (this.installed) return;
    this.installed = true;
    const originalWarn = console.warn.bind(console);
    const originalError = console.error.bind(console);
    console.warn = (...parts: unknown[]) => {
      originalWarn(...parts);
      void this.write("warn", ...parts);
    };
    console.error = (...parts: unknown[]) => {
      originalError(...parts);
      void this.write("error", ...parts);
    };
  }

  private async rotateIfNeeded(): Promise<void> {
    const size = await stat(this.path).then((value) => value.size).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return 0;
      throw error;
    });
    if (size < MAX_LOG_BYTES) return;
    await rm(`${this.path}.3`, { force: true });
    await rename(`${this.path}.2`, `${this.path}.3`).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rename(`${this.path}.1`, `${this.path}.2`).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rename(this.path, `${this.path}.1`).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
