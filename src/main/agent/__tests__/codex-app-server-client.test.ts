import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import {
  CodexAppServerClient,
  CodexProcessExitedError,
  CodexRequestTimeoutError,
  PINNED_CODEX_VERSION,
  resolvePinnedCodexLaunch,
} from "../codex-app-server-client.js";
import type { JsonObject } from "../protocol.js";

class MockCodexProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  readonly messages: JsonObject[] = [];
  onMessage: (message: JsonObject) => void = () => undefined;

  constructor() {
    super();
    let buffer = "";
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) {
          const message = JSON.parse(line) as JsonObject;
          this.messages.push(message);
          this.onMessage(message);
        }
        newline = buffer.indexOf("\n");
      }
    });
    this.stdin.on("finish", () => queueMicrotask(() => this.emit("exit", 0, null)));
  }

  send(message: JsonObject): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit("exit", null, signal));
    return true;
  }

  asChild(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams;
  }
}

function createClient(
  process: MockCodexProcess,
  options: { requestTimeoutMs?: number; dynamicToolTimeoutMs?: number } = {},
): CodexAppServerClient {
  process.onMessage = (message) => {
    if (message.method === "initialize") {
      process.send({ id: message.id!, result: { userAgent: "codex-test" } });
    }
  };
  return new CodexAppServerClient({
    launch: { command: "/mock/codex", args: ["app-server", "--stdio"] },
    spawnProcess: () => process.asChild(),
    requestTimeoutMs: options.requestTimeoutMs ?? 100,
    dynamicToolTimeoutMs: options.dynamicToolTimeoutMs ?? 100,
    shutdownTimeoutMs: 25,
  });
}

describe("CodexAppServerClient", () => {
  it("resolves the workspace-pinned Codex launcher", () => {
    const launch = resolvePinnedCodexLaunch();
    expect(PINNED_CODEX_VERSION).toBe("0.145.0");
    expect(launch.command).toBe(process.execPath);
    expect(launch.args.at(-2)).toBe("app-server");
    expect(launch.args.at(-1)).toBe("--stdio");
    expect(launch.args[0]).toContain("@openai/codex/bin/codex.js");
  });

  it("initializes experimental API before sending initialized", async () => {
    const process = new MockCodexProcess();
    const client = createClient(process);

    await client.start();

    expect(process.messages[0]).toMatchObject({
      method: "initialize",
      params: {
        clientInfo: { name: "excalidraw_agent_canvas" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
    });
    expect(process.messages[1]).toEqual({ method: "initialized", params: {} });
    await client.stop();
  });

  it("correlates requests and dispatches notifications", async () => {
    const process = new MockCodexProcess();
    const client = createClient(process);
    await client.start();
    const events: string[] = [];
    client.subscribe((notification) => events.push(notification.method));
    process.onMessage = (message) => {
      if (message.method === "account/read") {
        process.send({
          id: message.id!,
          result: {
            account: { type: "chatgpt", email: null, planType: "plus" },
            requiresOpenaiAuth: true,
          },
        });
      }
    };

    const account = await client.accountRead();
    process.send({ method: "account/rateLimits/updated", params: { rateLimits: {} } });

    expect(account.account?.type).toBe("chatgpt");
    await vi.waitFor(() => expect(events).toContain("account/rateLimits/updated"));
    await client.stop();
  });

  it("handles dynamic tool server requests and returns typed content", async () => {
    const process = new MockCodexProcess();
    const client = createClient(process);
    await client.start();
    client.registerDynamicTool("canvas.stage_proposal", async (params) => ({
      staged: true,
      callId: params.callId,
    }));

    process.send({
      id: "server-1",
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "canvas",
        tool: "stage_proposal",
        arguments: { summary: "Add title" },
      },
    });

    await vi.waitFor(() => {
      const response = process.messages.find((message) => message.id === "server-1");
      expect(response).toMatchObject({
        result: {
          success: true,
          contentItems: [{ type: "inputText", text: '{"staged":true,"callId":"call-1"}' }],
        },
      });
    });
    await client.stop();
  });

  it("returns a failed dynamic tool response without exposing a stack", async () => {
    const process = new MockCodexProcess();
    const client = createClient(process);
    await client.start();
    client.registerDynamicTool("canvas.search_assets", () => {
      throw new Error("provider unavailable");
    });
    process.send({
      id: 99,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "canvas",
        tool: "search_assets",
        arguments: {},
      },
    });

    await vi.waitFor(() => {
      const response = process.messages.find((message) => message.id === 99);
      expect(response).toMatchObject({
        result: {
          success: false,
          contentItems: [{ type: "inputText", text: "provider unavailable" }],
        },
      });
      expect(JSON.stringify(response)).not.toContain("at ");
    });
    await client.stop();
  });

  it("times out unanswered requests and rejects pending work on process exit", async () => {
    const timeoutProcess = new MockCodexProcess();
    const timeoutClient = createClient(timeoutProcess, { requestTimeoutMs: 15 });
    await timeoutClient.start();
    await expect(timeoutClient.accountRead()).rejects.toBeInstanceOf(CodexRequestTimeoutError);
    await timeoutClient.stop();

    const exitProcess = new MockCodexProcess();
    const exitClient = createClient(exitProcess, { requestTimeoutMs: 1_000 });
    await exitClient.start();
    const pending = exitClient.listModels();
    exitProcess.stderr.write("controlled failure");
    exitProcess.emit("exit", 7, null);
    await expect(pending).rejects.toBeInstanceOf(CodexProcessExitedError);
  });

  it("resolves waitForTurn even when completion arrived first", async () => {
    const process = new MockCodexProcess();
    const client = createClient(process);
    await client.start();
    process.send({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed", items: [], error: null },
      },
    });

    await vi.waitFor(async () => {
      await expect(client.waitForTurn("thread-1", "turn-1", 50)).resolves.toMatchObject({
        status: "completed",
      });
    });
    await client.stop();
  });
});
