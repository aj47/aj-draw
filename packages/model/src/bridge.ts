import { z } from "zod";
import {
  AgentProposalV1Schema,
  AssetRecordSchema,
  BinaryFileDtoSchema,
  CompositionV1Schema,
  IdSchema,
  JobRecordV1Schema,
  PROJECT_NAME_MAX_LENGTH,
  ProjectSnapshotV1Schema,
  ProjectSummarySchema,
  ProjectVersionSummarySchema,
  SafeSegmentSchema,
  type AgentProposalV1,
  type AssetRecord,
  type CompositionV1,
  type JobRecordV1,
  type ProjectSnapshotV1,
  type ProjectSummary,
  type ProjectVersionSummary,
} from "./schemas.js";

export const CreateProjectRequestSchema = z.object({
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX_LENGTH),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const ProjectIdRequestSchema = z.object({ projectId: SafeSegmentSchema });
export type ProjectIdRequest = z.infer<typeof ProjectIdRequestSchema>;

export const OpenProjectResponseSchema = z.object({
  snapshot: ProjectSnapshotV1Schema,
  files: z.array(BinaryFileDtoSchema).default([]),
  recovered: z.boolean(),
  recoveryMessage: z.string().optional(),
});
export type OpenProjectResponse = z.infer<typeof OpenProjectResponseSchema>;

export const CommitProjectRequestSchema = z.object({
  projectId: SafeSegmentSchema,
  baseVersionId: SafeSegmentSchema,
  snapshot: ProjectSnapshotV1Schema,
  reason: z.enum(["direct-edit", "agent-accept", "migration"]),
});
export type CommitProjectRequest = z.infer<typeof CommitProjectRequestSchema>;

export const RestoreProjectRequestSchema = z.object({
  projectId: SafeSegmentSchema,
  versionId: SafeSegmentSchema,
  expectedHeadVersionId: SafeSegmentSchema.optional(),
});
export type RestoreProjectRequest = z.infer<typeof RestoreProjectRequestSchema>;

export const ImportAssetRequestSchema = z.object({
  projectId: SafeSegmentSchema,
  originalFilename: z.string().min(1).max(1024),
  mimeType: z.string().min(3).max(255),
  bytesBase64: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationMs: z.number().nonnegative().optional(),
  source: AssetRecordSchema.shape.source,
});
export type ImportAssetRequest = z.infer<typeof ImportAssetRequestSchema>;

export const AssetIdRequestSchema = z.object({
  projectId: SafeSegmentSchema,
  assetId: IdSchema,
});
export type AssetIdRequest = z.infer<typeof AssetIdRequestSchema>;

export const AssetDataResponseSchema = z.object({
  asset: AssetRecordSchema,
  dataUrl: z.string().startsWith("data:"),
});
export type AssetDataResponse = z.infer<typeof AssetDataResponseSchema>;

export const StartAgentRequestSchema = z.object({
  projectId: SafeSegmentSchema,
  baseVersionId: SafeSegmentSchema,
  prompt: z.string().trim().min(1).max(50_000),
  scope: AgentProposalV1Schema.shape.scope,
});
export type StartAgentRequest = z.infer<typeof StartAgentRequestSchema>;

export const ResolveProposalRequestSchema = z.object({
  projectId: SafeSegmentSchema,
  proposalId: IdSchema,
  baseVersionId: SafeSegmentSchema,
});
export type ResolveProposalRequest = z.infer<typeof ResolveProposalRequestSchema>;

export const CompositionIdRequestSchema = z.object({
  projectId: SafeSegmentSchema,
  compositionId: IdSchema,
});
export type CompositionIdRequest = z.infer<typeof CompositionIdRequestSchema>;

export const SaveCompositionRequestSchema = z.object({
  projectId: SafeSegmentSchema,
  baseVersionId: SafeSegmentSchema,
  composition: CompositionV1Schema,
});
export type SaveCompositionRequest = z.infer<typeof SaveCompositionRequestSchema>;

export const StartRenderRequestSchema = z.object({
  projectId: SafeSegmentSchema,
  compositionId: IdSchema,
});
export type StartRenderRequest = z.infer<typeof StartRenderRequestSchema>;

export const JobIdRequestSchema = z.object({ jobId: SafeSegmentSchema });
export type JobIdRequest = z.infer<typeof JobIdRequestSchema>;

export const ProjectListResponseSchema = z.array(ProjectSummarySchema);
export const HistoryListResponseSchema = z.array(ProjectVersionSummarySchema);
export const ProposalResponseSchema = AgentProposalV1Schema;
export const JobResponseSchema = JobRecordV1Schema;

/** Renderer-visible bridge contract. Implementations must validate every DTO. */
export interface DesktopBridge {
  projects: {
    create(request: CreateProjectRequest): Promise<OpenProjectResponse>;
    list(): Promise<ProjectSummary[]>;
    open(request: ProjectIdRequest): Promise<OpenProjectResponse>;
    commit(request: CommitProjectRequest): Promise<OpenProjectResponse>;
    history(request: ProjectIdRequest): Promise<ProjectVersionSummary[]>;
    restore(request: RestoreProjectRequest): Promise<OpenProjectResponse>;
  };
  assets: {
    import(request: ImportAssetRequest): Promise<AssetRecord>;
    dataUrl(request: AssetIdRequest): Promise<AssetDataResponse>;
  };
  agent: {
    start(request: StartAgentRequest): Promise<AgentProposalV1>;
    accept(request: ResolveProposalRequest): Promise<OpenProjectResponse>;
    reject(request: ResolveProposalRequest): Promise<void>;
    cancel(request: ProjectIdRequest): Promise<void>;
  };
  compositions: {
    get(request: CompositionIdRequest): Promise<CompositionV1>;
    save(request: SaveCompositionRequest): Promise<OpenProjectResponse>;
    previewUrl(request: CompositionIdRequest): Promise<string>;
  };
  renders: {
    start(request: StartRenderRequest): Promise<JobRecordV1>;
    get(request: JobIdRequest): Promise<JobRecordV1>;
    cancel(request: JobIdRequest): Promise<JobRecordV1>;
    onJob(listener: (job: JobRecordV1) => void): () => void;
  };
}
