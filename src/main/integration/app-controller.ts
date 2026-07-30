import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, rm } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  net,
  safeStorage,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import {
  AgentProposalV1Schema,
  AssetRecordSchema,
  CompositionV1Schema,
  ExcalidrawElementSchema,
  ProjectSnapshotV1Schema,
  SafeAppStateSchema,
  SCHEMA_VERSION,
  acceptAgentProposal,
  applyCanvasOperations,
  type AgentProposalV1,
  type AssetRecord,
  type AssetSource,
  type BinaryFileDto,
  type CanvasOperation,
  type CompositionV1,
  type ExcalidrawElement,
  type LayerV1,
  type ProjectSnapshotV1,
  type RenderJobRecord,
} from "@eac/model";
import {
  compileHyperframesComposition,
  createAssetUrl,
  createPreviewUrl,
  type CompiledCompositionArtifact,
} from "@eac/runtime";
import { AssetStore } from "../services/asset-store.js";
import { ProjectStore, defaultProjectsRoot } from "../services/project-store.js";
import {
  BRANDFETCH_API_KEY_SECRET,
  BRANDFETCH_CLIENT_ID_SECRET,
  BrandfetchClient,
  BRIGHTDATA_API_KEY_SECRET,
  BrightDataClient,
  PEXELS_API_KEY_SECRET,
  PexelsClient,
  type ProviderFetch,
  SafeStorageSecretStore,
  type SecretStore,
} from "../providers/index.js";
import {
  CanvasAgentService,
  CodexAppServerClient,
  type CanvasAgentTurnHandle,
  type JsonValue,
} from "../agent/index.js";
import {
  RenderService,
  UtilityProcessRenderBackend,
  resolveHyperframesRuntimeSource,
  resolveProducerHeadlessShellPath,
  type RenderJobSnapshot,
} from "../render/index.js";
import {
  AgentRunPayloadSchema,
  AssetIdPayloadSchema,
  AssetSearchResultPayloadSchema,
  CommitProjectPayloadSchema,
  CompositionIdPayloadSchema,
  CreateCompositionPayloadSchema,
  CreateProjectPayloadSchema,
  EmptyRequestSchema,
  ImportDroppedPayloadSchema,
  InsertRemotePayloadSchema,
  JobIdPayloadSchema,
  PresentationModePayloadSchema,
  ProjectIdPayloadSchema,
  PreviewCompositionPayloadSchema,
  RefreshCompositionPayloadSchema,
  ResolveProposalPayloadSchema,
  RestoreProjectPayloadSchema,
  SaveSettingsPayloadSchema,
  SearchAssetsPayloadSchema,
  UpdateCompositionPayloadSchema,
  VoiceAudioPayloadSchema,
} from "./contracts.js";
import { createAssetElements, sourceElementName } from "./elements.js";
import { FileSecretPersistence } from "./secret-persistence.js";
import { createRenderAssetSource } from "./render-asset.js";
import { IsolatedImageGenerator } from "../image-generation/isolated-image-generator.js";
import {
  createBrowserSafeProxy,
  createVideoPoster,
  probeMedia,
} from "../services/media-processor.js";
import { ParakeetVoiceService } from "../voice/index.js";
import {
  CliContextParamsSchema,
  CliCreateProjectParamsSchema,
  CliEditorContextSchema,
  CliFlushReadySchema,
  CliImportAssetsParamsSchema,
  CliPresentationParamsSchema,
  CliProjectParamsSchema,
  CliPromptParamsSchema,
  CliResolveProposalParamsSchema,
  CliStageProposalParamsSchema,
  completedCliPromptResult,
  type CliEditorContext,
  type CliRequest,
} from "../cli/index.js";

const FFMPEG_PATH = process.env.EAC_FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";
const FFPROBE_PATH = process.env.EAC_FFPROBE_PATH ?? "/opt/homebrew/bin/ffprobe";
const PRODUCER_HEADLESS_SHELL_PATH = resolveProducerHeadlessShellPath({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  developmentRoot: process.cwd(),
});
const MAX_IMPORT_BYTES = 100 * 1024 * 1024;
const SAFE_RASTER_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MEDIA_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif",
  ".mp4", ".mov", ".webm", ".mp3", ".m4a", ".aac", ".wav", ".ogg",
]);
const REMOTE_HOSTS: Readonly<Record<"brandfetch" | "pexels", ReadonlySet<string>>> = {
  brandfetch: new Set(["cdn.brandfetch.io", "asset.brandfetch.io", "cdn.brandfetch.com"]),
  pexels: new Set(["images.pexels.com"]),
};

type OpenProjectDto = {
  snapshot: ProjectSnapshotV1;
  files: BinaryFileDto[];
  recoveredFromVersionId?: string;
};

type PreviewEntry = {
  projectId: string;
  compositionId: string;
  artifact: CompiledCompositionArtifact;
};
type RenderContext = { projectId: string; compositionId: string; outputName: string };
type AgentThreadReference = { threadId: string; scopeKey: string };
type ProviderSearchResult = {
  id: string;
  provider: "brandfetch" | "pexels" | "brightdata";
  title: string;
  previewUrl: string;
  downloadUrl: string;
  sourceUrl?: string;
  attribution?: string;
  width?: number;
  height?: number;
};
type AgentSearchResultToken = {
  projectId: string;
  threadId: string;
  turnId: string;
  provider: "brandfetch" | "pexels" | "brightdata";
  result: ProviderSearchResult;
  expiresAt: number;
};
type StagedGeneratedAsset = {
  projectId: string;
  stagingId: string;
  threadId: string;
  turnId: string;
  record: AssetRecord;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function rateLimitPercent(value: unknown): number | undefined {
  const candidates: number[] = [];
  const visit = (candidate: unknown, depth: number): void => {
    if (depth > 5 || candidate === null || typeof candidate !== "object") return;
    if (Array.isArray(candidate)) {
      candidate.forEach((entry) => visit(entry, depth + 1));
      return;
    }
    for (const [key, child] of Object.entries(candidate)) {
      if (
        ["usedPercent", "used_percent", "percentUsed", "usagePercent"].includes(key) &&
        typeof child === "number" &&
        Number.isFinite(child)
      ) {
        candidates.push(Math.max(0, Math.min(100, child)));
      } else {
        visit(child, depth + 1);
      }
    }
  };
  visit(value, 0);
  return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

function mimeForPath(path: string): string | null {
  switch (extname(path).toLowerCase()) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".gif": return "image/gif";
    case ".mp4": return "video/mp4";
    case ".mov": return "video/quicktime";
    case ".webm": return "video/webm";
    case ".mp3": return "audio/mpeg";
    case ".m4a": return "audio/mp4";
    case ".aac": return "audio/aac";
    case ".wav": return "audio/wav";
    case ".ogg": return "audio/ogg";
    default: return null;
  }
}

function imageDimensions(bytes: Uint8Array, mimeType: string): { width?: number; height?: number } {
  if (!mimeType.startsWith("image/")) return {};
  const image = nativeImage.createFromBuffer(Buffer.from(bytes));
  if (image.isEmpty()) return {};
  const size = image.getSize();
  return size.width > 0 && size.height > 0 ? size : {};
}

function sniffRasterMimeType(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const signature = String.fromCharCode(...bytes.slice(0, 6));
    if (signature === "GIF87a" || signature === "GIF89a") return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) return "image/webp";
  return undefined;
}

function requireRasterDimensions(bytes: Uint8Array, mimeType: string): { width: number; height: number } {
  if (!SAFE_RASTER_MIME_TYPES.has(mimeType)) throw new Error("Only PNG, JPEG, WebP, and GIF images are accepted");
  if (sniffRasterMimeType(bytes) !== mimeType) throw new Error("Image bytes do not match their declared raster type");
  const dimensions = imageDimensions(bytes, mimeType);
  if (!dimensions.width || !dimensions.height) throw new Error("The image could not be decoded safely");
  return { width: dimensions.width, height: dimensions.height };
}

function decodeDataUrl(value: string): { bytes: Buffer; mimeType: string } {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/u.exec(value);
  if (!match?.[1] || !match[2]) throw new Error("Only base64 media data URLs can be imported");
  const mimeType = match[1].toLowerCase();
  if (!SAFE_RASTER_MIME_TYPES.has(mimeType)) throw new Error("Only raster image data URLs can be imported");
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMPORT_BYTES) {
    throw new Error("Imported image is empty or exceeds the 100 MB limit");
  }
  return { bytes, mimeType };
}

function customAssetId(element: ExcalidrawElement): string | undefined {
  const customData = element.customData;
  return customData && typeof customData.assetId === "string" ? customData.assetId : undefined;
}

function customPosterAssetId(element: ExcalidrawElement): string | undefined {
  const customData = element.customData;
  return customData && typeof customData.posterAssetId === "string" ? customData.posterAssetId : undefined;
}

function sanitizeFilename(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "-").trim();
  return cleaned.slice(0, 180) || "composition";
}

function assertEvenCompositionDimensions(width: number, height: number): void {
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new Error("H.264 composition width and height must be even integers");
  }
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

function shapeSvg(element: ExcalidrawElement): Uint8Array {
  const width = Math.max(1, Math.ceil(element.width));
  const height = Math.max(1, Math.ceil(element.height));
  const fill = typeof element.backgroundColor === "string" && element.backgroundColor !== "transparent"
    ? element.backgroundColor
    : "#f4f1e9";
  const stroke = typeof element.strokeColor === "string" ? element.strokeColor : "#20242a";
  const safeFill = /^#[0-9a-f]{3,8}$/iu.test(fill) ? fill : "#f4f1e9";
  const safeStroke = /^#[0-9a-f]{3,8}$/iu.test(stroke) ? stroke : "#20242a";
  const strokeWidth = typeof element.strokeWidth === "number"
    ? Math.max(0.5, Math.min(24, element.strokeWidth))
    : 2;
  const opacity = typeof element.opacity === "number"
    ? Math.max(0, Math.min(1, element.opacity / 100))
    : 1;
  const inset = Math.max(1, strokeWidth / 2);
  const rawPoints = Array.isArray(element.points) ? element.points : [];
  const points = rawPoints.flatMap((point) => (
    Array.isArray(point) && typeof point[0] === "number" && typeof point[1] === "number"
      ? [[point[0], point[1]] as const]
      : []
  ));
  const pointList = points.map(([x, y]) => `${x},${y}`).join(" ");
  const isLinear = element.type === "line" || element.type === "arrow" || element.type === "freedraw";
  const arrowEnd = element.type === "arrow" && element.endArrowhead !== null;
  const arrowStart = element.type === "arrow" && element.startArrowhead !== null;
  const body = isLinear && points.length > 1
    ? element.type === "freedraw"
      ? `<path d="M ${points.map(([x, y]) => `${x} ${y}`).join(" L ")}"/>`
      : `<polyline points="${pointList}"${arrowStart ? ' marker-start="url(#arrow-start)"' : ""}${arrowEnd ? ' marker-end="url(#arrow-end)"' : ""}/>`
    : element.type === "ellipse"
      ? `<ellipse cx="${width / 2}" cy="${height / 2}" rx="${Math.max(0, width / 2 - inset)}" ry="${Math.max(0, height / 2 - inset)}"/>`
      : element.type === "diamond"
        ? `<path d="M ${width / 2} ${inset} L ${width - inset} ${height / 2} L ${width / 2} ${height - inset} L ${inset} ${height / 2} Z"/>`
        : `<rect x="${inset}" y="${inset}" width="${Math.max(0, width - inset * 2)}" height="${Math.max(0, height - inset * 2)}" rx="${element.roundness ? 8 : 0}"/>`;
  const dash = element.strokeStyle === "dashed"
    ? ' stroke-dasharray="12 8"'
    : element.strokeStyle === "dotted"
      ? ' stroke-dasharray="2 7"'
      : "";
  const definitions = arrowStart || arrowEnd
    ? `<defs><marker id="arrow-end" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto" markerUnits="strokeWidth"><path d="M0,0 L0,6 L9,3 z" fill="${escapeXml(safeStroke)}"/></marker><marker id="arrow-start" markerWidth="10" markerHeight="10" refX="1" refY="3" orient="auto-start-reverse" markerUnits="strokeWidth"><path d="M9,0 L9,6 L0,3 z" fill="${escapeXml(safeStroke)}"/></marker></defs>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${definitions}<g fill="${isLinear || element.backgroundColor === "transparent" ? "none" : escapeXml(safeFill)}" stroke="${escapeXml(safeStroke)}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}"${dash}>${body}</g></svg>`;
  return new TextEncoder().encode(svg);
}

function textStyleForElement(element: ExcalidrawElement, scale: number): LayerV1["textStyle"] | undefined {
  if (element.type !== "text") return undefined;
  const familyById: Readonly<Record<number, string>> = {
    1: "Virgil,Comic Sans MS,cursive",
    2: "Helvetica,Arial,sans-serif",
    3: "Cascadia Code,Menlo,monospace",
    5: "Excalifont,Comic Sans MS,cursive",
    6: "Nunito,Arial,sans-serif",
    7: "Lilita One,Impact,sans-serif",
    8: "Comic Shanns,Comic Sans MS,cursive",
    9: "Liberation Sans,Arial,sans-serif",
  };
  const fontFamily = typeof element.fontFamily === "number"
    ? familyById[element.fontFamily]
    : undefined;
  const fontSize = typeof element.fontSize === "number"
    ? Math.max(1, Math.min(1024, element.fontSize * scale))
    : undefined;
  const color = typeof element.strokeColor === "string" ? element.strokeColor : undefined;
  const textAlign = element.textAlign === "center" || element.textAlign === "right"
    ? element.textAlign
    : "left";
  const lineHeight = typeof element.lineHeight === "number"
    ? Math.max(0.1, Math.min(10, element.lineHeight))
    : undefined;
  return {
    ...(fontFamily ? { fontFamily } : {}),
    ...(fontSize ? { fontSize } : {}),
    ...(color ? { color } : {}),
    textAlign,
    ...(lineHeight ? { lineHeight } : {}),
  };
}

function scaleForElement(element: ExcalidrawElement): { scaleX: number; scaleY: number } {
  const value = element.scale;
  if (
    Array.isArray(value) &&
    typeof value[0] === "number" && Number.isFinite(value[0]) && value[0] !== 0 &&
    typeof value[1] === "number" && Number.isFinite(value[1]) && value[1] !== 0
  ) {
    return { scaleX: value[0], scaleY: value[1] };
  }
  return { scaleX: 1, scaleY: 1 };
}

export class AppController {
  readonly projects = new ProjectStore(defaultProjectsRoot());
  readonly assets = new AssetStore(defaultProjectsRoot());
  readonly previews = new Map<string, PreviewEntry>();

  private readonly secrets: SecretStore;
  private readonly brandfetch: BrandfetchClient;
  private readonly pexels: PexelsClient;
  private readonly brightdata: BrightDataClient;
  private readonly codexClient = new CodexAppServerClient();
  private readonly proposals = new Map<string, AgentProposalV1>();
  private readonly resolvingProposals = new Set<string>();
  private readonly stagedGeneratedAssets = new Map<string, StagedGeneratedAsset>();
  private readonly agentSearchResults = new Map<string, AgentSearchResultToken>();
  private readonly activeTurns = new Map<string, CanvasAgentTurnHandle>();
  private readonly threadIds = new Map<string, AgentThreadReference>();
  private readonly renderContexts = new Map<string, RenderContext>();
  private readonly ipcChannels = new Set<string>();
  private readonly pendingCliFlushes = new Map<string, {
    resolve: (context: CliEditorContext) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }>();
  private readonly renderService: RenderService;
  private readonly agentService: CanvasAgentService;
  private readonly imageGenerator: IsolatedImageGenerator;
  private readonly voiceService: ParakeetVoiceService;
  private runtimeSource: Buffer | null = null;
  private imageGenerationAvailable = false;
  private lastRateLimitPercent: number | undefined;
  private cliEditorContext: CliEditorContext | null = null;
  private cliRendererReady = false;
  private readonly cliRendererReadyWaiters = new Set<() => void>();

  constructor(
    private readonly window: BrowserWindow,
    private readonly appDataDirectory: string,
  ) {
    this.window.on("enter-full-screen", this.handleEnterFullScreen);
    this.window.on("leave-full-screen", this.handleLeaveFullScreen);
    this.window.webContents.on("did-start-loading", this.handleRendererLoading);
    this.secrets = new SafeStorageSecretStore(
      safeStorage,
      new FileSecretPersistence(join(appDataDirectory, "secure-settings")),
    );
    const providerFetch: ProviderFetch = (input, init) => net.fetch(input.toString(), init);
    this.brandfetch = new BrandfetchClient(this.secrets, { fetch: providerFetch });
    this.pexels = new PexelsClient(this.secrets);
    this.brightdata = new BrightDataClient(this.secrets, { fetch: providerFetch });
    this.imageGenerator = new IsolatedImageGenerator(this.codexClient, this.assets);
    this.voiceService = new ParakeetVoiceService({ appDataDirectory });
    this.renderService = new RenderService({
      jobsRoot: join(appDataDirectory, "render-jobs"),
      ffmpegPath: FFMPEG_PATH,
      ffprobePath: FFPROBE_PATH,
      runtimeSourcePath: resolveHyperframesRuntimeSource(),
      backend: new UtilityProcessRenderBackend(
        join(__dirname, "render-utility.js"),
        PRODUCER_HEADLESS_SHELL_PATH,
      ),
      maxConcurrent: 1,
    });
    this.agentService = new CanvasAgentService({
      client: this.codexClient,
      onThreadId: (projectId, threadId, scopeKey) => {
        this.threadIds.set(projectId, { threadId, scopeKey });
      },
      handlers: {
        stageProposal: async (input, context) => {
          const current = await this.projects.openProject(context.projectId);
          for (const assetId of input.stagedAssetIds) {
            const staged = this.stagedGeneratedAssets.get(this.generatedAssetKey(context.projectId, assetId));
            if (!staged || staged.threadId !== context.threadId || staged.turnId !== context.turnId) {
              throw new Error(`Staged asset ${assetId} was not generated by this canvas turn`);
            }
          }
          const proposal = AgentProposalV1Schema.parse({
            schemaVersion: SCHEMA_VERSION,
            id: randomUUID(),
            projectId: context.projectId,
            baseVersionId: context.baseVersionId,
            scope: context.scope,
            operations: input.operations,
            stagedAssetIds: input.stagedAssetIds,
            summary: input.summary,
            status: "staged",
            createdAt: new Date().toISOString(),
          });
          applyCanvasOperations(current.snapshot, proposal);
          const existing = [...this.proposals.values()].find(
            (candidate) => candidate.projectId === proposal.projectId && candidate.status === "staged",
          );
          if (existing) throw new Error("This project already has a staged proposal");
          this.proposals.set(proposal.id, proposal);
          await this.discardUnusedGeneratedAssets(
            context.projectId,
            context.threadId,
            context.turnId,
            new Set(proposal.stagedAssetIds),
          );
          const files = (
            await Promise.all(proposal.stagedAssetIds.map(async (assetId): Promise<BinaryFileDto | null> => {
              const staged = this.stagedGeneratedAssets.get(this.generatedAssetKey(context.projectId, assetId));
              if (!staged || !staged.record.mimeType.startsWith("image/")) return null;
              return {
                id: staged.record.id,
                dataURL: await this.assets.toDataUrl(context.projectId, staged.record),
                mimeType: staged.record.mimeType,
                created: Date.parse(staged.record.createdAt),
                lastRetrieved: Date.now(),
              };
            }))
          ).filter((file): file is BinaryFileDto => file !== null);
          this.send("agent:event", { type: "proposal", proposal, files });
          return asJson({ proposalId: proposal.id, status: "staged" });
        },
        searchAssets: async (input, context) => {
          this.pruneAgentSearchResults();
          const results = await this.searchAssets(input.provider, input.query, input.page, input.perPage);
          return asJson(results.map((result) => {
            const resultToken = randomUUID();
            this.agentSearchResults.set(resultToken, {
              projectId: context.projectId,
              threadId: context.threadId,
              turnId: context.turnId,
              provider: result.provider,
              result,
              expiresAt: Date.now() + 10 * 60_000,
            });
            return {
              resultToken,
              provider: result.provider,
              title: result.title,
              attribution: result.attribution,
              width: result.width,
              height: result.height,
            };
          }));
        },
        stageSearchResult: async (input, context) => {
          this.pruneAgentSearchResults();
          const token = this.agentSearchResults.get(input.resultToken);
          if (
            !token ||
            token.projectId !== context.projectId ||
            token.threadId !== context.threadId ||
            token.turnId !== context.turnId ||
            token.provider !== input.provider
          ) {
            throw new Error("This provider result token is unavailable or belongs to another canvas turn");
          }
          // Tokens are deliberately single-use, including on a failed download.
          this.agentSearchResults.delete(input.resultToken);
          const downloaded = await this.downloadProviderAsset(token.result);
          const stagingId = randomUUID();
          const staged = await this.assets.stageAsset(context.projectId, stagingId, {
            data: downloaded.bytes,
            originalFilename: downloaded.originalFilename,
            mimeType: downloaded.mimeType,
            ...downloaded.dimensions,
            source: downloaded.source,
          });
          this.stagedGeneratedAssets.set(
            this.generatedAssetKey(context.projectId, staged.record.id),
            {
              projectId: context.projectId,
              stagingId,
              threadId: context.threadId,
              turnId: context.turnId,
              record: staged.record,
            },
          );
          return asJson({
            assetId: staged.record.id,
            mimeType: staged.record.mimeType,
            width: staged.record.width,
            height: staged.record.height,
            attribution: staged.record.source.attribution,
            staged: true,
          });
        },
        generateImage: async (input, context) => {
          const project = await this.projects.openProject(context.projectId);
          const readableAssetIds = new Set(
            context.sanitizedContext.assets
              .map((asset) => asset.id)
              .filter((id): id is string => typeof id === "string"),
          );
          const requestedIds = [...new Set([
            ...input.referenceAssetIds,
            ...(input.variationOfAssetId ? [input.variationOfAssetId] : []),
          ])];
          for (const assetId of requestedIds) {
            if (!readableAssetIds.has(assetId)) {
              throw new Error(`Reference asset ${assetId} is outside the captured canvas scope`);
            }
          }
          const referenceAssets = requestedIds.map((assetId) => {
            const asset = project.snapshot.assets[assetId];
            if (!asset || !asset.mimeType.startsWith("image/")) {
              throw new Error(`Reference asset ${assetId} is not an available project image`);
            }
            return asset;
          });
          const generated = await this.imageGenerator.generate({
            projectId: context.projectId,
            projectDirectory: this.projects.projectDirectory(context.projectId),
            prompt: input.prompt,
            referenceAssets,
          });
          this.stagedGeneratedAssets.set(
            this.generatedAssetKey(context.projectId, generated.record.id),
            {
              projectId: context.projectId,
              stagingId: generated.stagingId,
              threadId: context.threadId,
              turnId: context.turnId,
              record: generated.record,
            },
          );
          return asJson({
            assetId: generated.record.id,
            mimeType: generated.record.mimeType,
            width: generated.record.width,
            height: generated.record.height,
            staged: true,
          });
        },
      },
    });
    this.codexClient.subscribe((notification) => {
      if (notification.method === "item/agentMessage/delta") {
        const params = notification.params as Record<string, unknown>;
        const belongsToCanvasTurn = [...this.activeTurns.values()].some(
          (turn) => turn.threadId === params.threadId && turn.turnId === params.turnId,
        );
        if (belongsToCanvasTurn && typeof params.delta === "string") {
          this.send("agent:event", { type: "delta", text: params.delta });
        }
      } else if (notification.method === "account/rateLimits/updated") {
        const percent = rateLimitPercent(notification.params);
        if (percent !== undefined) {
          this.lastRateLimitPercent = percent;
          this.send("agent:event", { type: "rate-limit", percent });
        }
      }
    });
    this.renderService.onJob((snapshot) => {
      const dto = this.renderDto(snapshot);
      if (dto) this.send("renders:update", dto);
    });
  }

  async initialize(): Promise<void> {
    await this.projects.initialize();
    await this.renderService.initialize();
    await mkdir(join(this.projects.rootDirectory, ".runtime"), { recursive: true, mode: 0o700 });
    this.runtimeSource = await readFile(resolveHyperframesRuntimeSource());
    for (const project of await this.projects.listProjects()) {
      const temporaryProposals = join(this.projects.projectDirectory(project.projectId), "tmp", "proposals");
      await rm(temporaryProposals, { recursive: true, force: true }).catch(() => undefined);
      await mkdir(temporaryProposals, { recursive: true, mode: 0o700 });
    }
  }

  registerIpc(): void {
    this.handle("system:preflight", async (_event, payload) => {
      EmptyRequestSchema.parse(payload);
      return {
        platform: process.platform,
        arch: process.arch,
        ffmpeg: await this.canExecute(FFMPEG_PATH),
        ffprobe: await this.canExecute(FFPROBE_PATH),
        browser: await this.canExecute(PRODUCER_HEADLESS_SHELL_PATH),
        codex: true,
      };
    });
    this.handle("system:revealLogs", async (_event, payload) => {
      EmptyRequestSchema.parse(payload);
      await mkdir(join(this.appDataDirectory, "logs"), { recursive: true, mode: 0o700 });
      const error = await shell.openPath(join(this.appDataDirectory, "logs"));
      if (error) throw new Error(`Could not reveal local logs: ${error}`);
    });
    this.handle("system:setPresentationMode", async (_event, payload) => {
      const { enabled } = PresentationModePayloadSchema.parse(payload);
      this.window.setFullScreen(enabled);
    });
    this.handle("cli:updateEditorContext", async (_event, payload) => {
      this.cliEditorContext = CliEditorContextSchema.parse(payload);
    });
    this.handle("cli:renderer-ready", async (_event, payload) => {
      EmptyRequestSchema.parse(payload);
      this.cliRendererReady = true;
      for (const resolveReady of this.cliRendererReadyWaiters) resolveReady();
      this.cliRendererReadyWaiters.clear();
    });
    this.handle("cli:flush-ready", async (_event, payload) => {
      const result = CliFlushReadySchema.parse(payload);
      const pending = this.pendingCliFlushes.get(result.requestId);
      if (!pending) throw new Error("Rejected an unexpected CLI flush acknowledgement");
      clearTimeout(pending.timeout);
      this.pendingCliFlushes.delete(result.requestId);
      if (!result.ok) {
        pending.reject(new Error(result.error ?? "The renderer could not save before the CLI action"));
        return;
      }
      if (!result.context) {
        pending.reject(new Error("The renderer did not provide its current canvas context"));
        return;
      }
      this.cliEditorContext = result.context;
      pending.resolve(result.context);
    });

    this.handle("projects:list", async () => (await this.projects.listProjects()).map((project) => ({
      id: project.projectId,
      name: project.name,
      updatedAt: project.updatedAt,
      versionId: project.headVersionId,
    })));
    this.handle("projects:create", async (_event, payload) => this.openDto(
      await this.projects.createProject(CreateProjectPayloadSchema.parse(payload).name),
    ));
    this.handle("projects:open", async (_event, payload) => {
      const { projectId } = ProjectIdPayloadSchema.parse(payload);
      const result = await this.projects.openProject(projectId);
      this.attachThread(result.snapshot);
      return this.openDto(result);
    });
    this.handle("projects:commit", async (_event, payload) => this.commit(CommitProjectPayloadSchema.parse(payload)));
    this.handle("projects:history", async (_event, payload) => {
      const { projectId } = ProjectIdPayloadSchema.parse(payload);
      const project = await this.projects.openProject(projectId);
      return (await this.projects.listHistory(projectId)).map((version) => ({
        id: projectId,
        name: version.commitReason,
        updatedAt: version.updatedAt,
        versionId: version.versionId,
      }));
    });
    this.handle("projects:restore", async (_event, payload) => {
      const { projectId, versionId } = RestoreProjectPayloadSchema.parse(payload);
      this.assertNoStagedProposal(projectId, "restore history");
      return this.openDto(await this.projects.restoreProject(projectId, versionId));
    });
    this.handle("projects:reveal", async (_event, payload) => {
      const { projectId } = ProjectIdPayloadSchema.parse(payload);
      await this.projects.openProject(projectId);
      shell.showItemInFolder(join(this.projects.projectDirectory(projectId), "HEAD"));
    });

    this.handle("assets:importDialog", async (_event, payload) => {
      const { projectId } = ProjectIdPayloadSchema.parse(payload);
      const picked = await dialog.showOpenDialog(this.window, {
        title: "Import project media",
        properties: ["openFile", "multiSelections"],
        filters: [{ name: "Images, video, and audio", extensions: [...MEDIA_EXTENSIONS].map((value) => value.slice(1)) }],
      });
      if (picked.canceled || picked.filePaths.length === 0) return this.openDto(await this.projects.openProject(projectId));
      return this.importPaths(projectId, picked.filePaths);
    });
    this.handle("assets:importDropped", async (_event, payload) => {
      const { projectId, paths } = ImportDroppedPayloadSchema.parse(payload);
      return this.importPaths(projectId, paths);
    });
    this.handle("assets:search", async (_event, payload) => {
      const input = SearchAssetsPayloadSchema.parse(payload);
      return this.searchAssets(input.provider, input.query, 1, 30);
    });
    this.handle("assets:insertRemote", async (_event, payload) => this.insertRemote(InsertRemotePayloadSchema.parse(payload)));
    this.handle("assets:status", async (_event, payload) => {
      const { projectId } = ProjectIdPayloadSchema.parse(payload);
      const project = await this.projects.openProject(projectId);
      return Promise.all(Object.values(project.snapshot.assets).map(async (asset) => ({
        assetId: asset.id,
        available: await this.assets.hasAsset(projectId, asset).catch(() => false),
      })));
    });
    this.handle("assets:reveal", async (_event, payload) => {
      const { projectId, assetId } = AssetIdPayloadSchema.parse(payload);
      const project = await this.projects.openProject(projectId);
      const asset = project.snapshot.assets[assetId];
      if (!asset) throw new Error("Asset not found");
      try {
        shell.showItemInFolder(await this.assets.resolveAssetPath(projectId, asset));
      } catch {
        await shell.openPath(join(this.projects.projectDirectory(projectId), "assets", "sha256"));
      }
    });
    this.handle("assets:repair", async (_event, payload) => {
      const { projectId, assetId } = AssetIdPayloadSchema.parse(payload);
      const project = await this.projects.openProject(projectId);
      const asset = project.snapshot.assets[assetId];
      if (!asset) throw new Error("Asset not found");
      const picked = await dialog.showOpenDialog(this.window, {
        title: `Repair ${asset.originalFilename}`,
        message: "Choose the original file. It must match the immutable asset hash.",
        properties: ["openFile"],
      });
      if (picked.canceled || !picked.filePaths[0]) return null;
      const path = picked.filePaths[0];
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_IMPORT_BYTES) {
        throw new Error("Repair source must be a regular file no larger than 100 MB");
      }
      const bytes = await readFile(path);
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (hash !== asset.contentHash) {
        throw new Error("That file does not match the missing asset. Choose the original bytes.");
      }
      const restored = await this.assets.repairAsset(projectId, asset, bytes);
      if (restored.id !== asset.id) throw new Error("Repaired asset identity did not match the project record");
      return this.openDto(project);
    });
    this.handle("assets:getSettings", async (_event, payload) => {
      EmptyRequestSchema.parse(payload);
      return {
        brandfetchConfigured: Boolean(await this.secrets.get(BRANDFETCH_CLIENT_ID_SECRET).catch(() => null)),
        brandfetchApiKeyConfigured: Boolean(await this.secrets.get(BRANDFETCH_API_KEY_SECRET).catch(() => null)),
        pexelsConfigured: Boolean(await this.secrets.get(PEXELS_API_KEY_SECRET).catch(() => null)),
        brightDataConfigured: Boolean(await this.secrets.get(BRIGHTDATA_API_KEY_SECRET).catch(() => null)),
      };
    });
    this.handle("assets:saveSettings", async (_event, payload) => {
      const input = SaveSettingsPayloadSchema.parse(payload);
      await this.saveSecret(BRANDFETCH_CLIENT_ID_SECRET, input.brandfetchClientId);
      await this.saveSecret(BRANDFETCH_API_KEY_SECRET, input.brandfetchApiKey);
      await this.saveSecret(PEXELS_API_KEY_SECRET, input.pexelsApiKey);
      await this.saveSecret(BRIGHTDATA_API_KEY_SECRET, input.brightDataApiKey);
    });

    this.handle("agent:status", async (_event, payload) => {
      EmptyRequestSchema.parse(payload);
      return this.agentStatus();
    });
    this.handle("agent:login", async (_event, payload) => {
      EmptyRequestSchema.parse(payload);
      await this.codexClient.start();
      return this.codexClient.startChatGptLogin();
    });
    this.handle("agent:run", async (_event, payload) => this.startAgent(AgentRunPayloadSchema.parse(payload)));
    this.handle("agent:getProposal", async (_event, payload) => {
      const { projectId } = ProjectIdPayloadSchema.parse(payload);
      await this.projects.openProject(projectId);
      return this.stagedProposal(projectId);
    });
    this.handle("agent:cancel", async (_event, payload) => {
      EmptyRequestSchema.parse(payload);
      await Promise.all([...this.activeTurns.values()].map((turn) => turn.cancel().catch(() => undefined)));
    });
    this.handle("agent:resolveProposal", async (_event, payload) => this.resolveProposal(ResolveProposalPayloadSchema.parse(payload)));

    this.handle("voice:prepare", async (_event, payload) => {
      EmptyRequestSchema.parse(payload);
      await this.voiceService.prepare();
    });
    this.handle("voice:transcribe", async (_event, payload) => {
      const input = VoiceAudioPayloadSchema.parse(payload);
      return { text: await this.voiceService.transcribe(input.samples, input.sampleRate) };
    });
    this.handle("voice:cancel", async (_event, payload) => {
      EmptyRequestSchema.parse(payload);
      this.voiceService.cancel();
    });

    this.handle("compositions:create", async (_event, payload) => this.createComposition(CreateCompositionPayloadSchema.parse(payload)));
    this.handle("compositions:update", async (_event, payload) => {
      const input = UpdateCompositionPayloadSchema.parse(payload);
      this.assertNoStagedProposal(input.projectId, "edit a composition");
      assertEvenCompositionDimensions(input.composition.width, input.composition.height);
      const current = await this.projects.openProject(input.projectId);
      if (current.snapshot.versionId !== input.baseVersionId) throw new Error("The project changed before the composition could be saved");
      const snapshot = ProjectSnapshotV1Schema.parse(structuredClone(current.snapshot));
      snapshot.compositions[input.composition.id] = input.composition;
      this.applyThreadReference(snapshot);
      this.assertNoStagedProposal(input.projectId, "edit a composition");
      return this.openDto(await this.projects.commitSnapshot(input.projectId, input.baseVersionId, snapshot));
    });
    this.handle("compositions:refresh", async (_event, payload) => this.refreshComposition(RefreshCompositionPayloadSchema.parse(payload)));
    this.handle("compositions:preview", async (_event, payload) => this.preview(PreviewCompositionPayloadSchema.parse(payload)));

    this.handle("renders:start", async (_event, payload) => this.startRender(CompositionIdPayloadSchema.parse(payload)));
    this.handle("renders:cancel", async (_event, payload) => {
      await this.renderService.cancel(JobIdPayloadSchema.parse(payload).jobId);
    });
  }

  async shutdown(): Promise<void> {
    this.window.removeListener("enter-full-screen", this.handleEnterFullScreen);
    this.window.removeListener("leave-full-screen", this.handleLeaveFullScreen);
    this.window.webContents.removeListener("did-start-loading", this.handleRendererLoading);
    for (const channel of this.ipcChannels) ipcMain.removeHandler(channel);
    this.ipcChannels.clear();
    for (const pending of this.pendingCliFlushes.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("The app closed before the CLI action completed"));
    }
    this.pendingCliFlushes.clear();
    this.cliRendererReadyWaiters.clear();
    await this.renderService.shutdown();
    await this.voiceService.shutdown();
    for (const staged of this.stagedGeneratedAssets.values()) {
      await this.assets.discardProposalAssets(staged.projectId, staged.stagingId).catch(() => undefined);
    }
    this.stagedGeneratedAssets.clear();
    this.agentSearchResults.clear();
    await this.agentService.stop().catch(() => undefined);
  }

  async handleCliRequest(request: CliRequest): Promise<unknown> {
    switch (request.method) {
      case "status": {
        CliProjectParamsSchema.parse(request.params);
        const active = this.cliEditorContext;
        const proposal = active ? this.stagedProposal(active.projectId) : null;
        return {
          app: "Excalidraw Agent Canvas",
          connected: true,
          activeProject: active ? {
            projectId: active.projectId,
            versionId: active.versionId,
            selectionIds: active.selectionIds,
            activeCompositionId: active.activeCompositionId,
          } : null,
          agentBusy: active ? this.activeTurns.has(active.projectId) : false,
          proposal,
          presentationMode: this.window.isFullScreen(),
        };
      }
      case "projects.list": {
        CliProjectParamsSchema.parse(request.params);
        return (await this.projects.listProjects()).map((project) => ({
          id: project.projectId,
          name: project.name,
          updatedAt: project.updatedAt,
          versionId: project.headVersionId,
        }));
      }
      case "projects.create": {
        const { name } = CliCreateProjectParamsSchema.parse(request.params);
        await this.flushRendererIfActive();
        const result = await this.projects.createProject(name);
        const dto = await this.openDto(result);
        await this.waitForCliRendererReady();
        this.send("cli:project-update", { kind: "open", project: dto });
        this.window.show();
        this.window.focus();
        return {
          projectId: dto.snapshot.projectId,
          versionId: dto.snapshot.versionId,
          name: dto.snapshot.name,
        };
      }
      case "projects.open": {
        const { projectId } = CliProjectParamsSchema.required({ projectId: true }).parse(request.params);
        await this.flushRendererIfActive();
        const result = await this.projects.openProject(projectId);
        this.attachThread(result.snapshot);
        const dto = await this.openDto(result);
        await this.waitForCliRendererReady();
        this.send("cli:project-update", { kind: "open", project: dto });
        this.window.show();
        this.window.focus();
        return { projectId, versionId: dto.snapshot.versionId, name: dto.snapshot.name };
      }
      case "assets.import": {
        const input = CliImportAssetsParamsSchema.parse(request.params);
        const projectId = this.resolveCliProjectId(input.projectId);
        this.assertNoStagedProposal(projectId, "import assets");
        await this.flushRendererIfActive(projectId);
        const before = await this.projects.openProject(projectId);
        const result = await this.importPaths(projectId, input.paths);
        const previousElementIds = new Set(before.snapshot.elements.map((element) => element.id));
        const importedElements = result.snapshot.elements
          .filter((element) => !previousElementIds.has(element.id))
          .map((element) => {
            const assetId = customAssetId(element);
            const posterAssetId = customPosterAssetId(element);
            const mediaAssetId = element.customData && typeof element.customData.mediaAssetId === "string"
              ? element.customData.mediaAssetId
              : undefined;
            return {
              id: element.id,
              type: element.type,
              x: element.x,
              y: element.y,
              width: element.width,
              height: element.height,
              ...(typeof element.fileId === "string" ? { fileId: element.fileId } : {}),
              ...(assetId ? { assetId } : {}),
              ...(posterAssetId ? { posterAssetId } : {}),
              ...(mediaAssetId ? { mediaAssetId } : {}),
            };
          });
        const importedAssetIds = new Set<string>();
        for (const element of importedElements) {
          if (element.fileId && result.snapshot.assets[element.fileId]) importedAssetIds.add(element.fileId);
          if (element.assetId) importedAssetIds.add(element.assetId);
          if (element.posterAssetId) importedAssetIds.add(element.posterAssetId);
          if (element.mediaAssetId) importedAssetIds.add(element.mediaAssetId);
        }
        for (const assetId of [...importedAssetIds]) {
          const proxyAssetId = result.snapshot.assets[assetId]?.proxyAssetId;
          if (proxyAssetId) importedAssetIds.add(proxyAssetId);
        }
        const importedAssets = [...importedAssetIds]
          .map((assetId) => result.snapshot.assets[assetId])
          .filter((asset): asset is AssetRecord => Boolean(asset))
          .map((asset) => ({
            id: asset.id,
            originalFilename: asset.originalFilename,
            mimeType: asset.mimeType,
            source: asset.source,
          }));
        if (this.cliEditorContext?.projectId === projectId) {
          this.send("cli:project-update", { kind: "project-mutated", project: result });
        }
        return {
          projectId,
          versionId: result.snapshot.versionId,
          importedAssets,
          importedElements,
          elementsAdded: importedElements.length,
        };
      }
      case "canvas.context": {
        return this.cliContext(CliContextParamsSchema.parse(request.params));
      }
      case "agent.prompt": {
        return this.runCliPrompt(CliPromptParamsSchema.parse(request.params));
      }
      case "agent.cancel": {
        const { projectId } = CliProjectParamsSchema.parse(request.params);
        const resolvedProjectId = this.resolveCliProjectId(projectId);
        const turn = this.activeTurns.get(resolvedProjectId);
        if (turn) await turn.cancel();
        return { cancelled: Boolean(turn), projectId: resolvedProjectId };
      }
      case "proposal.get": {
        const { projectId } = CliProjectParamsSchema.parse(request.params);
        const resolvedProjectId = this.resolveCliProjectId(projectId);
        return this.stagedProposal(resolvedProjectId);
      }
      case "proposal.stage": {
        return this.stageCliProposal(CliStageProposalParamsSchema.parse(request.params));
      }
      case "proposal.resolve": {
        const input = CliResolveProposalParamsSchema.parse(request.params);
        const projectId = this.resolveCliProjectId(input.projectId);
        const proposal = input.proposalId
          ? this.proposals.get(input.proposalId)
          : this.stagedProposal(projectId);
        if (!proposal || proposal.projectId !== projectId) throw new Error("No staged proposal is available for this project");
        const result = await this.resolveProposal({ projectId, proposalId: proposal.id, accept: input.accept });
        this.send("cli:proposal-resolved", { proposalId: proposal.id, accepted: input.accept });
        if (result) this.send("cli:project-update", { kind: "proposal-accepted", project: result });
        return {
          proposalId: proposal.id,
          accepted: input.accept,
          versionId: result?.snapshot.versionId,
        };
      }
      case "compositions.list": {
        const input = CliContextParamsSchema.parse(request.params);
        const context = await this.cliContext(input) as { compositions: CompositionV1[] };
        return context.compositions.map((composition) => ({
          id: composition.id,
          name: composition.name,
          width: composition.width,
          height: composition.height,
          fps: composition.fps,
          durationMs: composition.durationMs,
          layers: composition.layers.length,
        }));
      }
      case "presentation.set": {
        const { enabled } = CliPresentationParamsSchema.parse(request.params);
        this.window.setFullScreen(enabled);
        if (enabled) {
          this.window.show();
          this.window.focus();
        }
        return { enabled };
      }
    }
  }

  private resolveCliProjectId(projectId?: string): string {
    const resolved = projectId ?? this.cliEditorContext?.projectId;
    if (!resolved) throw new Error("No project is active; pass --project or open a project in the app");
    return resolved;
  }

  private async waitForCliRendererReady(): Promise<void> {
    if (this.cliRendererReady || this.window.isDestroyed()) return;
    await new Promise<void>((resolveReady, rejectReady) => {
      const timeout = setTimeout(() => {
        this.cliRendererReadyWaiters.delete(onReady);
        rejectReady(new Error("The app window did not become ready for the CLI project update"));
      }, 10_000);
      const onReady = () => {
        clearTimeout(timeout);
        resolveReady();
      };
      this.cliRendererReadyWaiters.add(onReady);
    });
  }

  private stagedProposal(projectId: string): AgentProposalV1 | null {
    return [...this.proposals.values()].find(
      (proposal) => proposal.projectId === projectId && proposal.status === "staged",
    ) ?? null;
  }

  private assertNoStagedProposal(projectId: string, action = "change the project"): void {
    if (this.stagedProposal(projectId)) {
      throw new Error(`Accept or reject the staged proposal before trying to ${action}`);
    }
  }

  private async flushRendererIfActive(projectId?: string): Promise<CliEditorContext | null> {
    const current = this.cliEditorContext;
    if (!current || (projectId && current.projectId !== projectId) || this.window.isDestroyed()) return current;
    const requestId = randomUUID();
    const completion = new Promise<CliEditorContext>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingCliFlushes.delete(requestId);
        reject(new Error("The app did not finish saving the active canvas for the CLI action"));
      }, 10_000);
      this.pendingCliFlushes.set(requestId, { resolve, reject, timeout });
    });
    this.send("cli:flush-request", { requestId });
    return completion;
  }

  private async cliContext(input: { projectId?: string; scope: "selection" | "full-canvas" }): Promise<unknown> {
    const projectId = this.resolveCliProjectId(input.projectId);
    await this.flushRendererIfActive(projectId);
    const project = await this.projects.openProject(projectId);
    const editor = this.cliEditorContext?.projectId === projectId
      ? this.cliEditorContext
      : null;
    const zoom = project.snapshot.appState.zoom?.value ?? 1;
    const viewport = editor?.viewport ?? {
      x: -(project.snapshot.appState.scrollX ?? 0),
      y: -(project.snapshot.appState.scrollY ?? 0),
      width: 1440 / zoom,
      height: 900 / zoom,
      zoom,
    };
    const liveElements = project.snapshot.elements.filter((element) => !element.isDeleted);
    const selectionIds = editor?.versionId === project.snapshot.versionId ? editor.selectionIds : [];
    const selection = new Set(selectionIds);
    const elements = input.scope === "full-canvas"
      ? liveElements
      : liveElements.filter((element) => selection.has(element.id));
    const activeComposition = editor?.activeCompositionId
      ? project.snapshot.compositions[editor.activeCompositionId]
      : undefined;
    const mayReadComposition = input.scope === "full-canvas" || selectionIds.length > 0;
    const compositions = input.scope === "full-canvas"
      ? Object.values(project.snapshot.compositions)
      : mayReadComposition && activeComposition ? [activeComposition] : [];
    const referencedAssetIds = new Set<string>();
    for (const element of elements) {
      const assetId = customAssetId(element);
      const posterId = customPosterAssetId(element);
      if (assetId) referencedAssetIds.add(assetId);
      if (posterId) referencedAssetIds.add(posterId);
      if (typeof element.fileId === "string") referencedAssetIds.add(element.fileId);
    }
    for (const composition of compositions) {
      for (const layer of composition.layers) {
        if (layer.assetId) referencedAssetIds.add(layer.assetId);
      }
    }
    return {
      project: {
        id: project.snapshot.projectId,
        name: project.snapshot.name,
        versionId: project.snapshot.versionId,
        updatedAt: project.snapshot.updatedAt,
      },
      scope: input.scope,
      selectionIds,
      viewport,
      elements,
      assets: Object.values(project.snapshot.assets)
        .filter((asset) => input.scope === "full-canvas" || referencedAssetIds.has(asset.id))
        .map((asset) => ({
        id: asset.id,
        mimeType: asset.mimeType,
        width: asset.width,
        height: asset.height,
        durationMs: asset.durationMs,
        originalFilename: asset.originalFilename,
        source: asset.source,
        })),
      compositions,
      activeCompositionId: mayReadComposition ? activeComposition?.id : undefined,
      proposal: this.stagedProposal(projectId),
    };
  }

  private async runCliPrompt(input: {
    projectId?: string;
    scope: "selection" | "full-canvas";
    prompt: string;
    wait: boolean;
  }): Promise<unknown> {
    const context = await this.cliContext(input) as {
      project: { id: string; versionId: string };
      selectionIds: string[];
      viewport: { x: number; y: number; width: number; height: number; zoom: number };
      elements: ExcalidrawElement[];
      activeCompositionId?: string;
    };
    if (this.stagedProposal(context.project.id)) {
      throw new Error("Accept or reject the current staged proposal before starting another turn");
    }
    await this.startAgent({
      projectId: context.project.id,
      baseVersionId: context.project.versionId,
      prompt: input.prompt,
      scope: input.scope === "full-canvas" ? "fullCanvas" : "selection",
      selectionIds: context.selectionIds,
      viewport: context.viewport,
      elements: context.elements,
      activeCompositionId: context.activeCompositionId,
    });
    const handle = this.activeTurns.get(context.project.id);
    if (!handle) throw new Error("The canvas agent did not start");
    if (!input.wait) return { projectId: context.project.id, turnId: handle.turnId, status: "running" };
    const result = await handle.completion;
    return completedCliPromptResult(result, this.stagedProposal(context.project.id));
  }

  private async stageCliProposal(input: {
    projectId?: string;
    scope: "selection" | "full-canvas";
    baseVersionId: string;
    summary: string;
    operations: CanvasOperation[];
  }): Promise<AgentProposalV1> {
    const context = await this.cliContext(input) as {
      project: { id: string; versionId: string };
      selectionIds: string[];
      viewport: { x: number; y: number; width: number; height: number };
      activeCompositionId?: string;
    };
    if (context.project.versionId !== input.baseVersionId) {
      throw new Error("The project changed after the CLI agent read it; fetch context again before staging");
    }
    if (this.stagedProposal(context.project.id)) throw new Error("This project already has a staged proposal");
    const project = await this.projects.openProject(context.project.id);
    const mayUseComposition = input.scope === "full-canvas" || context.selectionIds.length > 0;
    const proposal = AgentProposalV1Schema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: randomUUID(),
      projectId: context.project.id,
      baseVersionId: input.baseVersionId,
      scope: {
        mode: input.scope,
        selectedElementIds: context.selectionIds,
        compositionIds: mayUseComposition && context.activeCompositionId ? [context.activeCompositionId] : [],
        viewport: context.viewport,
      },
      operations: input.operations,
      stagedAssetIds: [],
      summary: input.summary,
      status: "staged",
      createdAt: new Date().toISOString(),
    });
    applyCanvasOperations(project.snapshot, proposal);
    this.proposals.set(proposal.id, proposal);
    this.send("agent:event", { type: "proposal", proposal, files: [] });
    this.window.show();
    this.window.focus();
    return proposal;
  }

  async assetResponse(request: Request): Promise<Response> {
    try {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      const url = new URL(request.url);
      if (url.hostname !== "asset") return new Response("Not found", { status: 404 });
      const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (segments.length !== 2) return new Response("Not found", { status: 404 });
      const [projectId, assetId] = segments as [string, string];
      const project = await this.projects.openProject(projectId);
      const record = project.snapshot.assets[assetId];
      if (!record) return new Response("Not found", { status: 404 });
      const bytes = await this.assets.readAsset(projectId, record);
      return new Response(Uint8Array.from(bytes), {
        status: 200,
        headers: {
          "Content-Type": record.mimeType,
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": "private, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "cross-origin",
          "Access-Control-Allow-Origin": "*",
        },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  }

  previewResponse(request: Request): Response {
    try {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      const url = new URL(request.url);
      if (url.hostname !== "artifact") return new Response("Not found", { status: 404 });
      const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (segments.length < 4 || segments.length > 5) return new Response("Not found", { status: 404 });
      const [projectId, compositionId, artifactId] = segments as [string, string, string];
      const entry = this.previews.get(artifactId);
      if (!entry || entry.projectId !== projectId || entry.compositionId !== compositionId) {
        return new Response("Not found", { status: 404 });
      }
      const requestedFile = segments.slice(3).join("/");
      if (requestedFile === "manifest.json") {
        return new Response(JSON.stringify(entry.artifact.manifest), {
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        });
      }
      if (requestedFile === entry.artifact.manifest.runtimeScriptPath) {
        if (!this.runtimeSource) return new Response("Runtime unavailable", { status: 503 });
        return new Response(Uint8Array.from(this.runtimeSource), {
          headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        });
      }
      if (requestedFile !== "index.html") return new Response("Not found", { status: 404 });
      return new Response(entry.artifact.html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; img-src eac-asset: data:; media-src eac-asset: data:; style-src 'unsafe-inline'; script-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  }

  private handle(channel: string, handler: (event: IpcMainInvokeEvent, payload: unknown) => unknown | Promise<unknown>): void {
    ipcMain.removeHandler(channel);
    this.ipcChannels.add(channel);
    ipcMain.handle(channel, async (event, payload) => {
      this.assertTrustedSender(event);
      return handler(event, payload);
    });
  }

  private readonly handleEnterFullScreen = (): void => {
    this.send("system:presentation-mode-changed", true);
  };

  private readonly handleLeaveFullScreen = (): void => {
    this.send("system:presentation-mode-changed", false);
  };

  private readonly handleRendererLoading = (): void => {
    this.cliRendererReady = false;
    this.cliEditorContext = null;
  };

  private assertTrustedSender(event: IpcMainInvokeEvent): void {
    if (this.window.isDestroyed() || event.sender !== this.window.webContents || event.senderFrame !== this.window.webContents.mainFrame) {
      throw new Error("Rejected IPC from an untrusted frame");
    }
    const url = new URL(event.senderFrame.url);
    const trustedDev = process.env.ELECTRON_RENDERER_URL && url.origin === new URL(process.env.ELECTRON_RENDERER_URL).origin;
    const trustedApp = url.protocol === "eac-app:" && url.hostname === "app" && url.pathname === "/index.html";
    if (!trustedApp && !trustedDev) throw new Error("Rejected IPC from an untrusted origin");
  }

  private send(channel: string, value: unknown): void {
    if (!this.window.isDestroyed()) this.window.webContents.send(channel, value);
  }

  private async openDto(result: { snapshot: ProjectSnapshotV1; recovered: boolean; recoveryMessage?: string }): Promise<OpenProjectDto> {
    const files = await this.hydrateFiles(result.snapshot);
    return {
      snapshot: result.snapshot,
      files,
      ...(result.recovered ? { recoveredFromVersionId: result.snapshot.versionId } : {}),
    };
  }

  private async hydrateFiles(snapshot: ProjectSnapshotV1): Promise<BinaryFileDto[]> {
    const files = new Map<string, BinaryFileDto>();
    for (const element of snapshot.elements) {
      if (element.isDeleted || element.type !== "image") continue;
      const fileId = typeof element.fileId === "string" ? element.fileId : customAssetId(element);
      const assetId = customPosterAssetId(element) ?? customAssetId(element) ??
        (fileId && snapshot.assets[fileId] ? fileId : undefined);
      if (!fileId || !assetId || files.has(fileId)) continue;
      const asset = snapshot.assets[assetId];
      if (!asset || !asset.mimeType.startsWith("image/")) continue;
      try {
        files.set(fileId, {
          id: fileId,
          dataURL: await this.assets.toDataUrl(snapshot.projectId, asset),
          mimeType: asset.mimeType,
          created: Date.parse(asset.createdAt),
          lastRetrieved: Date.now(),
        });
      } catch {
        // The renderer intentionally keeps the element so its missing-file UI remains visible.
      }
    }
    return [...files.values()];
  }

  private async commit(input: ReturnType<typeof CommitProjectPayloadSchema.parse>): Promise<OpenProjectDto> {
    this.assertNoStagedProposal(input.projectId);
    const current = await this.projects.openProject(input.projectId);
    if (current.snapshot.versionId !== input.baseVersionId) throw new Error("The project changed; reload before saving");
    let snapshot: ProjectSnapshotV1;
    if (input.snapshot) {
      snapshot = ProjectSnapshotV1Schema.parse(input.snapshot);
    } else {
      const scene = input.scene!;
      snapshot = ProjectSnapshotV1Schema.parse(structuredClone(current.snapshot));
      snapshot.elements = scene.elements.map((element) => ExcalidrawElementSchema.parse(structuredClone(element)));
      snapshot.appState = SafeAppStateSchema.parse(scene.appState);
      const files = scene.files ?? {};
      for (const element of snapshot.elements) {
        if (element.type !== "image" || element.isDeleted || typeof element.fileId !== "string") continue;
        const existingAssetId = customAssetId(element);
        if (existingAssetId && snapshot.assets[existingAssetId]) continue;
        const file = files[element.fileId];
        if (!file) continue;
        const decoded = decodeDataUrl(file.dataURL);
        const dimensions = requireRasterDimensions(decoded.bytes, decoded.mimeType);
        const asset = await this.assets.importBytes(input.projectId, decoded.bytes, {
          originalFilename: `${element.fileId}.${decoded.mimeType.split("/")[1] ?? "img"}`,
          mimeType: decoded.mimeType,
          ...dimensions,
          source: { provider: "clipboard" },
        });
        snapshot.assets[asset.id] = asset;
        element.customData = { ...(element.customData ?? {}), assetId: asset.id, mediaKind: "image" };
      }
    }
    this.applyThreadReference(snapshot);
    // Re-check after async asset hydration. A proposal may have been staged
    // while this request was yielding; it must still win over an older
    // renderer autosave request.
    this.assertNoStagedProposal(input.projectId);
    return this.openDto(await this.projects.commitSnapshot(input.projectId, input.baseVersionId, snapshot, "direct-edit"));
  }

  private async importPaths(projectId: string, paths: readonly string[]): Promise<OpenProjectDto> {
    this.assertNoStagedProposal(projectId, "import assets");
    const current = await this.projects.openProject(projectId);
    const snapshot = ProjectSnapshotV1Schema.parse(structuredClone(current.snapshot));
    let offset = 0;
    for (const rawPath of paths) {
      const path = resolve(rawPath);
      const extension = extname(path).toLowerCase();
      if (!MEDIA_EXTENSIONS.has(extension)) throw new Error(`Unsupported media file: ${basename(path)}`);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_IMPORT_BYTES) {
        throw new Error(`Media import must be a regular file no larger than 100 MB: ${basename(path)}`);
      }
      const mimeType = mimeForPath(path);
      if (!mimeType) throw new Error(`Unsupported media type: ${basename(path)}`);
      const bytes = await readFile(path);
      const dimensions = mimeType.startsWith("image/") ? requireRasterDimensions(bytes, mimeType) : {};
      let asset: AssetRecord;
      let poster: AssetRecord | undefined;
      if (mimeType.startsWith("image/")) {
        asset = await this.assets.importBytes(projectId, bytes, {
          originalFilename: basename(path),
          mimeType,
          ...dimensions,
          source: { provider: "import" },
        });
      } else {
        const kind = mimeType.startsWith("video/") ? "video" : "audio";
        const metadata = await probeMedia(path, FFPROBE_PATH, kind);
        const temporaryDirectory = join(this.projects.projectDirectory(projectId), "tmp", "imports");
        await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
        const temporaryId = randomUUID();
        const proxyPath = join(temporaryDirectory, `${temporaryId}.${kind === "video" ? "mp4" : "m4a"}`);
        const posterPath = join(temporaryDirectory, `${temporaryId}.poster.jpg`);
        try {
          let proxyMetadata = metadata;
          if (metadata.requiresProxy) {
            await createBrowserSafeProxy(path, proxyPath, kind, FFMPEG_PATH);
            proxyMetadata = await probeMedia(
              proxyPath,
              FFPROBE_PATH,
              kind,
            );
          }
          if (kind === "video") {
            await createVideoPoster(metadata.requiresProxy ? proxyPath : path, posterPath, FFMPEG_PATH);
          }
          asset = await this.assets.importBytes(projectId, bytes, {
            originalFilename: basename(path),
            mimeType,
            durationMs: metadata.durationMs,
            ...(metadata.width ? { width: metadata.width } : {}),
            ...(metadata.height ? { height: metadata.height } : {}),
            source: { provider: "import" },
          });
          if (metadata.requiresProxy) {
            const proxyBytes = await readFile(proxyPath);
            const proxy = await this.assets.importBytes(projectId, proxyBytes, {
              originalFilename: `${basename(path, extname(path))}.proxy.${kind === "video" ? "mp4" : "m4a"}`,
              mimeType: kind === "video" ? "video/mp4" : "audio/mp4",
              durationMs: proxyMetadata.durationMs,
              ...(proxyMetadata.width ? { width: proxyMetadata.width } : {}),
              ...(proxyMetadata.height ? { height: proxyMetadata.height } : {}),
              derivativeOf: asset.id,
              source: { provider: "proxy" },
            });
            snapshot.assets[proxy.id] = proxy;
            asset = AssetRecordSchema.parse({ ...asset, proxyAssetId: proxy.id });
          }
          if (kind === "video") {
            const posterBytes = await readFile(posterPath);
            const posterDimensions = requireRasterDimensions(posterBytes, "image/jpeg");
            poster = await this.assets.importBytes(projectId, posterBytes, {
              originalFilename: `${basename(path, extname(path))}.poster.jpg`,
              mimeType: "image/jpeg",
              ...posterDimensions,
              derivativeOf: asset.id,
              source: { provider: "proxy" },
            });
            snapshot.assets[poster.id] = poster;
          }
        } finally {
          await Promise.all([
            rm(proxyPath, { force: true }),
            rm(posterPath, { force: true }),
          ]).catch(() => undefined);
        }
      }
      snapshot.assets[asset.id] = asset;
      snapshot.elements.push(...createAssetElements(asset, offset, poster));
      offset += 1;
    }
    this.applyThreadReference(snapshot);
    this.assertNoStagedProposal(projectId, "import assets");
    return this.openDto(await this.projects.commitSnapshot(projectId, current.snapshot.versionId, snapshot));
  }

  private async searchAssets(
    provider: "brandfetch" | "pexels" | "brightdata",
    query: string,
    page: number,
    perPage: number,
  ): Promise<ProviderSearchResult[]> {
    if (provider === "brandfetch") {
      // Brandfetch's free Logo API is browser-hotlink-only. Use the server-side
      // Brand API for a bounded number of managed, downloadable raster assets.
      const response = await this.brandfetch.search(query, { limit: Math.min(perPage, 5) });
      const settled = await Promise.allSettled(response.results.map(async (result): Promise<ProviderSearchResult> => {
        const asset = await this.brandfetch.getBrandAsset(result.domain);
        return {
          id: result.id,
          provider,
          title: result.name,
          previewUrl: asset.downloadUrl,
          downloadUrl: asset.downloadUrl,
          sourceUrl: result.sourceUrl,
          attribution: result.attribution.text,
          ...(asset.width ? { width: asset.width } : {}),
          ...(asset.height ? { height: asset.height } : {}),
        };
      }));
      const candidates = settled.flatMap((entry, index) => {
        if (entry.status === "fulfilled") return [entry.value];
        const result = response.results[index];
        console.warn(
          `Skipped Brandfetch result${result ? ` ${result.id}` : ""}: ${errorMessage(entry.reason)}`,
        );
        return [];
      });
      if (response.results.length > 0 && candidates.length === 0) {
        const firstFailure = settled.find(
          (entry): entry is PromiseRejectedResult => entry.status === "rejected",
        );
        throw firstFailure?.reason instanceof Error
          ? firstFailure.reason
          : new Error("Brandfetch returned results, but none could be loaded");
      }
      return this.hydrateSearchPreviews(provider, candidates);
    }
    if (provider === "brightdata") {
      const response = await this.brightdata.searchImages(query, { page, perPage: Math.min(perPage, 12) });
      return response.results.map((result) => ({
        id: result.id,
        provider,
        title: result.title,
        previewUrl: result.previewUrl,
        downloadUrl: result.downloadUrl,
        sourceUrl: result.sourceUrl,
        attribution: result.attribution.text,
      }));
    }
    const response = await this.pexels.searchPhotos(query, { page, perPage });
    return this.hydrateSearchPreviews(provider, response.results.map((result) => ({
      id: result.id,
      provider,
      title: `Photo by ${result.creatorName}`,
      previewUrl: result.previewUrl,
      downloadUrl: result.downloadUrl,
      sourceUrl: result.sourceUrl,
      attribution: result.attribution.text,
      width: result.width,
      height: result.height,
    })));
  }

  private async hydrateSearchPreviews(
    provider: "brandfetch" | "pexels",
    candidates: ProviderSearchResult[],
  ): Promise<ProviderSearchResult[]> {
    const settled = await Promise.allSettled(candidates.map(async (candidate) => ({
      ...candidate,
      previewUrl: await this.remotePreviewDataUrl(provider, candidate.previewUrl),
    })));
    return settled.flatMap((entry, index) => {
      if (entry.status === "fulfilled") return [entry.value];
      const candidate = candidates[index];
      console.warn(
        `Skipped unsafe ${provider} preview${candidate ? ` for result ${candidate.id}` : ""}: ${errorMessage(entry.reason)}`,
      );
      return [];
    });
  }

  private async remotePreviewDataUrl(provider: "brandfetch" | "pexels", value: string): Promise<string> {
    const url = this.providerAssetRequestUrl(provider, value);
    const response = await net.fetch(url.toString(), {
      method: "GET",
      headers: { Accept: "image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1" },
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error(`Provider preview failed with HTTP ${response.status}`);
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > 8 * 1024 * 1024) throw new Error("Provider preview exceeds the 8 MB limit");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1024 * 1024) throw new Error("Provider preview is empty or too large");
    const mimeType = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
    if (!mimeType || !SAFE_RASTER_MIME_TYPES.has(mimeType)) {
      throw new Error("Provider preview is not a safe raster image");
    }
    requireRasterDimensions(bytes, mimeType);
    return `data:${mimeType};base64,${bytes.toString("base64")}`;
  }

  private providerAssetRequestUrl(
    provider: "brandfetch" | "pexels",
    value: string,
  ): URL {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || !REMOTE_HOSTS[provider].has(url.hostname)) {
      throw new Error("Provider returned an asset outside its approved image hosts");
    }
    return url;
  }

  private async insertRemote(input: ReturnType<typeof InsertRemotePayloadSchema.parse>): Promise<OpenProjectDto> {
    this.assertNoStagedProposal(input.projectId, "insert an asset");
    const downloaded = await this.downloadProviderAsset(input.result);
    const { result, bytes, mimeType, dimensions, source, originalFilename } = downloaded;
    const current = await this.projects.openProject(input.projectId);
    const snapshot = ProjectSnapshotV1Schema.parse(structuredClone(current.snapshot));
    const asset = await this.assets.importBytes(input.projectId, bytes, {
      originalFilename,
      mimeType,
      ...dimensions,
      source,
    });
    snapshot.assets[asset.id] = asset;
    snapshot.elements.push(...createAssetElements(asset));
    this.applyThreadReference(snapshot);
    this.assertNoStagedProposal(input.projectId, "insert an asset");
    return this.openDto(await this.projects.commitSnapshot(input.projectId, current.snapshot.versionId, snapshot));
  }

  private async downloadProviderAsset(resultInput: unknown): Promise<{
    result: ProviderSearchResult;
    bytes: Uint8Array;
    mimeType: string;
    dimensions: { width: number; height: number };
    source: AssetSource;
    originalFilename: string;
  }> {
    const result = AssetSearchResultPayloadSchema.parse(resultInput) as ProviderSearchResult;
    if (result.provider === "brightdata") {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z0-9+/=]+)$/iu.exec(result.downloadUrl);
      if (!match?.[1] || !match[2]) throw new Error("Bright Data returned an invalid inline image");
      const bytes = new Uint8Array(Buffer.from(match[2], "base64"));
      if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1024 * 1024) {
        throw new Error("Bright Data image is empty or exceeds the 8 MB limit");
      }
      const sniffedMime = sniffRasterMimeType(bytes);
      if (!sniffedMime || sniffedMime !== match[1]) throw new Error("Bright Data image bytes do not match their declared type");
      return {
        result,
        bytes,
        mimeType: sniffedMime,
        dimensions: requireRasterDimensions(bytes, sniffedMime),
        source: {
          provider: result.provider,
          ...(result.sourceUrl ? { url: result.sourceUrl } : {}),
          ...(result.attribution ? { attribution: result.attribution } : {}),
        },
        originalFilename: `${sanitizeFilename(result.title)}.${sniffedMime.split("/")[1] ?? "jpg"}`,
      };
    }
    const url = this.providerAssetRequestUrl(result.provider, result.downloadUrl);
    const response = await net.fetch(url.toString(), {
      method: "GET",
      headers: { Accept: "image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1" },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`Provider download failed with HTTP ${response.status}`);
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_IMPORT_BYTES) throw new Error("Provider asset exceeds the 100 MB limit");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMPORT_BYTES) throw new Error("Provider asset is empty or too large");
    const headerMime = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
    const sniffedMime = sniffRasterMimeType(bytes);
    if (!sniffedMime) throw new Error("Provider asset is not a supported raster image");
    if (headerMime && SAFE_RASTER_MIME_TYPES.has(headerMime) && headerMime !== sniffedMime) {
      throw new Error("Provider asset bytes do not match the declared image type");
    }
    const mimeType = sniffedMime;
    const decodedDimensions = requireRasterDimensions(bytes, mimeType);
    // Persist decoded dimensions, not provider metadata, so replacement and
    // composition geometry always describe the bytes actually stored.
    const dimensions = decodedDimensions;
    const source: AssetSource = {
      provider: result.provider,
      ...(result.sourceUrl ? { url: result.sourceUrl } : {}),
      ...(result.attribution ? { attribution: result.attribution } : {}),
    };
    return {
      result,
      bytes,
      mimeType,
      dimensions,
      source,
      originalFilename: `${sanitizeFilename(result.title)}.${mimeType.split("/")[1] ?? "jpg"}`,
    };
  }

  private async saveSecret(key: string, value: string | undefined): Promise<void> {
    if (value === undefined) return;
    if (value.trim()) await this.secrets.set(key, value.trim());
    else await this.secrets.delete(key);
  }

  private async agentStatus() {
    try {
      const readiness = await this.agentService.initialize();
      const account = readiness.account.account;
      if (account?.type === "chatgpt") {
        this.imageGenerationAvailable = (
          await this.agentService
            .discoverCapabilities(join(this.projects.rootDirectory, ".runtime"))
            .catch(() => ({ imageGeneration: false }))
        ).imageGeneration;
      }
      return {
        available: true,
        authenticated: account?.type === "chatgpt",
        authMode: account?.type,
        planType: account?.type === "chatgpt" ? account.planType : undefined,
        imageGenerationAvailable: this.imageGenerationAvailable,
        rateLimitPercent: this.lastRateLimitPercent,
        message: account?.type === "chatgpt" ? undefined : "Sign in with ChatGPT to use the canvas agent.",
      };
    } catch (error) {
      return {
        available: false,
        authenticated: false,
        imageGenerationAvailable: false,
        message: errorMessage(error),
      };
    }
  }

  private async startAgent(input: ReturnType<typeof AgentRunPayloadSchema.parse>): Promise<{ turnId: string }> {
    const current = await this.projects.openProject(input.projectId);
    if (current.snapshot.versionId !== input.baseVersionId) throw new Error("The project changed before the agent turn started");
    const currentElements = new Map(
      current.snapshot.elements
        .filter((element) => !element.isDeleted)
        .map((element) => [element.id, element]),
    );
    const selectedElementIds = [...new Set(input.selectionIds)];
    if (
      input.scope === "selection" &&
      selectedElementIds.some((elementId) => !currentElements.has(elementId))
    ) {
      throw new Error("The canvas selection changed before the agent turn started");
    }
    const authoritativeElements = input.scope === "fullCanvas"
      ? [...currentElements.values()]
      : selectedElementIds.flatMap((elementId) => {
          const element = currentElements.get(elementId);
          return element ? [element] : [];
        });
    const mayCaptureComposition = input.scope === "fullCanvas" || selectedElementIds.length > 0;
    const activeComposition = mayCaptureComposition && input.activeCompositionId
      ? current.snapshot.compositions[input.activeCompositionId]
      : undefined;
    if (mayCaptureComposition && input.activeCompositionId && !activeComposition) {
      throw new Error("The active composition is no longer available");
    }
    const contextDirectory = join(this.projects.projectDirectory(input.projectId), "tmp", "jobs", "agent-context");
    await mkdir(contextDirectory, { recursive: true, mode: 0o700 });
    this.imageGenerationAvailable = (await this.agentService.discoverCapabilities(contextDirectory).catch(() => ({ imageGeneration: false }))).imageGeneration;
    this.send("agent:event", { type: "started", projectId: input.projectId });
    this.send("agent:event", { type: "status", message: "Codex is reviewing the captured canvas scope…" });
    const handle = await this.agentService.startTurn({
      prompt: input.prompt,
      contextDirectory,
      scope: input.scope === "fullCanvas" ? "full-canvas" : "selection",
      scene: {
        projectId: input.projectId,
        baseVersionId: input.baseVersionId,
        viewport: {
          x: input.viewport.x,
          y: input.viewport.y,
          width: input.viewport.width,
          height: input.viewport.height,
        },
        selectedElementIds,
        elements: authoritativeElements,
        assets: current.snapshot.assets,
        activeComposition,
      },
    });
    this.activeTurns.set(input.projectId, handle);
    void handle.completion.then((result) => {
      this.send("agent:event", { type: "completed", threadId: result.threadId });
    }).catch((error) => {
      this.send("agent:event", { type: "error", message: errorMessage(error) });
    }).finally(() => {
      this.activeTurns.delete(input.projectId);
      this.discardAgentSearchResults(input.projectId, handle.threadId, handle.turnId);
    });
    return { turnId: handle.turnId };
  }

  private async resolveProposal(input: ReturnType<typeof ResolveProposalPayloadSchema.parse>): Promise<OpenProjectDto | null> {
    const proposal = this.proposals.get(input.proposalId);
    if (!proposal || proposal.projectId !== input.projectId || proposal.status !== "staged") {
      throw new Error("This proposal is no longer available");
    }
    if (this.resolvingProposals.has(proposal.id)) throw new Error("This proposal is already being resolved");
    this.resolvingProposals.add(proposal.id);
    try {
      if (!input.accept) {
        this.proposals.delete(proposal.id);
        await this.discardProposalGeneratedAssets(proposal);
        return null;
      }
      const current = await this.projects.openProject(input.projectId);
      if (current.snapshot.versionId !== proposal.baseVersionId) {
        this.proposals.delete(proposal.id);
        await this.discardProposalGeneratedAssets(proposal);
        throw new Error("The canvas changed after this proposal was created; regenerate it before accepting");
      }
      const next = acceptAgentProposal(current.snapshot, proposal);
      const proposalStagingIds = new Set<string>();
      for (const assetId of proposal.stagedAssetIds) {
        const staged = this.stagedGeneratedAssets.get(this.generatedAssetKey(input.projectId, assetId));
        if (staged) proposalStagingIds.add(staged.stagingId);
        if (next.assets[assetId]) continue;
        if (!staged) throw new Error(`Staged asset ${assetId} is no longer available`);
        const promoted = await this.assets.promoteStagedAsset(input.projectId, staged.record);
        next.assets[promoted.id] = promoted;
      }
      this.applyThreadReference(next);
      const committed = await this.projects.commitSnapshot(input.projectId, proposal.baseVersionId, next, "agent-accept");
      this.proposals.delete(proposal.id);
      for (const stagingId of proposalStagingIds) {
        await this.assets.discardProposalAssets(input.projectId, stagingId).catch(() => undefined);
      }
      for (const assetId of proposal.stagedAssetIds) {
        this.stagedGeneratedAssets.delete(this.generatedAssetKey(input.projectId, assetId));
      }
      return this.openDto(committed);
    } finally {
      this.resolvingProposals.delete(proposal.id);
    }
  }

  private async createComposition(input: ReturnType<typeof CreateCompositionPayloadSchema.parse>): Promise<OpenProjectDto> {
    this.assertNoStagedProposal(input.projectId, "create a composition");
    assertEvenCompositionDimensions(input.width, input.height);
    const current = await this.projects.openProject(input.projectId);
    if (current.snapshot.versionId !== input.baseVersionId) throw new Error("The project changed before composition creation");
    const ids = new Set(input.sourceElements.map((element) => element.id));
    const elements = current.snapshot.elements.filter((element) => ids.has(element.id) && !element.isDeleted);
    if (elements.length === 0) throw new Error("The selected source elements are no longer available");
    const bounds = this.bounds(elements);
    const scale = Math.min((input.width * 0.9) / Math.max(1, bounds.width), (input.height * 0.9) / Math.max(1, bounds.height));
    const offsetX = (input.width - bounds.width * scale) / 2;
    const offsetY = (input.height - bounds.height * scale) / 2;
    const snapshot = ProjectSnapshotV1Schema.parse(structuredClone(current.snapshot));
    const compositionId = randomUUID();
    const layers: LayerV1[] = [];
    const sourceBindings: CompositionV1["sourceBindings"] = [];
    for (const [index, element] of elements.entries()) {
      const layerId = randomUUID();
      const knownAssetId = customAssetId(element) ?? (typeof element.fileId === "string" && snapshot.assets[element.fileId] ? element.fileId : undefined);
      let assetId = knownAssetId;
      let type: LayerV1["type"] = element.type === "text" ? "text" : "rendered-canvas";
      if (assetId) {
        const sourceAsset = snapshot.assets[assetId];
        if (sourceAsset?.proxyAssetId) assetId = sourceAsset.proxyAssetId;
        const mime = snapshot.assets[assetId]?.mimeType ?? "";
        type = mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "image";
      } else if (type === "rendered-canvas") {
        const bytes = shapeSvg(element);
        const proxy = await this.assets.importBytes(input.projectId, bytes, {
          originalFilename: `${element.id}.svg`,
          mimeType: "image/svg+xml",
          width: Math.max(1, Math.ceil(element.width)),
          height: Math.max(1, Math.ceil(element.height)),
          source: { provider: "proxy" },
        });
        snapshot.assets[proxy.id] = proxy;
        assetId = proxy.id;
      }
      const layer = {
        schemaVersion: SCHEMA_VERSION,
        id: layerId,
        name: sourceElementName(element),
        type,
        ...(assetId ? { assetId } : {}),
        sourceElementIds: [element.id],
        zIndex: index,
        startMs: 0,
        durationMs: input.durationMs,
        sourceInMs: 0,
        playbackRate: 1,
        baseTransform: {
          x: offsetX + (element.x - bounds.x) * scale,
          y: offsetY + (element.y - bounds.y) * scale,
          width: element.width * scale,
          height: element.height * scale,
          ...scaleForElement(element),
          rotation: element.angle * (180 / Math.PI),
          opacity: (typeof element.opacity === "number" ? element.opacity : 100) / 100,
        },
        keyframes: [],
        transitions: [],
        ...(type === "text" && typeof element.text === "string" ? { text: element.text } : {}),
        ...(type === "text" ? { textStyle: textStyleForElement(element, scale) } : {}),
        ...(["video", "audio"].includes(type) ? { audio: { gain: 1, muted: type === "video" } } : {}),
      } satisfies LayerV1;
      layers.push(layer);
      sourceBindings.push({ sourceElementId: element.id, sourceVersionId: current.snapshot.versionId, layerId });
    }
    const now = new Date().toISOString();
    const composition = CompositionV1Schema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: compositionId,
      name: input.name,
      width: input.width,
      height: input.height,
      fps: input.fps,
      durationMs: input.durationMs,
      background: "#111318",
      runtimeId: "hyperframes",
      sourceBindings,
      layers,
      acceptedPromptHistory: [],
      createdAt: now,
      updatedAt: now,
    });
    snapshot.compositions[composition.id] = composition;
    this.applyThreadReference(snapshot);
    this.assertNoStagedProposal(input.projectId, "create a composition");
    return this.openDto(await this.projects.commitSnapshot(input.projectId, input.baseVersionId, snapshot));
  }

  private async refreshComposition(input: ReturnType<typeof RefreshCompositionPayloadSchema.parse>): Promise<AgentProposalV1> {
    const current = await this.projects.openProject(input.projectId);
    if (current.snapshot.versionId !== input.baseVersionId) throw new Error("The project changed before source refresh");
    const composition = current.snapshot.compositions[input.compositionId];
    if (!composition) throw new Error("Composition not found");
    const existingProposal = [...this.proposals.values()].find(
      (candidate) => candidate.projectId === input.projectId && candidate.status === "staged",
    );
    if (existingProposal) throw new Error("Review the current staged proposal before refreshing this composition");
    const supplied = new Map(input.sourceElements.map((element) => [element.id, element]));
    const sourceIds = new Set(composition.sourceBindings.map((binding) => binding.sourceElementId));
    const elements = current.snapshot.elements.filter((element) => sourceIds.has(element.id) && supplied.has(element.id) && !element.isDeleted);
    if (elements.length === 0) throw new Error("No bound source elements remain on the canvas");
    const bounds = this.bounds(elements);
    const scale = Math.min((composition.width * 0.9) / Math.max(1, bounds.width), (composition.height * 0.9) / Math.max(1, bounds.height));
    const offsetX = (composition.width - bounds.width * scale) / 2;
    const offsetY = (composition.height - bounds.height * scale) / 2;
    const proposalId = randomUUID();
    const stagedAssetIds = new Set<string>();
    const stagedKeys = new Set<string>();
    try {
      const operations: CanvasOperation[] = [{
        schemaVersion: SCHEMA_VERSION,
        kind: "composition.update",
        compositionId: composition.id,
        changes: {
          sourceBindings: composition.sourceBindings.map((binding) => ({
            ...binding,
            sourceVersionId: current.snapshot.versionId,
          })),
        },
      }];
      let refreshedLayerCount = 0;
      for (const binding of composition.sourceBindings) {
        const element = elements.find((candidate) => candidate.id === binding.sourceElementId);
        const existing = composition.layers.find((layer) => layer.id === binding.layerId);
        if (!element || !existing) continue;

        let assetId: string | undefined;
        let type: LayerV1["type"] = element.type === "text" ? "text" : "rendered-canvas";
        const knownAssetId = customAssetId(element) ??
          (typeof element.fileId === "string" && current.snapshot.assets[element.fileId]
            ? element.fileId
            : undefined);
        if (knownAssetId) {
          const sourceAsset = current.snapshot.assets[knownAssetId];
          assetId = sourceAsset?.proxyAssetId ?? knownAssetId;
          const mimeType = current.snapshot.assets[assetId]?.mimeType ?? sourceAsset?.mimeType ?? "";
          type = mimeType.startsWith("video/")
            ? "video"
            : mimeType.startsWith("audio/")
              ? "audio"
              : "image";
        } else if (type === "rendered-canvas") {
          const bytes = shapeSvg(element);
          const digest = createHash("sha256").update(bytes).digest("hex");
          assetId = `asset_${digest}`;
          if (!current.snapshot.assets[assetId] && !stagedAssetIds.has(assetId)) {
            const staged = await this.assets.stageAsset(input.projectId, proposalId, {
              data: bytes,
              originalFilename: `${element.id}.svg`,
              mimeType: "image/svg+xml",
              width: Math.max(1, Math.ceil(Math.abs(element.width))),
              height: Math.max(1, Math.ceil(Math.abs(element.height))),
              source: { provider: "proxy" },
            });
            const key = this.generatedAssetKey(input.projectId, staged.record.id);
            this.stagedGeneratedAssets.set(key, {
              projectId: input.projectId,
              stagingId: proposalId,
              threadId: "composition-refresh",
              turnId: proposalId,
              record: staged.record,
            });
            stagedKeys.add(key);
            stagedAssetIds.add(staged.record.id);
            assetId = staged.record.id;
          }
        }

        const {
          assetId: _previousAssetId,
          audio: previousAudio,
          text: _previousText,
          textStyle: _previousTextStyle,
          ...existingBase
        } = structuredClone(existing);
        const refreshedLayer = {
          ...existingBase,
          type,
          name: sourceElementName(element),
          ...(assetId ? { assetId } : {}),
          ...(type === "text" && typeof element.text === "string" ? { text: element.text } : {}),
          ...(type === "text" ? { textStyle: textStyleForElement(element, scale) } : {}),
          ...(["video", "audio"].includes(type)
            ? { audio: previousAudio ?? { gain: 1, muted: type === "video" } }
            : {}),
          baseTransform: {
            ...existing.baseTransform,
            x: offsetX + (element.x - bounds.x) * scale,
            y: offsetY + (element.y - bounds.y) * scale,
            width: Math.abs(element.width) * scale,
            height: Math.abs(element.height) * scale,
            ...scaleForElement(element),
            rotation: element.angle * (180 / Math.PI),
            opacity: (typeof element.opacity === "number" ? element.opacity : 100) / 100,
          },
        } satisfies LayerV1;
        operations.push({
          schemaVersion: SCHEMA_VERSION,
          kind: "layer.upsert",
          compositionId: composition.id,
          layer: refreshedLayer,
        });
        refreshedLayerCount += 1;
      }
      if (refreshedLayerCount === 0) throw new Error("There are no source changes to stage");
      const proposal = AgentProposalV1Schema.parse({
        schemaVersion: SCHEMA_VERSION,
        id: proposalId,
        projectId: input.projectId,
        baseVersionId: input.baseVersionId,
        scope: {
          mode: "selection",
          selectedElementIds: elements.map((element) => element.id),
          compositionIds: [composition.id],
          viewport: { x: bounds.x, y: bounds.y, width: Math.max(1, bounds.width), height: Math.max(1, bounds.height) },
        },
        operations,
        stagedAssetIds: [...stagedAssetIds],
        summary: `Refresh ${refreshedLayerCount} composition layer${refreshedLayerCount === 1 ? "" : "s"} from the current canvas while preserving timing and keyframes.`,
        status: "staged",
        createdAt: new Date().toISOString(),
      });
      applyCanvasOperations(current.snapshot, proposal);
      this.proposals.set(proposal.id, proposal);
      return proposal;
    } catch (error) {
      for (const key of stagedKeys) this.stagedGeneratedAssets.delete(key);
      await this.assets.discardProposalAssets(input.projectId, proposalId).catch(() => undefined);
      throw error;
    }
  }

  private async preview(input: ReturnType<typeof PreviewCompositionPayloadSchema.parse>): Promise<{ url: string }> {
    const project = await this.projects.openProject(input.projectId);
    const composition = input.composition;
    if (!project.snapshot.compositions[composition.id]) throw new Error("Composition not found");
    for (const layer of composition.layers) {
      if (layer.assetId && !project.snapshot.assets[layer.assetId]) {
        throw new Error(`Composition layer ${layer.id} references an unavailable project asset`);
      }
    }
    const artifact = compileHyperframesComposition(composition, {
      resolveAsset: (assetId) => ({ src: createAssetUrl(input.projectId, assetId), mimeType: project.snapshot.assets[assetId]?.mimeType }),
    });
    for (const [artifactId, entry] of this.previews) {
      if (entry.projectId === input.projectId && entry.compositionId === composition.id) {
        this.previews.delete(artifactId);
      }
    }
    this.previews.set(artifact.manifest.artifactId, {
      projectId: input.projectId,
      compositionId: composition.id,
      artifact,
    });
    while (this.previews.size > 100) {
      const oldest = this.previews.keys().next().value as string | undefined;
      if (!oldest) break;
      this.previews.delete(oldest);
    }
    return {
      url: createPreviewUrl(input.projectId, composition.id, artifact.manifest.artifactId),
    };
  }

  private async startRender(input: ReturnType<typeof CompositionIdPayloadSchema.parse>): Promise<RenderJobRecord> {
    const project = await this.projects.openProject(input.projectId);
    const composition = project.snapshot.compositions[input.compositionId];
    if (!composition) throw new Error("Composition not found");
    assertEvenCompositionDimensions(composition.width, composition.height);
    const output = await dialog.showSaveDialog(this.window, {
      title: "Export MP4",
      defaultPath: `${sanitizeFilename(composition.name)}.mp4`,
      filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
    if (output.canceled || !output.filePath) throw new Error("MP4 export was cancelled");
    const artifact: CompiledCompositionArtifact = compileHyperframesComposition(composition, {
      resolveAsset: (assetId) => {
        const asset = project.snapshot.assets[assetId];
        if (!asset) throw new Error(`Missing render asset ${assetId}`);
        return createRenderAssetSource(assetId, asset.mimeType);
      },
    });
    const job = this.renderService.start({
      artifact,
      outputPath: output.filePath,
      resolveAssetPath: async (assetId) => {
        const asset = project.snapshot.assets[assetId];
        if (!asset) throw new Error(`Missing render asset ${assetId}`);
        return this.assets.resolveAssetPath(input.projectId, asset);
      },
    });
    this.renderContexts.set(job.id, {
      projectId: input.projectId,
      compositionId: input.compositionId,
      outputName: basename(output.filePath),
    });
    return this.renderDto(job)!;
  }

  private renderDto(job: RenderJobSnapshot): RenderJobRecord | null {
    const context = this.renderContexts.get(job.id);
    if (!context) return null;
    return {
      schemaVersion: SCHEMA_VERSION,
      id: job.id,
      kind: "render",
      projectId: context.projectId,
      compositionId: context.compositionId,
      status: job.state,
      progress: job.progress,
      phase: job.stage,
      ...(job.state === "succeeded" ? { outputRelativePath: context.outputName } : {}),
      ...(job.error ? { error: job.error } : {}),
      createdAt: job.createdAt,
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    };
  }

  private bounds(elements: readonly ExcalidrawElement[]): { x: number; y: number; width: number; height: number } {
    const boxes = elements.map((element) => {
      const left = Math.min(element.x, element.x + element.width);
      const top = Math.min(element.y, element.y + element.height);
      const width = Math.abs(element.width);
      const height = Math.abs(element.height);
      const centerX = left + width / 2;
      const centerY = top + height / 2;
      const cosine = Math.cos(element.angle);
      const sine = Math.sin(element.angle);
      const corners = [
        [left, top],
        [left + width, top],
        [left + width, top + height],
        [left, top + height],
      ] as const;
      const rotated = corners.map(([cornerX, cornerY]) => ({
        x: centerX + (cornerX - centerX) * cosine - (cornerY - centerY) * sine,
        y: centerY + (cornerX - centerX) * sine + (cornerY - centerY) * cosine,
      }));
      return {
        left: Math.min(...rotated.map((point) => point.x)),
        top: Math.min(...rotated.map((point) => point.y)),
        right: Math.max(...rotated.map((point) => point.x)),
        bottom: Math.max(...rotated.map((point) => point.y)),
      };
    });
    const x = Math.min(...boxes.map((box) => box.left));
    const y = Math.min(...boxes.map((box) => box.top));
    const right = Math.max(...boxes.map((box) => box.right));
    const bottom = Math.max(...boxes.map((box) => box.bottom));
    return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) };
  }

  private attachThread(snapshot: ProjectSnapshotV1): void {
    const threadId = snapshot.agentSession.threadId;
    const scopeKey = snapshot.agentSession.threadScopeKey;
    // A legacy thread ID without its captured authority signature must never
    // be resumed into a new scoped turn.
    if (!threadId || !scopeKey || this.threadIds.has(snapshot.projectId)) return;
    this.threadIds.set(snapshot.projectId, { threadId, scopeKey });
    try {
      this.agentService.attachProjectThread(snapshot.projectId, threadId, scopeKey);
    } catch {
      // A live thread wins over stale persisted metadata.
    }
  }

  private applyThreadReference(snapshot: ProjectSnapshotV1): void {
    const thread = this.threadIds.get(snapshot.projectId);
    if (!thread) return;
    snapshot.agentSession.threadId = thread.threadId;
    snapshot.agentSession.threadScopeKey = thread.scopeKey;
  }

  private generatedAssetKey(projectId: string, assetId: string): string {
    return `${projectId}\u0000${assetId}`;
  }

  private pruneAgentSearchResults(now = Date.now()): void {
    for (const [token, result] of this.agentSearchResults) {
      if (result.expiresAt <= now) this.agentSearchResults.delete(token);
    }
    while (this.agentSearchResults.size > 500) {
      const oldest = this.agentSearchResults.keys().next().value as string | undefined;
      if (!oldest) break;
      this.agentSearchResults.delete(oldest);
    }
  }

  private discardAgentSearchResults(projectId: string, threadId: string, turnId: string): void {
    for (const [token, result] of this.agentSearchResults) {
      if (
        result.projectId === projectId &&
        result.threadId === threadId &&
        result.turnId === turnId
      ) this.agentSearchResults.delete(token);
    }
  }

  private async discardProposalGeneratedAssets(proposal: AgentProposalV1): Promise<void> {
    const stagingIds = new Set<string>();
    for (const assetId of proposal.stagedAssetIds) {
      const key = this.generatedAssetKey(proposal.projectId, assetId);
      const staged = this.stagedGeneratedAssets.get(key);
      if (staged) stagingIds.add(staged.stagingId);
      this.stagedGeneratedAssets.delete(key);
    }
    for (const stagingId of stagingIds) {
      await this.assets.discardProposalAssets(proposal.projectId, stagingId).catch(() => undefined);
    }
  }

  private async discardUnusedGeneratedAssets(
    projectId: string,
    threadId: string,
    turnId: string,
    retainedIds: ReadonlySet<string>,
  ): Promise<void> {
    const discarded = new Set<string>();
    for (const [key, staged] of this.stagedGeneratedAssets) {
      if (
        staged.projectId !== projectId ||
        staged.threadId !== threadId ||
        staged.turnId !== turnId ||
        retainedIds.has(staged.record.id)
      ) continue;
      this.stagedGeneratedAssets.delete(key);
      discarded.add(staged.stagingId);
    }
    for (const stagingId of discarded) {
      await this.assets.discardProposalAssets(projectId, stagingId).catch(() => undefined);
    }
  }

  private async canExecute(path: string): Promise<boolean> {
    try {
      await access(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
}
