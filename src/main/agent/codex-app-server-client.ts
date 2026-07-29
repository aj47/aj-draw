import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import {
  type AccountReadResult,
  type ChatGptLoginRequest,
  type ChatGptLoginResult,
  type CodexClientInfo,
  type CodexNotification,
  type CodexTurn,
  type DynamicToolCallParams,
  type DynamicToolCallResult,
  type DynamicToolHandler,
  type InitializeResult,
  type JsonObject,
  type JsonValue,
  type ModelListResult,
  type RequestId,
  type SkillsListResult,
  type ThreadResumeParams,
  type ThreadStartParams,
  type ThreadStartResult,
  type TurnCompletedParams,
  type TurnStartParams,
  type TurnStartResult,
  isDynamicToolCallResult,
  isJsonObject,
} from "./protocol.js";

export const PINNED_CODEX_VERSION = "0.145.0";
const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_TAIL_BYTES = 16 * 1024;

type SpawnCodexProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcessWithoutNullStreams;

export interface CodexLaunchCommand {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface CodexAppServerClientOptions {
  launch?: CodexLaunchCommand;
  spawnProcess?: SpawnCodexProcess;
  clientInfo?: Partial<CodexClientInfo>;
  requestTimeoutMs?: number;
  dynamicToolTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

interface PendingRequest {
  method: string;
  resolve: (value: JsonValue) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

interface TurnWaiter {
  resolve: (turn: CodexTurn) => void;
  reject: (error: Error) => void;
  timeout?: NodeJS.Timeout;
}

type ClientState = "idle" | "starting" | "running" | "stopping" | "stopped";
type EventListener = (notification: CodexNotification) => void;

export class CodexAppServerError extends Error {
  readonly code?: number;
  readonly data?: JsonValue;

  constructor(message: string, options: { code?: number; data?: JsonValue; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "CodexAppServerError";
    this.code = options.code;
    this.data = options.data;
  }
}

export class CodexRequestTimeoutError extends CodexAppServerError {
  readonly method: string;

  constructor(method: string, timeoutMs: number) {
    super(`Codex app-server request '${method}' timed out after ${timeoutMs}ms`);
    this.name = "CodexRequestTimeoutError";
    this.method = method;
  }
}

export class CodexProcessExitedError extends CodexAppServerError {
  constructor(code: number | null, signal: NodeJS.Signals | null, stderrTail: string) {
    const detail = code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`;
    const suffix = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
    super(`Codex app-server exited with ${detail}${suffix}`);
    this.name = "CodexProcessExitedError";
  }
}

function unpackAsarPath(path: string): string {
  return path.replace(/\.asar([/\\])/u, ".asar.unpacked$1");
}

/**
 * Resolves the exact workspace-pinned Codex package. Electron's embedded Node
 * runs its launcher so a separately installed system Node or global Codex is
 * never used.
 */
export function resolvePinnedCodexLaunch(): CodexLaunchCommand {
  const require = createRequire(import.meta.url);
  const packageJsonPath = require.resolve("@openai/codex/package.json");
  const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version?: unknown };
  if (manifest.version !== PINNED_CODEX_VERSION) {
    throw new CodexAppServerError(
      `Expected @openai/codex ${PINNED_CODEX_VERSION}, found ${String(manifest.version)}`,
    );
  }

  const launcherPath = unpackAsarPath(require.resolve("@openai/codex/bin/codex.js"));
  return {
    command: process.execPath,
    args: [launcherPath, "app-server", "--stdio"],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
}

function asJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) return value.map(asJsonValue);
  if (typeof value === "object") {
    const output: JsonObject = {};
    for (const [key, child] of Object.entries(value)) {
      if (child !== undefined) output[key] = asJsonValue(child);
    }
    return output;
  }
  throw new CodexAppServerError("Value is not JSON serializable");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.slice(0, 2_000);
  return "Dynamic tool failed";
}

function parseRpcError(value: unknown): CodexAppServerError {
  if (!isJsonObject(value)) return new CodexAppServerError("Codex app-server returned an error");
  return new CodexAppServerError(
    typeof value.message === "string" ? value.message : "Codex app-server returned an error",
    {
      code: typeof value.code === "number" ? value.code : undefined,
      data: value.data,
    },
  );
}

function turnKey(threadId: string, turnId: string): string {
  return `${threadId}\u0000${turnId}`;
}

export class CodexAppServerClient {
  private readonly options: Required<
    Pick<
      CodexAppServerClientOptions,
      "requestTimeoutMs" | "dynamicToolTimeoutMs" | "shutdownTimeoutMs"
    >
  > &
    CodexAppServerClientOptions;

  private state: ClientState = "idle";
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextRequestId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private pending = new Map<RequestId, PendingRequest>();
  private listeners = new Set<EventListener>();
  private dynamicTools = new Map<string, DynamicToolHandler>();
  private turnWaiters = new Map<string, Set<TurnWaiter>>();
  private completedTurns = new Map<string, CodexTurn>();
  private startPromise: Promise<InitializeResult> | undefined;
  private initializeResult: InitializeResult | undefined;

  constructor(options: CodexAppServerClientOptions = {}) {
    this.options = {
      ...options,
      requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
      dynamicToolTimeoutMs: options.dynamicToolTimeoutMs ?? 60_000,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? 2_000,
    };
  }

  get isRunning(): boolean {
    return this.state === "running";
  }

  get diagnosticStderrTail(): string {
    return this.stderrTail;
  }

  async start(): Promise<InitializeResult> {
    if (this.state === "running" && this.initializeResult) return this.initializeResult;
    if (this.startPromise) return this.startPromise;
    if (this.state === "stopping") {
      throw new CodexAppServerError("Codex app-server is stopping");
    }

    this.startPromise = this.startInternal();
    try {
      return await this.startPromise;
    } finally {
      this.startPromise = undefined;
    }
  }

  private async startInternal(): Promise<InitializeResult> {
    this.state = "starting";
    this.stdoutBuffer = "";
    this.stderrTail = "";
    const launch = this.options.launch ?? resolvePinnedCodexLaunch();
    const spawnProcess = this.options.spawnProcess ??
      ((command, args, options) =>
        spawn(command, args, options) as ChildProcessWithoutNullStreams);
    const env = {
      ...process.env,
      ...this.options.env,
      ...launch.env,
    };

    try {
      this.child = spawnProcess(launch.command, launch.args, {
        cwd: this.options.cwd,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.attachProcess(this.child);

      const clientInfo: CodexClientInfo = {
        name: this.options.clientInfo?.name ?? "excalidraw_agent_canvas",
        title: this.options.clientInfo?.title ?? "Excalidraw Agent Canvas",
        version: this.options.clientInfo?.version ?? "0.1.0",
      };
      const result = await this.request<InitializeResult>("initialize", asJsonValue({
        clientInfo,
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
        },
      }));
      this.sendNotification("initialized", {});
      this.initializeResult = result;
      this.state = "running";
      return result;
    } catch (error) {
      this.failConnection(
        error instanceof Error ? error : new CodexAppServerError("Failed to start Codex app-server"),
      );
      throw error;
    }
  }

  private attachProcess(child: ChildProcessWithoutNullStreams): void {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child === child) this.handleStdout(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      if (this.child === child) {
        this.stderrTail = `${this.stderrTail}${chunk}`.slice(-MAX_STDERR_TAIL_BYTES);
      }
    });
    child.once("error", (error) => this.failConnection(error, child));
    child.once("exit", (code, signal) => this.handleExit(child, code, signal));
    child.stdin.on("error", (error) => this.failConnection(error, child));
    child.stdout.on("error", (error) => this.failConnection(error, child));
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (Buffer.byteLength(this.stdoutBuffer) > MAX_STDOUT_BUFFER_BYTES) {
      this.failConnection(new CodexAppServerError("Codex app-server emitted an oversized message"));
      return;
    }

    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/u, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.trim()) this.handleLine(line);
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.failConnection(new CodexAppServerError("Codex app-server emitted invalid JSON", { cause: error }));
      return;
    }
    if (!isJsonObject(message)) return;

    if (Object.hasOwn(message, "id") && typeof message.method !== "string") {
      this.handleResponse(message);
      return;
    }
    if (typeof message.method !== "string") return;
    if (Object.hasOwn(message, "id")) {
      void this.handleServerRequest(message);
      return;
    }
    this.handleNotification({
      method: message.method,
      params: message.params === undefined ? null : asJsonValue(message.params),
    });
  }

  private handleResponse(message: JsonObject): void {
    const id = message.id;
    if (typeof id !== "string" && typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timeout);
    if (message.error !== undefined) {
      pending.reject(parseRpcError(message.error));
      return;
    }
    pending.resolve(message.result === undefined ? null : asJsonValue(message.result));
  }

  private async handleServerRequest(message: JsonObject): Promise<void> {
    const id = message.id;
    const method = message.method;
    if ((typeof id !== "string" && typeof id !== "number") || typeof method !== "string") return;

    if (method !== "item/tool/call" || !isJsonObject(message.params)) {
      this.writeMessage({
        id,
        error: { code: -32_601, message: `Unsupported server request: ${method}` },
      });
      return;
    }

    const params = this.parseDynamicToolParams(message.params);
    if (!params) {
      this.writeMessage({
        id,
        result: {
          contentItems: [{ type: "inputText", text: "Invalid dynamic tool arguments" }],
          success: false,
        },
      });
      return;
    }

    const qualifiedName = params.namespace ? `${params.namespace}.${params.tool}` : params.tool;
    const handler = this.dynamicTools.get(qualifiedName);
    if (!handler) {
      this.writeMessage({
        id,
        result: {
          contentItems: [{ type: "inputText", text: `Dynamic tool '${qualifiedName}' is unavailable` }],
          success: false,
        },
      });
      return;
    }

    try {
      const result = await this.withTimeout(
        Promise.resolve(handler(params)),
        this.options.dynamicToolTimeoutMs,
        `Dynamic tool '${qualifiedName}' timed out`,
      );
      const response: DynamicToolCallResult = isDynamicToolCallResult(result)
        ? result
        : {
            contentItems: [{ type: "inputText", text: JSON.stringify(asJsonValue(result)) }],
            success: true,
          };
      this.writeMessage({ id, result: asJsonValue(response) });
    } catch (error) {
      this.writeMessage({
        id,
        result: {
          contentItems: [{ type: "inputText", text: errorMessage(error) }],
          success: false,
        },
      });
    }
  }

  private parseDynamicToolParams(value: JsonObject): DynamicToolCallParams | null {
    if (
      typeof value.threadId !== "string" ||
      typeof value.turnId !== "string" ||
      typeof value.callId !== "string" ||
      (value.namespace !== null && typeof value.namespace !== "string") ||
      typeof value.tool !== "string" ||
      value.arguments === undefined
    ) {
      return null;
    }
    return {
      threadId: value.threadId,
      turnId: value.turnId,
      callId: value.callId,
      namespace: value.namespace,
      tool: value.tool,
      arguments: value.arguments,
    };
  }

  private handleNotification(notification: CodexNotification): void {
    if (notification.method === "turn/completed" && isJsonObject(notification.params)) {
      const params = notification.params;
      if (typeof params.threadId === "string" && isJsonObject(params.turn) && typeof params.turn.id === "string") {
        const turn = params.turn as CodexTurn;
        const key = turnKey(params.threadId, turn.id);
        this.completedTurns.set(key, turn);
        while (this.completedTurns.size > 100) {
          const oldest = this.completedTurns.keys().next().value as string | undefined;
          if (oldest) this.completedTurns.delete(oldest);
        }
        const waiters = this.turnWaiters.get(key);
        if (waiters) {
          this.turnWaiters.delete(key);
          for (const waiter of waiters) {
            if (waiter.timeout) clearTimeout(waiter.timeout);
            waiter.resolve(turn);
          }
        }
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(notification);
      } catch {
        // A renderer/event consumer cannot break the transport reader.
      }
    }
  }

  private handleExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.child !== child) return;
    const wasStopping = this.state === "stopping" || this.state === "stopped";
    this.child = undefined;
    this.state = "stopped";
    if (!wasStopping) {
      this.rejectOutstanding(new CodexProcessExitedError(code, signal, this.stderrTail));
    } else {
      this.rejectOutstanding(new CodexAppServerError("Codex app-server stopped"));
    }
  }

  private failConnection(error: Error, source?: ChildProcessWithoutNullStreams): void {
    if (source && this.child !== source) return;
    const child = this.child;
    this.child = undefined;
    this.state = "stopped";
    this.rejectOutstanding(error);
    if (child) {
      child.kill("SIGTERM");
      const forceKill = setTimeout(() => child.kill("SIGKILL"), this.options.shutdownTimeoutMs);
      forceKill.unref?.();
      child.once("exit", () => clearTimeout(forceKill));
    }
  }

  private rejectOutstanding(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    this.pending.clear();
    for (const waiters of this.turnWaiters.values()) {
      for (const waiter of waiters) {
        if (waiter.timeout) clearTimeout(waiter.timeout);
        waiter.reject(error);
      }
    }
    this.turnWaiters.clear();
  }

  private writeMessage(message: JsonObject): void {
    const child = this.child;
    if (!child || child.stdin.destroyed || !child.stdin.writable) {
      throw new CodexAppServerError("Codex app-server transport is not writable");
    }
    let payload: string;
    try {
      payload = `${JSON.stringify(message)}\n`;
    } catch (error) {
      throw new CodexAppServerError("Could not serialize Codex app-server message", { cause: error });
    }
    child.stdin.write(payload, (error) => {
      if (error) this.failConnection(error);
    });
  }

  private sendNotification(method: string, params: JsonValue): void {
    this.writeMessage({ method, params });
  }

  async request<TResult>(
    method: string,
    params: JsonValue = null,
    timeoutMs = this.options.requestTimeoutMs,
  ): Promise<TResult> {
    if (!this.child) throw new CodexAppServerError("Codex app-server is not started");
    const id = this.nextRequestId++;
    const result = new Promise<JsonValue>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new CodexRequestTimeoutError(method, timeoutMs));
      }, timeoutMs);
      timeout.unref?.();
      this.pending.set(id, { method, resolve, reject, timeout });
      try {
        this.writeMessage({ id, method, params });
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(error);
      }
    });
    return (await result) as TResult;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  registerDynamicTool(qualifiedName: string, handler: DynamicToolHandler): () => void {
    if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/u.test(qualifiedName)) {
      throw new CodexAppServerError(`Invalid dynamic tool name '${qualifiedName}'`);
    }
    if (this.dynamicTools.has(qualifiedName)) {
      throw new CodexAppServerError(`Dynamic tool '${qualifiedName}' is already registered`);
    }
    this.dynamicTools.set(qualifiedName, handler);
    return () => {
      if (this.dynamicTools.get(qualifiedName) === handler) this.dynamicTools.delete(qualifiedName);
    };
  }

  accountRead(refreshToken = false): Promise<AccountReadResult> {
    return this.request("account/read", { refreshToken });
  }

  startChatGptLogin(params: ChatGptLoginRequest = {
    type: "chatgpt",
    useHostedLoginSuccessPage: true,
    appBrand: "chatgpt",
  }): Promise<ChatGptLoginResult> {
    return this.request("account/login/start", asJsonValue(params));
  }

  listModels(params: { cursor?: string; limit?: number; includeHidden?: boolean } = {}): Promise<ModelListResult> {
    return this.request("model/list", asJsonValue(params));
  }

  listSkills(cwds: string[], forceReload = false): Promise<SkillsListResult> {
    return this.request("skills/list", { cwds, forceReload });
  }

  startThread(params: ThreadStartParams): Promise<ThreadStartResult> {
    return this.request("thread/start", asJsonValue(params));
  }

  resumeThread(params: ThreadResumeParams): Promise<ThreadStartResult> {
    return this.request("thread/resume", asJsonValue(params));
  }

  startTurn(params: TurnStartParams): Promise<TurnStartResult> {
    return this.request("turn/start", asJsonValue(params));
  }

  interruptTurn(threadId: string, turnId: string): Promise<Record<string, never>> {
    return this.request("turn/interrupt", { threadId, turnId });
  }

  waitForTurn(threadId: string, turnId: string, timeoutMs?: number): Promise<CodexTurn> {
    const key = turnKey(threadId, turnId);
    const completed = this.completedTurns.get(key);
    if (completed) return Promise.resolve(completed);
    return new Promise((resolve, reject) => {
      const waiter: TurnWaiter = { resolve, reject };
      if (timeoutMs !== undefined) {
        waiter.timeout = setTimeout(() => {
          const current = this.turnWaiters.get(key);
          current?.delete(waiter);
          if (current?.size === 0) this.turnWaiters.delete(key);
          reject(new CodexRequestTimeoutError("turn/completed", timeoutMs));
        }, timeoutMs);
        waiter.timeout.unref?.();
      }
      const waiters = this.turnWaiters.get(key) ?? new Set<TurnWaiter>();
      waiters.add(waiter);
      this.turnWaiters.set(key, waiters);
    });
  }

  async stop(): Promise<void> {
    if (!this.child) {
      this.state = "stopped";
      this.rejectOutstanding(new CodexAppServerError("Codex app-server stopped"));
      return;
    }
    if (this.state === "stopping") return;
    this.state = "stopping";
    const child = this.child;

    await new Promise<void>((resolve) => {
      let settled = false;
      let termTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (termTimer) clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        resolve();
      };
      child.once("exit", finish);
      child.stdin.end();
      termTimer = setTimeout(() => {
        child.kill("SIGTERM");
      }, Math.min(250, Math.max(1, this.options.shutdownTimeoutMs / 2)));
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        finish();
      }, this.options.shutdownTimeoutMs);
      termTimer.unref?.();
      killTimer.unref?.();
    });

    if (this.child === child) this.child = undefined;
    this.state = "stopped";
    this.rejectOutstanding(new CodexAppServerError("Codex app-server stopped"));
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new CodexAppServerError(message)), timeoutMs);
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
