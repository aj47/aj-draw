import { z } from "zod";

export const SCHEMA_VERSION = 1 as const;
export const PROJECT_NAME_MAX_LENGTH = 512 as const;

export const IdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\u0000-\u001f]/u.test(value), "ID contains control characters");

export const SafeSegmentSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u, "Expected a safe identifier");

export const IsoDateSchema = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)), "Expected an ISO date string");

const finite = z.number().finite();
const nonNegative = finite.min(0);
const positive = finite.positive();

export const ViewportSchema = z.object({
  x: finite,
  y: finite,
  width: positive,
  height: positive,
});
export type Viewport = z.infer<typeof ViewportSchema>;

/**
 * The subset of Excalidraw app state which is safe and useful to persist.
 * Transient selection, collaborators, dialogs, and UI state intentionally do
 * not cross the process boundary.
 */
export const SafeAppStateSchema = z.object({
  viewBackgroundColor: z.string().max(128).default("#ffffff"),
  scrollX: finite.optional(),
  scrollY: finite.optional(),
  zoom: z.object({ value: finite.min(0.01).max(100) }).strict().optional(),
  gridSize: z.number().int().positive().nullable().optional(),
  gridStep: z.number().int().positive().optional(),
  gridModeEnabled: z.boolean().optional(),
  objectsSnapModeEnabled: z.boolean().optional(),
  zenModeEnabled: z.boolean().optional(),
  theme: z.enum(["light", "dark"]).optional(),
  name: z.string().max(512).optional(),
});
export type SafeAppState = z.infer<typeof SafeAppStateSchema>;

/** A deliberately small required core with passthrough for Excalidraw fields. */
export const ExcalidrawElementSchema = z
  .object({
    id: IdSchema,
    type: z.string().min(1).max(64),
    x: finite,
    y: finite,
    width: nonNegative,
    height: nonNegative,
    angle: finite.default(0),
    opacity: finite.min(0).max(100).optional(),
    groupIds: z.array(IdSchema).optional(),
    frameId: IdSchema.nullable().optional(),
    index: z.string().optional(),
    isDeleted: z.boolean().optional(),
    locked: z.boolean().optional(),
    link: z.string().nullable().optional(),
    customData: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
export type ExcalidrawElement = z.infer<typeof ExcalidrawElementSchema>;

export const AssetSourceSchema = z.object({
  provider: z.enum([
    "import",
    "clipboard",
    "generated",
    "brandfetch",
    "pexels",
    "brightdata",
    "proxy",
  ]),
  url: z.url().optional(),
  creator: z.string().max(1024).optional(),
  attribution: z.string().max(4096).optional(),
});
export type AssetSource = z.infer<typeof AssetSourceSchema>;

export const AssetRecordSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: IdSchema,
  contentHash: z.string().regex(/^[a-f0-9]{64}$/u),
  mimeType: z.string().regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/iu),
  byteLength: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationMs: nonNegative.optional(),
  relativePath: z.string().min(1).max(1024),
  originalFilename: z.string().min(1).max(1024),
  derivativeOf: IdSchema.optional(),
  proxyAssetId: IdSchema.optional(),
  source: AssetSourceSchema,
  createdAt: IsoDateSchema,
});
export type AssetRecord = z.infer<typeof AssetRecordSchema>;

export const TransformSchema = z.object({
  x: finite,
  y: finite,
  width: nonNegative.optional(),
  height: nonNegative.optional(),
  scaleX: finite.default(1),
  scaleY: finite.default(1),
  rotation: finite.default(0),
  opacity: finite.min(0).max(1).default(1),
});
export type Transform = z.infer<typeof TransformSchema>;

export const KeyframeSchema = z.object({
  id: IdSchema,
  property: z.enum(["x", "y", "scaleX", "scaleY", "rotation", "opacity"]),
  atMs: nonNegative,
  value: finite,
  easing: z.string().min(1).max(128).default("linear"),
});
export type Keyframe = z.infer<typeof KeyframeSchema>;

export const TransitionSchema = z.object({
  kind: z.enum(["fade", "slide", "scale"]),
  phase: z.enum(["in", "out"]),
  durationMs: nonNegative,
  easing: z.string().min(1).max(128).default("ease"),
  direction: z.enum(["left", "right", "up", "down"]).optional(),
});
export type Transition = z.infer<typeof TransitionSchema>;

export const TextStyleSchema = z.object({
  fontFamily: z.string().min(1).max(256).optional(),
  fontSize: positive.max(1024).optional(),
  fontWeight: z.union([
    z.enum(["normal", "bold"]),
    z.number().int().min(100).max(900),
  ]).optional(),
  color: z.string().min(1).max(128).optional(),
  textAlign: z.enum(["left", "center", "right"]).optional(),
  lineHeight: positive.max(10).optional(),
}).strict();
export type TextStyle = z.infer<typeof TextStyleSchema>;

export const LayerV1Schema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    id: IdSchema,
    name: z.string().min(1).max(PROJECT_NAME_MAX_LENGTH),
    type: z.enum(["text", "image", "video", "audio", "rendered-canvas", "group"]),
    parentId: IdSchema.nullable().optional(),
    assetId: IdSchema.optional(),
    sourceElementIds: z.array(IdSchema).default([]),
    zIndex: z.number().int(),
    startMs: nonNegative,
    durationMs: positive,
    sourceInMs: nonNegative.default(0),
    playbackRate: positive.default(1),
    baseTransform: TransformSchema,
    keyframes: z.array(KeyframeSchema).default([]),
    transitions: z.array(TransitionSchema).default([]),
    audio: z
      .object({
        gain: finite.min(0).max(4).default(1),
        muted: z.boolean().default(false),
      })
      .optional(),
    text: z.string().optional(),
    textStyle: TextStyleSchema.optional(),
  })
  .superRefine((layer, context) => {
    if (["image", "video", "audio"].includes(layer.type) && !layer.assetId) {
      context.addIssue({
        code: "custom",
        path: ["assetId"],
        message: `${layer.type} layers require an assetId`,
      });
    }
    for (const keyframe of layer.keyframes) {
      if (keyframe.atMs > layer.durationMs) {
        context.addIssue({
          code: "custom",
          path: ["keyframes"],
          message: "Keyframes must fall within the layer duration",
        });
      }
    }
  });
export type LayerV1 = z.infer<typeof LayerV1Schema>;

export const SourceBindingSchema = z.object({
  sourceElementId: IdSchema,
  sourceVersionId: SafeSegmentSchema,
  layerId: IdSchema,
});
export type SourceBinding = z.infer<typeof SourceBindingSchema>;

export const PromptHistoryEntrySchema = z.object({
  prompt: z.string().min(1).max(50_000),
  acceptedAt: IsoDateSchema,
  proposalId: IdSchema.optional(),
});

export const CompositionV1Schema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    id: IdSchema,
    name: z.string().min(1).max(512),
    width: z.number().int().positive().max(16_384),
    height: z.number().int().positive().max(16_384),
    fps: z.number().int().positive().max(240),
    durationMs: positive,
    background: z.string().min(1).max(128).default("#ffffff"),
    runtimeId: z.literal("hyperframes").default("hyperframes"),
    sourceBindings: z.array(SourceBindingSchema).default([]),
    layers: z.array(LayerV1Schema).default([]),
    acceptedPromptHistory: z.array(PromptHistoryEntrySchema).default([]),
    createdAt: IsoDateSchema,
    updatedAt: IsoDateSchema,
  })
  .superRefine((composition, context) => {
    const ids = new Set<string>();
    for (const [index, layer] of composition.layers.entries()) {
      if (ids.has(layer.id)) {
        context.addIssue({
          code: "custom",
          path: ["layers", index, "id"],
          message: "Layer IDs must be unique",
        });
      }
      ids.add(layer.id);
      if (layer.startMs + layer.durationMs > composition.durationMs) {
        context.addIssue({
          code: "custom",
          path: ["layers", index, "durationMs"],
          message: "Layer timing exceeds composition duration",
        });
      }
    }
    for (const [index, layer] of composition.layers.entries()) {
      if (layer.parentId && !ids.has(layer.parentId)) {
        context.addIssue({
          code: "custom",
          path: ["layers", index, "parentId"],
          message: "Layer parent does not exist",
        });
      }
    }
  });
export type CompositionV1 = z.infer<typeof CompositionV1Schema>;

export const ElementUpdateSchema = z
  .object({
    x: finite.optional(),
    y: finite.optional(),
    width: nonNegative.optional(),
    height: nonNegative.optional(),
    angle: finite.optional(),
    opacity: finite.min(0).max(100).optional(),
    strokeColor: z.string().max(128).optional(),
    backgroundColor: z.string().max(128).optional(),
    fillStyle: z.string().max(64).optional(),
    strokeWidth: nonNegative.optional(),
    strokeStyle: z.string().max(64).optional(),
    roughness: nonNegative.optional(),
    locked: z.boolean().optional(),
    link: z.string().nullable().optional(),
    fontSize: positive.optional(),
    fontFamily: z.number().int().positive().optional(),
    textAlign: z.enum(["left", "center", "right"]).optional(),
    verticalAlign: z.enum(["top", "middle", "bottom"]).optional(),
  })
  .strict();
export type ElementUpdate = z.infer<typeof ElementUpdateSchema>;

export const CompositionUpdateSchema = z
  .object({
    name: z.string().min(1).max(512).optional(),
    width: z.number().int().positive().max(16_384).optional(),
    height: z.number().int().positive().max(16_384).optional(),
    fps: z.number().int().positive().max(240).optional(),
    durationMs: positive.optional(),
    background: z.string().min(1).max(128).optional(),
    sourceBindings: z.array(SourceBindingSchema).optional(),
  })
  .strict();
export type CompositionUpdate = z.infer<typeof CompositionUpdateSchema>;

const operationBase = { schemaVersion: z.literal(SCHEMA_VERSION) } as const;

export const ElementCreateOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("element.create"),
  element: ExcalidrawElementSchema,
});
export const ElementUpdateOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("element.update"),
  elementId: IdSchema,
  changes: ElementUpdateSchema,
});
export const ElementDeleteOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("element.delete"),
  elementId: IdSchema,
});
export const ElementGroupOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("element.group"),
  elementIds: z.array(IdSchema).min(1),
  groupId: IdSchema,
});
export const ElementReorderOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("element.reorder"),
  elementIds: z.array(IdSchema).min(1).max(10_000),
  placement: z.enum(["front", "back", "before", "after"]),
  referenceElementId: IdSchema.optional(),
});
export const TextReplaceOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("text.replace"),
  elementId: IdSchema,
  text: z.string().max(100_000),
});
export const AssetInsertOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("asset.insert"),
  assetId: IdSchema,
  element: ExcalidrawElementSchema,
});
export const AssetReplaceOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("asset.replace"),
  elementId: IdSchema,
  assetId: IdSchema,
  fileId: IdSchema.optional(),
  mimeType: z.string().optional(),
  naturalWidth: z.number().int().positive().optional(),
  naturalHeight: z.number().int().positive().optional(),
});
export const CompositionCreateOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("composition.create"),
  composition: CompositionV1Schema,
});
export const CompositionUpdateOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("composition.update"),
  compositionId: IdSchema,
  changes: CompositionUpdateSchema,
});
export const LayerUpsertOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("layer.upsert"),
  compositionId: IdSchema,
  layer: LayerV1Schema,
});
export const LayerDeleteOperationSchema = z.object({
  ...operationBase,
  kind: z.literal("layer.delete"),
  compositionId: IdSchema,
  layerId: IdSchema,
});

export const CanvasOperationSchema = z.discriminatedUnion("kind", [
  ElementCreateOperationSchema,
  ElementUpdateOperationSchema,
  ElementDeleteOperationSchema,
  ElementGroupOperationSchema,
  ElementReorderOperationSchema,
  TextReplaceOperationSchema,
  AssetInsertOperationSchema,
  AssetReplaceOperationSchema,
  CompositionCreateOperationSchema,
  CompositionUpdateOperationSchema,
  LayerUpsertOperationSchema,
  LayerDeleteOperationSchema,
]);
export type CanvasOperation = z.infer<typeof CanvasOperationSchema>;

export const AgentScopeSchema = z.object({
  mode: z.enum(["selection", "full-canvas"]),
  selectedElementIds: z.array(IdSchema).default([]),
  compositionIds: z.array(IdSchema).default([]),
  viewport: ViewportSchema,
});
export type AgentScope = z.infer<typeof AgentScopeSchema>;

export const AgentProposalV1Schema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: IdSchema,
  projectId: SafeSegmentSchema,
  baseVersionId: SafeSegmentSchema,
  scope: AgentScopeSchema,
  operations: z.array(CanvasOperationSchema).min(1),
  stagedAssetIds: z.array(IdSchema).default([]),
  summary: z.string().min(1).max(10_000),
  status: z.enum(["staged", "accepted", "rejected", "invalidated"]).default("staged"),
  createdAt: IsoDateSchema,
  resolvedAt: IsoDateSchema.optional(),
});
export type AgentProposalV1 = z.infer<typeof AgentProposalV1Schema>;

export const AcceptedAgentOperationSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  proposalId: IdSchema,
  summary: z.string().min(1).max(10_000),
  operations: z.array(CanvasOperationSchema),
  acceptedAt: IsoDateSchema,
});
export type AcceptedAgentOperation = z.infer<typeof AcceptedAgentOperationSchema>;

export const ProjectSnapshotV1Schema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    projectId: SafeSegmentSchema,
    name: z.string().min(1).max(512),
    versionId: SafeSegmentSchema,
    parentVersionId: SafeSegmentSchema.nullable(),
    restoredFromVersionId: SafeSegmentSchema.optional(),
    createdAt: IsoDateSchema,
    updatedAt: IsoDateSchema,
    commitReason: z.enum(["create", "direct-edit", "agent-accept", "restore", "migration"]),
    elements: z.array(ExcalidrawElementSchema),
    appState: SafeAppStateSchema,
    assets: z.record(IdSchema, AssetRecordSchema),
    compositions: z.record(IdSchema, CompositionV1Schema),
    acceptedAgentOperations: z.array(AcceptedAgentOperationSchema),
    agentSession: z
      .object({
        threadId: IdSchema.optional(),
        threadScopeKey: z.string().regex(/^scope_[a-f0-9]{64}$/u).optional(),
        imageThreadId: IdSchema.optional(),
      })
      .default({}),
  })
  .superRefine((snapshot, context) => {
    const elementIds = new Set<string>();
    for (const [index, element] of snapshot.elements.entries()) {
      if (elementIds.has(element.id)) {
        context.addIssue({
          code: "custom",
          path: ["elements", index, "id"],
          message: "Element IDs must be unique",
        });
      }
      elementIds.add(element.id);
    }
    for (const [key, asset] of Object.entries(snapshot.assets)) {
      if (key !== asset.id) {
        context.addIssue({
          code: "custom",
          path: ["assets", key, "id"],
          message: "Asset record key must match its ID",
        });
      }
    }
    for (const [key, composition] of Object.entries(snapshot.compositions)) {
      if (key !== composition.id) {
        context.addIssue({
          code: "custom",
          path: ["compositions", key, "id"],
          message: "Composition record key must match its ID",
        });
      }
    }
  });
export type ProjectSnapshotV1 = z.infer<typeof ProjectSnapshotV1Schema>;

export const JobStatusSchema = z.enum([
  "queued",
  "running",
  "cancelling",
  "cancelled",
  "failed",
  "succeeded",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const JobRecordV1Schema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: SafeSegmentSchema,
  kind: z.enum(["render", "image-generation", "asset-import"]),
  projectId: SafeSegmentSchema,
  compositionId: IdSchema.optional(),
  status: JobStatusSchema,
  progress: finite.min(0).max(1),
  phase: z.string().max(512).optional(),
  outputRelativePath: z.string().max(1024).optional(),
  error: z.string().max(20_000).optional(),
  createdAt: IsoDateSchema,
  startedAt: IsoDateSchema.optional(),
  finishedAt: IsoDateSchema.optional(),
});
export type JobRecordV1 = z.infer<typeof JobRecordV1Schema>;
export type JobRecord = JobRecordV1;

export const RenderJobRecordSchema = z.object({
  ...JobRecordV1Schema.shape,
  kind: z.literal("render"),
  compositionId: IdSchema,
});
export type RenderJobRecord = z.infer<typeof RenderJobRecordSchema>;

/** Serializable equivalent of the Excalidraw BinaryFile renderer contract. */
export const BinaryFileDtoSchema = z.object({
  id: IdSchema,
  dataURL: z.string().startsWith("data:"),
  mimeType: z.string().min(3).max(255),
  created: z.number().int().nonnegative(),
  lastRetrieved: z.number().int().nonnegative().optional(),
});
export type BinaryFileDto = z.infer<typeof BinaryFileDtoSchema>;

export const ProjectSummarySchema = z.object({
  projectId: SafeSegmentSchema,
  name: z.string(),
  headVersionId: SafeSegmentSchema,
  updatedAt: IsoDateSchema,
  recovered: z.boolean().default(false),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

export const ProjectVersionSummarySchema = z.object({
  versionId: SafeSegmentSchema,
  parentVersionId: SafeSegmentSchema.nullable(),
  restoredFromVersionId: SafeSegmentSchema.optional(),
  updatedAt: IsoDateSchema,
  commitReason: ProjectSnapshotV1Schema.shape.commitReason,
});
export type ProjectVersionSummary = z.infer<typeof ProjectVersionSummarySchema>;
