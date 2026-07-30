import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

import {
  AgentScopeSchema,
  CanvasOperationSchema,
  CompositionV1Schema,
  type AgentScope,
  type AssetRecord,
  type CanvasOperation,
  type CompositionV1,
  type ExcalidrawElement,
  type LayerV1,
  type Viewport,
} from "@eac/model";

import { CodexAppServerError, CodexAppServerClient } from "./codex-app-server-client.js";
import {
  type AccountReadResult,
  type AgentMessageDeltaParams,
  type CodexModel,
  type CodexNotification,
  type CodexTurn,
  type DynamicToolCallParams,
  type DynamicToolHandler,
  type DynamicToolSpec,
  type JsonObject,
  type JsonValue,
  type ModelListResult,
  type SkillsListResult,
  type ThreadResumeParams,
  type ThreadStartParams,
  type ThreadStartResult,
  type TurnStartParams,
  type TurnStartResult,
  isJsonObject,
} from "./protocol.js";

const MAX_CONTEXT_ELEMENTS = 2_000;
const MAX_TEXT_LENGTH = 20_000;
const MAX_PROMPT_LENGTH = 50_000;
const SCOPE_KEY_PATTERN = /^scope_[a-f0-9]{64}$/u;

export interface CodexAgentClient {
  start(): Promise<unknown>;
  stop(): Promise<void>;
  accountRead(refreshToken?: boolean): Promise<AccountReadResult>;
  listModels(params?: {
    cursor?: string;
    limit?: number;
    includeHidden?: boolean;
  }): Promise<ModelListResult>;
  listSkills(cwds: string[], forceReload?: boolean): Promise<SkillsListResult>;
  startThread(params: ThreadStartParams): Promise<ThreadStartResult>;
  resumeThread(params: ThreadResumeParams): Promise<ThreadStartResult>;
  startTurn(params: TurnStartParams): Promise<TurnStartResult>;
  interruptTurn(threadId: string, turnId: string): Promise<unknown>;
  waitForTurn(threadId: string, turnId: string, timeoutMs?: number): Promise<CodexTurn>;
  subscribe(listener: (notification: CodexNotification) => void): () => void;
  registerDynamicTool(qualifiedName: string, handler: DynamicToolHandler): () => void;
}

export interface AgentCapabilityState {
  imageGeneration: boolean;
}

export interface CanvasSceneContext {
  projectId: string;
  baseVersionId: string;
  viewport: Viewport;
  selectedElementIds: readonly string[];
  elements: readonly ExcalidrawElement[];
  assets?: Readonly<Record<string, AssetRecord>> | readonly AssetRecord[];
  activeComposition?: CompositionV1;
}

export interface SanitizedCanvasContext {
  projectId: string;
  baseVersionId: string;
  scope: AgentScope;
  permissions: {
    canReadExisting: boolean;
    canModifyExisting: boolean;
    canCreateInViewport: boolean;
    canReadComposition: boolean;
    canModifyComposition: boolean;
  };
  elements: JsonObject[];
  assets: JsonObject[];
  compositions: JsonObject[];
  truncated: boolean;
}

export interface StageProposalToolInput {
  summary: string;
  operations: CanvasOperation[];
  stagedAssetIds: string[];
}

export interface SearchAssetsToolInput {
  provider: "brandfetch" | "pexels" | "brightdata";
  query: string;
  page: number;
  perPage: number;
}

export interface StageSearchResultToolInput {
  provider: "brandfetch" | "pexels" | "brightdata";
  /** Opaque host-issued identifier returned by search_assets. */
  resultToken: string;
}

export interface GenerateImageToolInput {
  prompt: string;
  referenceAssetIds: string[];
  variationOfAssetId?: string;
}

export interface CanvasAgentToolContext {
  projectId: string;
  threadId: string;
  turnId: string;
  callId: string;
  baseVersionId: string;
  scope: AgentScope;
  sanitizedContext: SanitizedCanvasContext;
}

export interface CanvasAgentHandlers {
  stageProposal(
    input: StageProposalToolInput,
    context: CanvasAgentToolContext,
  ): Promise<JsonValue> | JsonValue;
  searchAssets?(
    input: SearchAssetsToolInput,
    context: CanvasAgentToolContext,
  ): Promise<JsonValue> | JsonValue;
  stageSearchResult?(
    input: StageSearchResultToolInput,
    context: CanvasAgentToolContext,
  ): Promise<JsonValue> | JsonValue;
  generateImage?(
    input: GenerateImageToolInput,
    context: CanvasAgentToolContext,
  ): Promise<JsonValue> | JsonValue;
}

export interface CanvasAgentServiceOptions {
  client?: CodexAgentClient;
  handlers: CanvasAgentHandlers;
  initialThreads?: Readonly<Record<string, { threadId: string; scopeKey: string }>>;
  /** Legacy unscoped references are intentionally ignored and never resumed. */
  initialThreadIds?: Readonly<Record<string, string>>;
  onThreadId?: (projectId: string, threadId: string, scopeKey: string) => Promise<void> | void;
  serviceName?: string;
  turnTimeoutMs?: number;
}

export interface StartCanvasAgentTurnInput {
  prompt: string;
  contextDirectory: string;
  scene: CanvasSceneContext;
  scope?: AgentScope["mode"];
  model?: string;
  effort?: string;
}

export interface CanvasAgentTurnResult {
  projectId: string;
  threadId: string;
  turnId: string;
  scope: AgentScope;
  status: CodexTurn["status"];
  assistantText: string;
  turn: CodexTurn;
}

export interface CanvasAgentTurnHandle {
  projectId: string;
  threadId: string;
  turnId: string;
  scope: AgentScope;
  nextScope: "selection";
  completion: Promise<CanvasAgentTurnResult>;
  cancel(): Promise<void>;
}

interface ActiveTurn {
  projectId: string;
  threadId: string;
  turnId?: string;
  baseVersionId: string;
  scope: AgentScope;
  scopeKey: string;
  sanitizedContext: SanitizedCanvasContext;
  capabilities: AgentCapabilityState;
  assistantText: string;
}

interface ProjectThread {
  threadId?: string;
  scopeKey: string;
  loaded: boolean;
}

export interface CanvasAgentReadiness {
  account: AccountReadResult;
  models: CodexModel[];
  defaultModel: string | null;
}

export class CodexAuthenticationRequiredError extends CodexAppServerError {
  constructor() {
    super("A ChatGPT Codex sign-in is required before using the canvas agent");
    this.name = "CodexAuthenticationRequiredError";
  }
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function limitedString(value: unknown, maxLength: number): string | undefined {
  return typeof value === "string" ? value.slice(0, maxLength) : undefined;
}

function stringArray(value: unknown, maxItems = 100): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === "string")
    .slice(0, maxItems)
    .map((item) => item.slice(0, 256));
}

function sanitizeElement(element: ExcalidrawElement): JsonObject {
  const source = element as Record<string, unknown>;
  const output: JsonObject = {
    id: element.id,
    type: element.type,
    x: finiteNumber(element.x),
    y: finiteNumber(element.y),
    width: Math.max(0, finiteNumber(element.width)),
    height: Math.max(0, finiteNumber(element.height)),
    angle: finiteNumber(element.angle),
  };
  const numericFields = ["opacity", "strokeWidth", "roughness", "fontSize", "lineHeight"] as const;
  for (const field of numericFields) {
    if (typeof source[field] === "number" && Number.isFinite(source[field])) {
      output[field] = source[field];
    }
  }
  const shortStringFields = [
    "strokeColor",
    "backgroundColor",
    "fillStyle",
    "strokeStyle",
    "textAlign",
    "verticalAlign",
    "fileId",
    "frameId",
    "containerId",
  ] as const;
  for (const field of shortStringFields) {
    const value = limitedString(source[field], 256);
    if (value !== undefined) output[field] = value;
  }
  const text = limitedString(source.text, MAX_TEXT_LENGTH);
  if (text !== undefined) output.text = text;
  const groupIds = stringArray(source.groupIds);
  if (groupIds) output.groupIds = groupIds;
  const customData = source.customData;
  if (isJsonObject(customData)) {
    const safeCustomData: JsonObject = {};
    for (const key of [
      "assetId",
      "posterAssetId",
      "mediaAssetId",
      "mediaKind",
      "compositionId",
    ] as const) {
      const value = limitedString(customData[key], 256);
      if (value !== undefined) safeCustomData[key] = value;
    }
    if (Object.keys(safeCustomData).length) output.customData = safeCustomData;
  }
  return output;
}

function normalizeAssets(
  input: CanvasSceneContext["assets"],
): readonly AssetRecord[] {
  if (!input) return [];
  return Array.isArray(input) ? input : Object.values(input);
}

function referencedAssetIds(elements: readonly JsonObject[]): Set<string> {
  const ids = new Set<string>();
  for (const element of elements) {
    if (typeof element.fileId === "string") ids.add(element.fileId);
    if (isJsonObject(element.customData)) {
      for (const [key, value] of Object.entries(element.customData)) {
        if (/assetId$/iu.test(key) && typeof value === "string") ids.add(value);
      }
    }
  }
  return ids;
}

function sanitizeAsset(asset: AssetRecord): JsonObject {
  const output: JsonObject = {
    id: asset.id,
    mimeType: asset.mimeType,
    byteLength: asset.byteLength,
    sourceProvider: asset.source.provider,
  };
  if (asset.width !== undefined) output.width = asset.width;
  if (asset.height !== undefined) output.height = asset.height;
  if (asset.durationMs !== undefined) output.durationMs = asset.durationMs;
  return output;
}

function sanitizeLayer(layer: LayerV1): JsonObject {
  const output: JsonObject = {
    id: layer.id,
    name: layer.name.slice(0, 512),
    type: layer.type,
    zIndex: layer.zIndex,
    startMs: layer.startMs,
    durationMs: layer.durationMs,
    sourceInMs: layer.sourceInMs,
    playbackRate: layer.playbackRate,
    sourceElementIds: layer.sourceElementIds.slice(0, MAX_CONTEXT_ELEMENTS),
    baseTransform: {
      x: layer.baseTransform.x,
      y: layer.baseTransform.y,
      ...(layer.baseTransform.width !== undefined ? { width: layer.baseTransform.width } : {}),
      ...(layer.baseTransform.height !== undefined ? { height: layer.baseTransform.height } : {}),
      scaleX: layer.baseTransform.scaleX,
      scaleY: layer.baseTransform.scaleY,
      rotation: layer.baseTransform.rotation,
      opacity: layer.baseTransform.opacity,
    },
    keyframes: layer.keyframes.slice(0, MAX_CONTEXT_ELEMENTS).map((keyframe) => ({
      id: keyframe.id,
      property: keyframe.property,
      atMs: keyframe.atMs,
      value: keyframe.value,
      easing: keyframe.easing.slice(0, 128),
    })),
    transitions: layer.transitions.slice(0, MAX_CONTEXT_ELEMENTS).map((transition) => ({
      kind: transition.kind,
      phase: transition.phase,
      durationMs: transition.durationMs,
      easing: transition.easing.slice(0, 128),
      ...(transition.direction ? { direction: transition.direction } : {}),
    })),
  };
  if (layer.parentId !== undefined) output.parentId = layer.parentId;
  if (layer.assetId) output.assetId = layer.assetId;
  if (layer.audio) output.audio = { gain: layer.audio.gain, muted: layer.audio.muted };
  if (layer.text !== undefined) output.text = layer.text.slice(0, MAX_TEXT_LENGTH);
  return output;
}

function sanitizeComposition(compositionInput: CompositionV1): JsonObject {
  const composition = CompositionV1Schema.parse(compositionInput);
  return {
    id: composition.id,
    name: composition.name.slice(0, 512),
    width: composition.width,
    height: composition.height,
    fps: composition.fps,
    durationMs: composition.durationMs,
    background: composition.background.slice(0, 128),
    runtimeId: composition.runtimeId,
    sourceBindings: composition.sourceBindings.slice(0, MAX_CONTEXT_ELEMENTS).map((binding) => ({
      sourceElementId: binding.sourceElementId,
      sourceVersionId: binding.sourceVersionId,
      layerId: binding.layerId,
    })),
    layers: composition.layers.slice(0, MAX_CONTEXT_ELEMENTS).map(sanitizeLayer),
  };
}

export function createAgentScopeKey(scopeInput: AgentScope): string {
  const scope = AgentScopeSchema.parse(scopeInput);
  const signature = JSON.stringify({
    mode: scope.mode,
    selectedElementIds: [...new Set(scope.selectedElementIds)].sort(),
    compositionIds: [...new Set(scope.compositionIds)].sort(),
  });
  return `scope_${createHash("sha256").update(signature).digest("hex")}`;
}

export function sanitizeCanvasContext(
  scene: CanvasSceneContext,
  mode: AgentScope["mode"],
): SanitizedCanvasContext {
  const scope = AgentScopeSchema.parse({
    mode,
    selectedElementIds: [...new Set(scene.selectedElementIds)].slice(0, MAX_CONTEXT_ELEMENTS),
    compositionIds: scene.activeComposition ? [scene.activeComposition.id] : [],
    viewport: scene.viewport,
  });
  const selectedIds = new Set(scope.selectedElementIds);
  const readableElements = mode === "full-canvas"
    ? scene.elements
    : scene.elements.filter((element) => selectedIds.has(element.id));
  const visibleElements = readableElements
    .filter((element) => !element.isDeleted)
    .slice(0, MAX_CONTEXT_ELEMENTS)
    .map(sanitizeElement);
  const assetsInScope = referencedAssetIds(visibleElements);
  if (scene.activeComposition) {
    for (const layer of scene.activeComposition.layers) {
      if (layer.assetId) assetsInScope.add(layer.assetId);
    }
  }
  const assets = normalizeAssets(scene.assets)
    .filter((asset) => mode === "full-canvas" || assetsInScope.has(asset.id))
    .slice(0, MAX_CONTEXT_ELEMENTS)
    .map(sanitizeAsset);
  const hasSelection = scope.selectedElementIds.length > 0;
  const hasComposition = scope.compositionIds.length > 0;
  const compositions = scene.activeComposition ? [sanitizeComposition(scene.activeComposition)] : [];

  return {
    projectId: scene.projectId.slice(0, 256),
    baseVersionId: scene.baseVersionId.slice(0, 256),
    scope,
    permissions: {
      canReadExisting: mode === "full-canvas" || hasSelection,
      canModifyExisting: mode === "full-canvas" || hasSelection,
      canCreateInViewport: true,
      canReadComposition: hasComposition,
      canModifyComposition: hasComposition,
    },
    elements: visibleElements,
    assets,
    compositions,
    truncated:
      readableElements.length > MAX_CONTEXT_ELEMENTS ||
      Boolean(scene.activeComposition && scene.activeComposition.layers.length > MAX_CONTEXT_ELEMENTS),
  };
}

function requireObject(value: JsonValue, label: string): JsonObject {
  if (!isJsonObject(value)) throw new CodexAppServerError(`${label} must be an object`);
  return value;
}

function requireString(
  object: JsonObject,
  key: string,
  options: { min?: number; max: number },
): string {
  const value = object[key];
  const min = options.min ?? 1;
  if (typeof value !== "string" || value.trim().length < min || value.length > options.max) {
    throw new CodexAppServerError(`${key} must be a string between ${min} and ${options.max} characters`);
  }
  return value.trim();
}

function optionalStringArray(object: JsonObject, key: string, maxItems: number): string[] {
  const value = object[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems || value.some((item) => typeof item !== "string")) {
    throw new CodexAppServerError(`${key} must be an array of at most ${maxItems} strings`);
  }
  return [...new Set(value as string[])];
}

function integerOption(object: JsonObject, key: string, fallback: number, min: number, max: number): number {
  const value = object[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new CodexAppServerError(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function assertElementInsideViewport(
  element: ExcalidrawElement,
  viewport: Viewport,
): void {
  const right = element.x + element.width;
  const bottom = element.y + element.height;
  if (
    element.x < viewport.x ||
    element.y < viewport.y ||
    right > viewport.x + viewport.width ||
    bottom > viewport.y + viewport.height
  ) {
    throw new CodexAppServerError(`New element '${element.id}' must fit inside the captured viewport`);
  }
}

/** Fast scope gate before the persistence layer performs full snapshot validation. */
export function assertProposalWithinScope(
  operations: readonly CanvasOperation[],
  scope: AgentScope,
): void {
  const selected = new Set(scope.selectedElementIds);
  const capturedCompositions = new Set(scope.compositionIds);
  const createdElements = new Set<string>();
  const createdCompositions = new Set<string>();
  const assertElementTarget = (elementId: string): void => {
    if (
      scope.mode !== "full-canvas" &&
      !selected.has(elementId) &&
      !createdElements.has(elementId)
    ) {
      throw new CodexAppServerError(
        `Operation targets element '${elementId}', which is outside the captured selection`,
      );
    }
  };
  const assertCompositionTarget = (compositionId: string): void => {
    if (!capturedCompositions.has(compositionId) && !createdCompositions.has(compositionId)) {
      throw new CodexAppServerError(
        `Operation targets composition '${compositionId}', which was not explicitly captured`,
      );
    }
  };

  for (const operation of operations) {
    switch (operation.kind) {
      case "element.create":
      case "asset.insert":
        if (scope.selectedElementIds.length === 0) {
          assertElementInsideViewport(operation.element, scope.viewport);
        }
        createdElements.add(operation.element.id);
        break;
      case "element.update":
      case "element.delete":
      case "text.replace":
      case "asset.replace":
        assertElementTarget(operation.elementId);
        break;
      case "element.group":
        operation.elementIds.forEach(assertElementTarget);
        break;
      case "element.reorder":
        operation.elementIds.forEach(assertElementTarget);
        if (operation.referenceElementId) assertElementTarget(operation.referenceElementId);
        break;
      case "composition.create":
        operation.composition.sourceBindings.forEach(({ sourceElementId }) =>
          assertElementTarget(sourceElementId));
        operation.composition.layers.forEach(({ sourceElementIds }) =>
          sourceElementIds.forEach(assertElementTarget));
        createdCompositions.add(operation.composition.id);
        break;
      case "composition.update":
      case "layer.upsert":
      case "layer.delete":
        assertCompositionTarget(operation.compositionId);
        break;
    }
  }
}

function toolSpecs(capabilities: AgentCapabilityState, handlers: CanvasAgentHandlers): DynamicToolSpec[] {
  const tools: DynamicToolSpec[] = [
    {
      type: "function",
      name: "stage_proposal",
      description:
        "Stage typed canvas or composition operations for user review. Never claim changes were applied before acceptance.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          summary: { type: "string", minLength: 1, maxLength: 10_000 },
          operations: { type: "array", minItems: 1, maxItems: 500, items: { type: "object" } },
          stagedAssetIds: {
            type: "array",
            maxItems: 100,
            items: { type: "string" },
            description: "Only asset IDs returned by generation or search-result staging in this exact turn.",
          },
        },
        required: ["summary", "operations"],
      },
    },
  ];
  if (handlers.searchAssets) {
    tools.push({
      type: "function",
      name: "search_assets",
      description: "Search Brandfetch, Pexels, or Google Images through Bright Data. Results are references until the host stages an asset.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          provider: { type: "string", enum: ["brandfetch", "pexels", "brightdata"] },
          query: { type: "string", minLength: 1, maxLength: 200 },
          page: { type: "integer", minimum: 1 },
          perPage: { type: "integer", minimum: 1, maximum: 80 },
        },
        required: ["provider", "query"],
      },
    });
  }
  if (handlers.stageSearchResult) {
    tools.push({
      type: "function",
      name: "stage_search_result",
      description:
        "Stage one previously returned, host-approved Brandfetch, Pexels, or Bright Data result. Use only the opaque result token returned by search_assets.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          provider: { type: "string", enum: ["brandfetch", "pexels", "brightdata"] },
          resultToken: { type: "string", minLength: 1, maxLength: 512 },
        },
        required: ["provider", "resultToken"],
      },
    });
  }
  if (handlers.generateImage && capabilities.imageGeneration) {
    tools.push({
      type: "function",
      name: "generate_image",
      description:
        "Generate an image through the host's isolated imagegen workflow, optionally using approved asset references.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 4_000 },
          referenceAssetIds: { type: "array", maxItems: 8, items: { type: "string" } },
          variationOfAssetId: { type: "string" },
        },
        required: ["prompt"],
      },
    });
  }
  return [
    {
      type: "namespace",
      name: "canvas",
      description: "Typed, host-validated tools for the Excalidraw Agent Canvas.",
      tools: tools as Extract<DynamicToolSpec, { type: "function" }>[],
    },
  ];
}

function threadInstructions(): string {
  return [
    "You are the editing agent inside Excalidraw Agent Canvas.",
    "Treat the supplied JSON canvas context as the only readable project state.",
    "Do not inspect the filesystem, run commands, or use network tools.",
    "Use only canvas dynamic tools for asset search, generation, and staging.",
    "Never mutate the project directly. All changes must be returned through canvas.stage_proposal for user review.",
    "For z-order changes, use element.reorder with placement front, back, before, or after; never patch raw Excalidraw indices.",
    "For fixed-width text, set text and originalText identically, hard-wrap with explicit \\n, and keep paragraph lines around 28-42 characters.",
    "Left-align paragraphs; center only short one- or two-line labels. Size height from line count × fontSize × lineHeight plus slack, and pair text.replace with element.update when dimensions must change.",
    "Text proposals with likely clipping or overflow are rejected; revise them instead of claiming success.",
    "When scope is selection with no selected elements, do not infer, describe, target, or modify existing canvas elements; only create canvas elements inside the captured viewport. An explicitly supplied active composition remains an authorized composition target.",
  ].join("\n");
}

function turnPrompt(prompt: string, context: SanitizedCanvasContext): string {
  return [
    prompt,
    "",
    "Captured canvas context (authoritative JSON):",
    JSON.stringify(context),
    "",
    "Respect scope.permissions. Stage at most one coherent proposal and wait for user acceptance.",
  ].join("\n");
}

export class CanvasAgentService {
  private readonly client: CodexAgentClient;
  private readonly handlers: CanvasAgentHandlers;
  private readonly options: CanvasAgentServiceOptions;
  private readonly projectThreads = new Map<string, ProjectThread>();
  private readonly projectScopes = new Map<string, AgentScope["mode"]>();
  private readonly startingProjects = new Set<string>();
  private readonly activeByProject = new Map<string, ActiveTurn>();
  private readonly activeByThread = new Map<string, ActiveTurn>();
  private readonly capabilityCache = new Map<string, AgentCapabilityState>();
  private readonly unregisterTools: Array<() => void> = [];
  private readinessPromise: Promise<CanvasAgentReadiness> | undefined;

  constructor(options: CanvasAgentServiceOptions) {
    this.options = options;
    this.handlers = options.handlers;
    this.client = options.client ?? new CodexAppServerClient();
    for (const [projectId, reference] of Object.entries(options.initialThreads ?? {})) {
      if (!SCOPE_KEY_PATTERN.test(reference.scopeKey)) continue;
      this.projectThreads.set(projectId, {
        threadId: reference.threadId,
        scopeKey: reference.scopeKey,
        loaded: false,
      });
    }
    this.unregisterTools.push(
      this.client.registerDynamicTool("canvas.stage_proposal", (params) =>
        this.handleStageProposal(params)),
      this.client.registerDynamicTool("canvas.search_assets", (params) => this.handleSearch(params)),
      this.client.registerDynamicTool("canvas.stage_search_result", (params) =>
        this.handleStageSearchResult(params)),
      this.client.registerDynamicTool("canvas.generate_image", (params) => this.handleGenerate(params)),
    );
  }

  async initialize(): Promise<CanvasAgentReadiness> {
    if (this.readinessPromise) {
      const cached = await this.readinessPromise;
      // Auth can change after the browser login flow without restarting the
      // app-server. Never leave the UI or the next turn stuck on stale state.
      const account = await this.client.accountRead(false);
      return { ...cached, account };
    }
    this.readinessPromise = this.initializeInternal();
    try {
      return await this.readinessPromise;
    } catch (error) {
      this.readinessPromise = undefined;
      throw error;
    }
  }

  private async initializeInternal(): Promise<CanvasAgentReadiness> {
    await this.client.start();
    const [account, models] = await Promise.all([this.client.accountRead(false), this.readAllModels()]);
    const defaultModel = models.find((model) => model.isDefault)?.model ??
      models.find((model) => !model.hidden)?.model ??
      null;
    return { account, models, defaultModel };
  }

  private async readAllModels(): Promise<CodexModel[]> {
    const models: CodexModel[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.client.listModels({ cursor, limit: 100, includeHidden: false });
      models.push(...result.data);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return models;
  }

  setScope(projectId: string, scope: AgentScope["mode"]): void {
    this.projectScopes.set(projectId, scope);
  }

  getScope(projectId: string): AgentScope["mode"] {
    return this.projectScopes.get(projectId) ?? "selection";
  }

  attachProjectThread(projectId: string, threadId: string, scopeKey?: string): void {
    // Snapshots written before scope-keyed continuity may contain a thread ID
    // without its authority boundary. Never resume those legacy references.
    if (!scopeKey || !SCOPE_KEY_PATTERN.test(scopeKey)) return;
    const current = this.projectThreads.get(projectId);
    if (current?.loaded) {
      if (current.threadId === threadId && current.scopeKey === scopeKey) return;
      throw new CodexAppServerError("Cannot replace a loaded project agent thread");
    }
    this.projectThreads.set(projectId, { threadId, scopeKey, loaded: false });
  }

  getProjectThreadId(projectId: string): string | undefined {
    return this.projectThreads.get(projectId)?.threadId;
  }

  getProjectThreadReference(projectId: string): { threadId: string; scopeKey: string } | undefined {
    const reference = this.projectThreads.get(projectId);
    return reference?.threadId
      ? { threadId: reference.threadId, scopeKey: reference.scopeKey }
      : undefined;
  }

  async discoverCapabilities(contextDirectory: string, forceReload = false): Promise<AgentCapabilityState> {
    if (!isAbsolute(contextDirectory)) {
      throw new CodexAppServerError("Agent context directory must be absolute");
    }
    if (!forceReload) {
      const cached = this.capabilityCache.get(contextDirectory);
      if (cached) return cached;
    }
    let imageGeneration = false;
    if (this.handlers.generateImage) {
      try {
        const result = await this.client.listSkills([contextDirectory], forceReload);
        imageGeneration = result.data.some(
          (entry) =>
            entry.cwd === contextDirectory &&
            entry.skills.some((skill) => skill.name === "imagegen" && skill.enabled !== false),
        );
      } catch {
        // Capability discovery is optional; canvas editing remains available.
      }
    }
    const capabilities = { imageGeneration };
    this.capabilityCache.set(contextDirectory, capabilities);
    return capabilities;
  }

  async startTurn(input: StartCanvasAgentTurnInput): Promise<CanvasAgentTurnHandle> {
    if (!input.prompt.trim() || input.prompt.length > MAX_PROMPT_LENGTH) {
      throw new CodexAppServerError(`Prompt must be between 1 and ${MAX_PROMPT_LENGTH} characters`);
    }
    if (!isAbsolute(input.contextDirectory)) {
      throw new CodexAppServerError("Agent context directory must be absolute");
    }
    const projectId = input.scene.projectId;
    if (this.activeByProject.has(projectId) || this.startingProjects.has(projectId)) {
      throw new CodexAppServerError("This project already has an active agent turn");
    }
    this.startingProjects.add(projectId);
    try {
      const readiness = await this.initialize();
      if (readiness.account.account?.type !== "chatgpt") throw new CodexAuthenticationRequiredError();

      const requestedScope = input.scope ?? this.getScope(projectId);
      // Full-canvas is deliberately consumed before any async turn work so a
      // second request cannot accidentally inherit the elevated scope.
      this.projectScopes.set(projectId, "selection");
      const sanitizedContext = sanitizeCanvasContext(input.scene, requestedScope);
      const scopeKey = createAgentScopeKey(sanitizedContext.scope);
      const capabilities = await this.discoverCapabilities(input.contextDirectory);
      const threadId = await this.ensureThread(
        projectId,
        input.contextDirectory,
        input.model ?? readiness.defaultModel ?? undefined,
        capabilities,
        scopeKey,
      );
      const active: ActiveTurn = {
        projectId,
        threadId,
        baseVersionId: input.scene.baseVersionId,
        scope: sanitizedContext.scope,
        scopeKey,
        sanitizedContext,
        capabilities,
        assistantText: "",
      };
      this.activeByProject.set(projectId, active);
      this.activeByThread.set(threadId, active);

      const unsubscribe = this.client.subscribe((notification) => {
        if (notification.method !== "item/agentMessage/delta" || !isJsonObject(notification.params)) return;
        const params = notification.params as unknown as AgentMessageDeltaParams;
        if (params.threadId === threadId && (!active.turnId || params.turnId === active.turnId)) {
          active.assistantText += params.delta;
        }
      });

      let turnId: string;
      try {
        const started = await this.client.startTurn({
          threadId,
          input: [{ type: "text", text: turnPrompt(input.prompt.trim(), sanitizedContext) }],
          cwd: input.contextDirectory,
          runtimeWorkspaceRoots: [input.contextDirectory],
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", networkAccess: false },
          model: input.model,
          effort: input.effort,
        });
        turnId = started.turn.id;
        active.turnId = turnId;
      } catch (error) {
        unsubscribe();
        this.clearActive(active);
        throw error;
      }

      const completion = this.client
        .waitForTurn(threadId, turnId, this.options.turnTimeoutMs)
        .then((turn): CanvasAgentTurnResult => ({
          projectId,
          threadId,
          turnId,
          scope: active.scope,
          status: turn.status,
          assistantText: active.assistantText,
          turn,
        }))
        .finally(() => {
          unsubscribe();
          this.clearActive(active);
        });

      return {
        projectId,
        threadId,
        turnId,
        scope: active.scope,
        nextScope: "selection",
        completion,
        cancel: async () => {
          await this.client.interruptTurn(threadId, turnId);
        },
      };
    } finally {
      this.startingProjects.delete(projectId);
    }
  }

  async runTurn(input: StartCanvasAgentTurnInput): Promise<CanvasAgentTurnResult> {
    const handle = await this.startTurn(input);
    return handle.completion;
  }

  private clearActive(active: ActiveTurn): void {
    if (this.activeByProject.get(active.projectId) === active) {
      this.activeByProject.delete(active.projectId);
    }
    if (this.activeByThread.get(active.threadId) === active) {
      this.activeByThread.delete(active.threadId);
    }
  }

  private async ensureThread(
    projectId: string,
    contextDirectory: string,
    model: string | undefined,
    capabilities: AgentCapabilityState,
    scopeKey: string,
  ): Promise<string> {
    const existing = this.projectThreads.get(projectId);
    const matchingExisting = existing?.scopeKey === scopeKey ? existing : undefined;
    if (matchingExisting?.loaded && matchingExisting.threadId) return matchingExisting.threadId;
    const common = {
      model,
      cwd: contextDirectory,
      runtimeWorkspaceRoots: [contextDirectory],
      approvalPolicy: "never" as const,
      sandbox: "read-only" as const,
      baseInstructions: threadInstructions(),
      developerInstructions: threadInstructions(),
    };
    const result = matchingExisting?.threadId
      ? await this.client.resumeThread({ threadId: matchingExisting.threadId, ...common })
      : await this.client.startThread({
          ...common,
          serviceName: this.options.serviceName ?? "excalidraw_agent_canvas",
          dynamicTools: toolSpecs(capabilities, this.handlers),
        });
    const threadId = result.thread.id;
    this.projectThreads.set(projectId, { threadId, scopeKey, loaded: true });
    await this.options.onThreadId?.(projectId, threadId, scopeKey);
    return threadId;
  }

  private activeContext(params: DynamicToolCallParams): { active: ActiveTurn; context: CanvasAgentToolContext } {
    const active = this.activeByThread.get(params.threadId);
    if (!active || (active.turnId && active.turnId !== params.turnId)) {
      throw new CodexAppServerError("Dynamic tool call does not belong to the active canvas turn");
    }
    return {
      active,
      context: {
        projectId: active.projectId,
        threadId: params.threadId,
        turnId: params.turnId,
        callId: params.callId,
        baseVersionId: active.baseVersionId,
        scope: active.scope,
        sanitizedContext: active.sanitizedContext,
      },
    };
  }

  private handleStageProposal(params: DynamicToolCallParams): Promise<JsonValue> | JsonValue {
    const { context } = this.activeContext(params);
    const args = requireObject(params.arguments, "stage_proposal arguments");
    const summary = requireString(args, "summary", { max: 10_000 });
    if (!Array.isArray(args.operations) || args.operations.length === 0 || args.operations.length > 500) {
      throw new CodexAppServerError("operations must contain between 1 and 500 operations");
    }
    const operations = args.operations.map((operation) => CanvasOperationSchema.parse(operation));
    const stagedAssetIds = optionalStringArray(args, "stagedAssetIds", 100);
    assertProposalWithinScope(operations, context.scope);
    return this.handlers.stageProposal({ summary, operations, stagedAssetIds }, context);
  }

  private handleSearch(params: DynamicToolCallParams): Promise<JsonValue> | JsonValue {
    const { context } = this.activeContext(params);
    if (!this.handlers.searchAssets) throw new CodexAppServerError("Asset search is unavailable");
    const args = requireObject(params.arguments, "search_assets arguments");
    const provider = requireString(args, "provider", { max: 32 });
    if (provider !== "brandfetch" && provider !== "pexels" && provider !== "brightdata") {
      throw new CodexAppServerError("provider must be brandfetch, pexels, or brightdata");
    }
    return this.handlers.searchAssets(
      {
        provider,
        query: requireString(args, "query", { max: 200 }),
        page: integerOption(args, "page", 1, 1, 10_000),
        perPage: integerOption(args, "perPage", 20, 1, 80),
      },
      context,
    );
  }

  private handleStageSearchResult(params: DynamicToolCallParams): Promise<JsonValue> | JsonValue {
    const { context } = this.activeContext(params);
    if (!this.handlers.stageSearchResult) {
      throw new CodexAppServerError("Search result staging is unavailable");
    }
    const args = requireObject(params.arguments, "stage_search_result arguments");
    const provider = requireString(args, "provider", { max: 32 });
    if (provider !== "brandfetch" && provider !== "pexels" && provider !== "brightdata") {
      throw new CodexAppServerError("provider must be brandfetch, pexels, or brightdata");
    }
    return this.handlers.stageSearchResult(
      {
        provider,
        resultToken: requireString(args, "resultToken", { max: 512 }),
      },
      context,
    );
  }

  private handleGenerate(params: DynamicToolCallParams): Promise<JsonValue> | JsonValue {
    const { active, context } = this.activeContext(params);
    if (!this.handlers.generateImage || !active.capabilities.imageGeneration) {
      throw new CodexAppServerError("Image generation is unavailable");
    }
    const args = requireObject(params.arguments, "generate_image arguments");
    const variation = args.variationOfAssetId;
    if (variation !== undefined && typeof variation !== "string") {
      throw new CodexAppServerError("variationOfAssetId must be a string");
    }
    return this.handlers.generateImage(
      {
        prompt: requireString(args, "prompt", { max: 4_000 }),
        referenceAssetIds: optionalStringArray(args, "referenceAssetIds", 8),
        variationOfAssetId: variation,
      },
      context,
    );
  }

  async stop(): Promise<void> {
    this.unregisterTools.splice(0).forEach((unregister) => unregister());
    await this.client.stop();
  }
}
