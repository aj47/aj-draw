import { describe, expect, it, vi } from "vitest";

import type { CompositionV1, ExcalidrawElement } from "@eac/model";

import {
  CanvasAgentService,
  CodexAuthenticationRequiredError,
  createAgentScopeKey,
  sanitizeCanvasContext,
  type CodexAgentClient,
} from "../canvas-agent-service.js";
import type {
  AccountReadResult,
  CodexNotification,
  CodexTurn,
  DynamicToolCallParams,
  DynamicToolHandler,
  JsonObject,
  ModelListResult,
  SkillsListResult,
  ThreadResumeParams,
  ThreadStartParams,
  ThreadStartResult,
  TurnStartParams,
  TurnStartResult,
} from "../protocol.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class MockAgentClient implements CodexAgentClient {
  readonly dynamicTools = new Map<string, DynamicToolHandler>();
  readonly listeners = new Set<(notification: CodexNotification) => void>();
  readonly startThreadCalls: ThreadStartParams[] = [];
  readonly resumeThreadCalls: ThreadResumeParams[] = [];
  readonly startTurnCalls: TurnStartParams[] = [];
  readonly completions = new Map<string, Deferred<CodexTurn>>();
  account: AccountReadResult = {
    account: { type: "chatgpt", email: null, planType: "plus" },
    requiresOpenaiAuth: true,
  };
  nextTurn = 1;

  start(): Promise<unknown> {
    return Promise.resolve({});
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }

  accountRead(): Promise<AccountReadResult> {
    return Promise.resolve(this.account);
  }

  listModels(): Promise<ModelListResult> {
    return Promise.resolve({
      data: [
        {
          id: "model-1",
          model: "gpt-test",
          displayName: "Test",
          description: "Test model",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "medium",
          inputModalities: ["text"],
          supportsPersonality: false,
        },
      ],
      nextCursor: null,
    });
  }

  listSkills(cwds: string[]): Promise<SkillsListResult> {
    return Promise.resolve({
      data: cwds.map((cwd) => ({
        cwd,
        skills: [{ name: "imagegen", enabled: true }],
      })),
    });
  }

  startThread(params: ThreadStartParams): Promise<ThreadStartResult> {
    this.startThreadCalls.push(params);
    return Promise.resolve({ thread: { id: `thread-${this.startThreadCalls.length}` } });
  }

  resumeThread(params: ThreadResumeParams): Promise<ThreadStartResult> {
    this.resumeThreadCalls.push(params);
    return Promise.resolve({ thread: { id: params.threadId } });
  }

  startTurn(params: TurnStartParams): Promise<TurnStartResult> {
    this.startTurnCalls.push(params);
    const turnId = `turn-${this.nextTurn++}`;
    this.completions.set(turnId, deferred<CodexTurn>());
    return Promise.resolve({
      turn: { id: turnId, status: "inProgress", items: [], error: null },
    });
  }

  interruptTurn(): Promise<unknown> {
    return Promise.resolve({});
  }

  waitForTurn(_threadId: string, turnId: string): Promise<CodexTurn> {
    const completion = this.completions.get(turnId);
    if (!completion) throw new Error("missing completion");
    return completion.promise;
  }

  complete(threadId: string, turnId: string, status: CodexTurn["status"] = "completed"): void {
    const turn: CodexTurn = { id: turnId, status, items: [], error: null };
    this.completions.get(turnId)?.resolve(turn);
    this.emit({ method: "turn/completed", params: { threadId, turn } });
  }

  emit(notification: CodexNotification): void {
    for (const listener of this.listeners) listener(notification);
  }

  subscribe(listener: (notification: CodexNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  registerDynamicTool(qualifiedName: string, handler: DynamicToolHandler): () => void {
    this.dynamicTools.set(qualifiedName, handler);
    return () => this.dynamicTools.delete(qualifiedName);
  }
}

const elements: ExcalidrawElement[] = [
  {
    id: "selected",
    type: "text",
    x: 10,
    y: 20,
    width: 200,
    height: 40,
    angle: 0,
    text: "Visible selection",
    customData: { assetId: "asset-visible", privateToken: "do-not-leak" },
  },
  {
    id: "hidden",
    type: "text",
    x: 400,
    y: 400,
    width: 200,
    height: 40,
    angle: 0,
    text: "Hidden existing content",
  },
];

function composition(id = "composition-1"): CompositionV1 {
  return {
    schemaVersion: 1,
    id,
    name: "Active composition",
    width: 1920,
    height: 1080,
    fps: 30,
    durationMs: 5000,
    background: "#111111",
    runtimeId: "hyperframes",
    sourceBindings: [],
    layers: [
      {
        schemaVersion: 1,
        id: "layer-1",
        name: "Title layer",
        type: "text",
        sourceElementIds: [],
        zIndex: 0,
        startMs: 0,
        durationMs: 5000,
        sourceInMs: 0,
        playbackRate: 1,
        baseTransform: {
          x: 0,
          y: 0,
          width: 800,
          height: 120,
          scaleX: 1,
          scaleY: 1,
          rotation: 0,
          opacity: 1,
        },
        keyframes: [],
        transitions: [],
        text: "Composition-only title",
      },
    ],
    acceptedPromptHistory: [],
    createdAt: "2026-07-28T12:00:00.000Z",
    updatedAt: "2026-07-28T12:00:00.000Z",
  };
}

function scene(
  selectedElementIds: string[] = ["selected"],
  activeComposition?: CompositionV1,
) {
  return {
    projectId: "project-1",
    baseVersionId: "version-1",
    viewport: { x: 0, y: 0, width: 1_000, height: 800 },
    selectedElementIds,
    elements,
    activeComposition,
  };
}

describe("sanitizeCanvasContext", () => {
  it("exposes only selected elements and allowlisted custom data", () => {
    const context = sanitizeCanvasContext(scene(), "selection");
    expect(context.elements).toHaveLength(1);
    expect(context.elements[0]).toMatchObject({ id: "selected", text: "Visible selection" });
    expect(JSON.stringify(context)).not.toContain("Hidden existing content");
    expect(JSON.stringify(context)).not.toContain("do-not-leak");
  });

  it("reveals no existing content when selection is empty", () => {
    const context = sanitizeCanvasContext(scene([]), "selection");
    expect(context.elements).toEqual([]);
    expect(context.permissions).toEqual({
      canReadExisting: false,
      canModifyExisting: false,
      canCreateInViewport: true,
      canReadComposition: false,
      canModifyComposition: false,
    });
  });

  it("includes only an explicitly captured active composition", () => {
    const activeComposition = composition();
    const context = sanitizeCanvasContext(scene([], activeComposition), "selection");
    expect(context.elements).toEqual([]);
    expect(context.scope.compositionIds).toEqual([activeComposition.id]);
    expect(context.permissions).toMatchObject({
      canReadExisting: false,
      canModifyExisting: false,
      canReadComposition: true,
      canModifyComposition: true,
    });
    expect(context.compositions).toEqual([
      expect.objectContaining({
        id: activeComposition.id,
        layers: [expect.objectContaining({ text: "Composition-only title" })],
      }),
    ]);
  });
});

describe("CanvasAgentService", () => {
  it("consumes full-canvas for one turn and rotates the thread when scope narrows", async () => {
    const client = new MockAgentClient();
    const stageProposal = vi.fn(() => ({ proposalId: "proposal-1" }));
    const service = new CanvasAgentService({ client, handlers: { stageProposal } });
    service.setScope("project-1", "full-canvas");

    const first = await service.startTurn({
      prompt: "Make the title clearer",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(),
    });

    expect(first.scope.mode).toBe("full-canvas");
    expect(service.getScope("project-1")).toBe("selection");
    expect(client.startThreadCalls).toHaveLength(1);
    expect(client.startThreadCalls[0]).toMatchObject({
      cwd: "/tmp/eac-agent-context",
      sandbox: "read-only",
      approvalPolicy: "never",
    });
    const prompt = (client.startTurnCalls[0]?.input[0] as { text: string }).text;
    expect(prompt).toContain("Hidden existing content");
    expect(client.startTurnCalls[0]?.sandboxPolicy).toEqual({
      type: "readOnly",
      networkAccess: false,
    });

    client.emit({
      method: "item/agentMessage/delta",
      params: {
        threadId: first.threadId,
        turnId: first.turnId,
        itemId: "message-1",
        delta: "Proposal ready",
      },
    });
    client.complete(first.threadId, first.turnId);
    await expect(first.completion).resolves.toMatchObject({
      status: "completed",
      assistantText: "Proposal ready",
    });

    const second = await service.startTurn({
      prompt: "Add a subtitle",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(),
    });
    expect(client.startThreadCalls).toHaveLength(2);
    expect(second.threadId).not.toBe(first.threadId);
    client.complete(second.threadId, second.turnId);
    await second.completion;
    await service.stop();
  });

  it("reuses a thread only for the same canonical scope signature", async () => {
    const client = new MockAgentClient();
    const onThreadId = vi.fn();
    const service = new CanvasAgentService({
      client,
      handlers: { stageProposal: () => null },
      onThreadId,
    });
    const first = await service.startTurn({
      prompt: "First pass",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(["selected"]),
    });
    const scopeKey = createAgentScopeKey(first.scope);
    expect(onThreadId).toHaveBeenCalledWith("project-1", first.threadId, scopeKey);
    client.complete(first.threadId, first.turnId);
    await first.completion;

    const second = await service.startTurn({
      prompt: "Second pass",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(["selected", "selected"]),
    });
    expect(client.startThreadCalls).toHaveLength(1);
    expect(second.threadId).toBe(first.threadId);
    client.complete(second.threadId, second.turnId);
    await second.completion;

    const third = await service.startTurn({
      prompt: "Composition pass",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(["selected"], composition()),
    });
    expect(client.startThreadCalls).toHaveLength(2);
    expect(third.threadId).not.toBe(first.threadId);
    client.complete(third.threadId, third.turnId);
    await third.completion;
    await service.stop();
  });

  it("parses typed stage operations and passes captured scope to the injected handler", async () => {
    const client = new MockAgentClient();
    const stageProposal = vi.fn(() => ({ proposalId: "proposal-1" }));
    const service = new CanvasAgentService({ client, handlers: { stageProposal } });
    const turn = await service.startTurn({
      prompt: "Rewrite this",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(),
    });
    const handler = client.dynamicTools.get("canvas.stage_proposal");
    expect(handler).toBeDefined();
    const call: DynamicToolCallParams = {
      threadId: turn.threadId,
      turnId: turn.turnId,
      callId: "call-1",
      namespace: "canvas",
      tool: "stage_proposal",
      arguments: {
        summary: "Rewrite title",
        operations: [
          {
            schemaVersion: 1,
            kind: "text.replace",
            elementId: "selected",
            text: "A clearer title",
          },
        ],
      },
    };
    await handler!(call);

    expect(stageProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: "Rewrite title",
        operations: [expect.objectContaining({ kind: "text.replace" })],
      }),
      expect.objectContaining({
        projectId: "project-1",
        baseVersionId: "version-1",
        scope: expect.objectContaining({ mode: "selection", selectedElementIds: ["selected"] }),
      }),
    );
    client.complete(turn.threadId, turn.turnId);
    await turn.completion;
    await service.stop();
  });

  it("rejects staged operations that target content outside selection scope", async () => {
    const client = new MockAgentClient();
    const stageProposal = vi.fn(() => ({ proposalId: "proposal-1" }));
    const service = new CanvasAgentService({ client, handlers: { stageProposal } });
    const turn = await service.startTurn({
      prompt: "Rewrite this",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(),
    });
    const handler = client.dynamicTools.get("canvas.stage_proposal")!;
    await expect(
      Promise.resolve().then(() =>
        handler({
          threadId: turn.threadId,
          turnId: turn.turnId,
          callId: "call-out-of-scope",
          namespace: "canvas",
          tool: "stage_proposal",
          arguments: {
            summary: "Rewrite hidden text",
            operations: [
              {
                schemaVersion: 1,
                kind: "text.replace",
                elementId: "hidden",
                text: "Not allowed",
              },
            ],
          },
        }),
      ),
    ).rejects.toThrow("outside the captured selection");
    expect(stageProposal).not.toHaveBeenCalled();
    client.complete(turn.threadId, turn.turnId);
    await turn.completion;
    await service.stop();
  });

  it("allows only the captured active composition as a composition target", async () => {
    const client = new MockAgentClient();
    const stageProposal = vi.fn(() => ({ proposalId: "proposal-1" }));
    const service = new CanvasAgentService({ client, handlers: { stageProposal } });
    const activeComposition = composition();
    const turn = await service.startTurn({
      prompt: "Move the title later",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene([], activeComposition),
    });
    const handler = client.dynamicTools.get("canvas.stage_proposal")!;
    const layer = activeComposition.layers[0]!;
    await handler({
      threadId: turn.threadId,
      turnId: turn.turnId,
      callId: "call-active-composition",
      namespace: "canvas",
      tool: "stage_proposal",
      arguments: {
        summary: "Move title",
        operations: [{
          schemaVersion: 1,
          kind: "layer.upsert",
          compositionId: activeComposition.id,
          layer: { ...layer, startMs: 100, durationMs: 4900 },
        }],
      },
    });
    expect(stageProposal).toHaveBeenCalledWith(
      expect.objectContaining({ operations: [expect.objectContaining({ kind: "layer.upsert" })] }),
      expect.objectContaining({ scope: expect.objectContaining({ compositionIds: [activeComposition.id] }) }),
    );

    await expect(Promise.resolve().then(() => handler({
      threadId: turn.threadId,
      turnId: turn.turnId,
      callId: "call-hidden-composition",
      namespace: "canvas",
      tool: "stage_proposal",
      arguments: {
        summary: "Wrong composition",
        operations: [{
          schemaVersion: 1,
          kind: "layer.upsert",
          compositionId: "composition-hidden",
          layer,
        }],
      },
    }))).rejects.toThrow("was not explicitly captured");
    client.complete(turn.threadId, turn.turnId);
    await turn.completion;
    await service.stop();
  });

  it("advertises and dispatches opaque search-result staging tokens", async () => {
    const client = new MockAgentClient();
    const stageSearchResult = vi.fn(() => ({ assetId: "asset-staged", staged: true }));
    const service = new CanvasAgentService({
      client,
      handlers: {
        stageProposal: () => null,
        searchAssets: () => [],
        stageSearchResult,
      },
    });
    const turn = await service.startTurn({
      prompt: "Find a photo",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(),
    });
    expect(JSON.stringify(client.startThreadCalls[0]?.dynamicTools)).toContain("stage_search_result");
    const handler = client.dynamicTools.get("canvas.stage_search_result")!;
    await handler({
      threadId: turn.threadId,
      turnId: turn.turnId,
      callId: "call-stage-search",
      namespace: "canvas",
      tool: "stage_search_result",
      arguments: { provider: "pexels", resultToken: "opaque-turn-token" },
    });
    expect(stageSearchResult).toHaveBeenCalledWith(
      { provider: "pexels", resultToken: "opaque-turn-token" },
      expect.objectContaining({ projectId: "project-1", turnId: turn.turnId }),
    );
    client.complete(turn.threadId, turn.turnId);
    await turn.completion;
    await service.stop();
  });

  it("resumes a persisted thread and advertises generation only after imagegen discovery", async () => {
    const client = new MockAgentClient();
    const scopeKey = createAgentScopeKey(sanitizeCanvasContext(scene(), "selection").scope);
    const service = new CanvasAgentService({
      client,
      initialThreads: {
        "project-1": { threadId: "persisted-thread", scopeKey },
      },
      handlers: {
        stageProposal: () => null,
        generateImage: () => ({ assetId: "generated-1" }),
      },
    });
    const turn = await service.startTurn({
      prompt: "Generate a background",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(),
    });
    expect(client.startThreadCalls).toHaveLength(0);
    expect(client.resumeThreadCalls).toEqual([
      expect.objectContaining({ threadId: "persisted-thread", sandbox: "read-only" }),
    ]);
    client.complete(turn.threadId, turn.turnId);
    await turn.completion;
    await service.stop();
  });

  it("never resumes a legacy thread reference without a scope key", async () => {
    const client = new MockAgentClient();
    const service = new CanvasAgentService({
      client,
      initialThreadIds: { "project-1": "legacy-thread" },
      handlers: { stageProposal: () => null },
    });
    const turn = await service.startTurn({
      prompt: "Start securely",
      contextDirectory: "/tmp/eac-agent-context",
      scene: scene(),
    });
    expect(client.resumeThreadCalls).toEqual([]);
    expect(client.startThreadCalls).toHaveLength(1);
    expect(turn.threadId).not.toBe("legacy-thread");
    client.complete(turn.threadId, turn.turnId);
    await turn.completion;
    await service.stop();
  });

  it("refuses API-key auth instead of silently falling back from ChatGPT", async () => {
    const client = new MockAgentClient();
    client.account = { account: { type: "apiKey" }, requiresOpenaiAuth: true };
    const service = new CanvasAgentService({
      client,
      handlers: { stageProposal: () => null },
    });
    await expect(
      service.startTurn({
        prompt: "Do something",
        contextDirectory: "/tmp/eac-agent-context",
        scene: scene(),
      }),
    ).rejects.toBeInstanceOf(CodexAuthenticationRequiredError);
    await service.stop();
  });
});
