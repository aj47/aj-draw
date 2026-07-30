import { z } from "zod";
import {
  CompositionV1Schema,
  ExcalidrawElementSchema,
  IdSchema,
  PROJECT_NAME_MAX_LENGTH,
  ProjectSnapshotV1Schema,
  SafeSegmentSchema,
} from "@eac/model";

export const EmptyRequestSchema = z.undefined().or(z.null());
export const PresentationModePayloadSchema = z.object({ enabled: z.boolean() }).strict();
export const PrepareClosePayloadSchema = z.object({
  requestId: SafeSegmentSchema,
}).strict();
export const CloseReadyPayloadSchema = z.object({
  requestId: SafeSegmentSchema,
  ok: z.boolean(),
  error: z.string().trim().min(1).max(4096).optional(),
}).strict().superRefine((value, context) => {
  if (value.ok && value.error !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["error"],
      message: "A successful close acknowledgement cannot include an error",
    });
  }
});
export const ProjectIdPayloadSchema = z.object({ projectId: SafeSegmentSchema }).strict();
export const AssetIdPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  assetId: IdSchema,
}).strict();
export const CreateProjectPayloadSchema = z.object({
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX_LENGTH),
}).strict();
export const RestoreProjectPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  versionId: SafeSegmentSchema,
}).strict();

const SceneFileSchema = z.object({
  id: z.string().min(1).max(256),
  dataURL: z.string().startsWith("data:").max(140_000_000),
  mimeType: z.string().min(3).max(255),
  created: z.number().int().nonnegative(),
  lastRetrieved: z.number().int().nonnegative().optional(),
}).passthrough();

export const CommitProjectPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  baseVersionId: SafeSegmentSchema,
  // Proposal acceptance and other main-owned mutations have dedicated IPC
  // routes. The generic renderer commit path is intentionally direct-edit
  // only so a forged cause cannot bypass review invariants.
  cause: z.literal("direct-edit"),
  scene: z.object({
    elements: z.array(ExcalidrawElementSchema).max(100_000),
    appState: z.record(z.string(), z.unknown()),
    files: z.record(z.string(), SceneFileSchema).optional(),
  }).strict().optional(),
  snapshot: ProjectSnapshotV1Schema.optional(),
}).strict().refine((value) => value.scene !== undefined || value.snapshot !== undefined, {
  message: "A scene or snapshot is required",
});

export const ImportDroppedPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  paths: z.array(z.string().min(1).max(32_768)).min(1).max(100),
}).strict();

export const SearchAssetsPayloadSchema = z.object({
  provider: z.enum(["brandfetch", "pexels", "brightdata"]),
  query: z.string().trim().min(1).max(200),
}).strict();

export const AssetSearchResultPayloadSchema = z.object({
  id: z.string().min(1).max(512),
  provider: z.enum(["brandfetch", "pexels", "brightdata"]),
  title: z.string().min(1).max(1024),
  previewUrl: z.url(),
  downloadUrl: z.url(),
  sourceUrl: z.url().optional(),
  attribution: z.string().max(4096).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
}).strict();

export const InsertRemotePayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  result: AssetSearchResultPayloadSchema,
}).strict();

export const SaveSettingsPayloadSchema = z.object({
  brandfetchClientId: z.string().max(4096).optional(),
  brandfetchApiKey: z.string().max(4096).optional(),
  pexelsApiKey: z.string().max(4096).optional(),
  brightDataApiKey: z.string().max(4096).optional(),
}).strict();

export const AgentRunPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  baseVersionId: SafeSegmentSchema,
  prompt: z.string().trim().min(1).max(50_000),
  scope: z.enum(["selection", "fullCanvas"]),
  selectionIds: z.array(z.string().min(1).max(256)).max(2_000),
  viewport: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().positive(),
    height: z.number().finite().positive(),
    zoom: z.number().finite().positive(),
  }).strict(),
  elements: z.array(ExcalidrawElementSchema).max(2_000),
  activeCompositionId: IdSchema.optional(),
}).strict();

export const ResolveProposalPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  proposalId: z.string().min(1).max(256),
  accept: z.boolean(),
}).strict();

export const VoiceAudioPayloadSchema = z.object({
  samples: z.custom<ArrayBuffer>(
    (value) => value instanceof ArrayBuffer,
    { message: "Voice samples must be an ArrayBuffer" },
  ).refine((value) => value.byteLength > 0 && value.byteLength <= 4 * 16_000 * 35, {
    message: "Voice audio must contain no more than 35 seconds of PCM",
  }),
  sampleRate: z.literal(16_000),
}).strict();

export const CreateCompositionPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  baseVersionId: SafeSegmentSchema,
  name: z.string().trim().min(1).max(512),
  width: z.number().int().min(16).max(7680),
  height: z.number().int().min(16).max(7680),
  fps: z.union([z.literal(24), z.literal(30), z.literal(60)]),
  durationMs: z.number().finite().positive().max(24 * 60 * 60 * 1000),
  sourceElements: z.array(ExcalidrawElementSchema).min(1).max(2_000),
}).strict();

export const UpdateCompositionPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  baseVersionId: SafeSegmentSchema,
  composition: CompositionV1Schema,
}).strict();

export const RefreshCompositionPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  baseVersionId: SafeSegmentSchema,
  compositionId: z.string().min(1).max(256),
  sourceElements: z.array(ExcalidrawElementSchema).min(1).max(2_000),
}).strict();

export const CompositionIdPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  compositionId: z.string().min(1).max(256),
}).strict();

export const PreviewCompositionPayloadSchema = z.object({
  projectId: SafeSegmentSchema,
  composition: CompositionV1Schema,
}).strict();

export const JobIdPayloadSchema = z.object({ jobId: SafeSegmentSchema }).strict();
