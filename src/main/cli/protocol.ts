import { z } from "zod";
import {
  CanvasOperationSchema,
  IdSchema,
  PROJECT_NAME_MAX_LENGTH,
  SafeSegmentSchema,
} from "@eac/model";

export const CLI_PROTOCOL_VERSION = 1 as const;
export const MAX_CLI_MESSAGE_BYTES = 4 * 1024 * 1024;

const CliScopeSchema = z.enum(["selection", "full-canvas"]);

export const CliEditorContextSchema = z.object({
  projectId: SafeSegmentSchema,
  versionId: SafeSegmentSchema,
  selectionIds: z.array(IdSchema).max(2_000),
  viewport: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().positive(),
    height: z.number().finite().positive(),
    zoom: z.number().finite().positive(),
  }).strict(),
  activeCompositionId: IdSchema.optional(),
}).strict();
export type CliEditorContext = z.infer<typeof CliEditorContextSchema>;

export const CliRequestSchema = z.object({
  protocolVersion: z.literal(CLI_PROTOCOL_VERSION),
  id: SafeSegmentSchema,
  token: z.string().min(32).max(512),
  method: z.enum([
    "status",
    "projects.list",
    "projects.create",
    "projects.open",
    "assets.import",
    "canvas.context",
    "agent.prompt",
    "agent.cancel",
    "proposal.get",
    "proposal.stage",
    "proposal.resolve",
    "compositions.list",
    "presentation.set",
  ]),
  params: z.record(z.string(), z.unknown()).default({}),
}).strict();
export type CliRequest = z.infer<typeof CliRequestSchema>;

export const CliProjectParamsSchema = z.object({
  projectId: SafeSegmentSchema.optional(),
}).strict();

export const CliCreateProjectParamsSchema = z.object({
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX_LENGTH),
}).strict();

export const CliImportAssetsParamsSchema = CliProjectParamsSchema.extend({
  paths: z.array(z.string().min(1).max(32_768)).min(1).max(100),
}).strict();

export const CliContextParamsSchema = CliProjectParamsSchema.extend({
  scope: CliScopeSchema.default("selection"),
}).strict();

export const CliPromptParamsSchema = CliContextParamsSchema.extend({
  prompt: z.string().trim().min(1).max(50_000),
  wait: z.boolean().default(true),
}).strict();

export const CliStageProposalParamsSchema = CliContextParamsSchema.extend({
  baseVersionId: SafeSegmentSchema,
  summary: z.string().trim().min(1).max(10_000),
  operations: z.array(CanvasOperationSchema).min(1).max(10_000),
}).strict();

export const CliResolveProposalParamsSchema = CliProjectParamsSchema.extend({
  proposalId: IdSchema.optional(),
  accept: z.boolean(),
}).strict();

export const CliPresentationParamsSchema = z.object({ enabled: z.boolean() }).strict();

export const CliFlushReadySchema = z.object({
  requestId: SafeSegmentSchema,
  ok: z.boolean(),
  error: z.string().trim().min(1).max(4096).optional(),
  context: CliEditorContextSchema.optional(),
}).strict();

export const CliResponseSchema = z.object({
  protocolVersion: z.literal(CLI_PROTOCOL_VERSION),
  id: SafeSegmentSchema,
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string(), code: z.string().optional() }).strict().optional(),
}).strict();
export type CliResponse = z.infer<typeof CliResponseSchema>;
