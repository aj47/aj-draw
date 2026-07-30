/// <reference types="vite/client" />

import type {
  AgentProposalV1,
  CompositionV1,
  ProjectSnapshotV1,
  RenderJobRecord
} from "@eac/model";
import type { HyperframesPlayer } from "@hyperframes/player";
import type { DetailedHTMLProps, HTMLAttributes } from "react";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "hyperframes-player": DetailedHTMLProps<HTMLAttributes<HyperframesPlayer>, HyperframesPlayer> & {
        src?: string;
        width?: string;
        height?: string;
      };
    }
  }
}

export type ProjectSummaryDto = {
  id: string;
  name: string;
  updatedAt: string;
  versionId: string;
  thumbnailDataUrl?: string;
};

export type BinaryFileDto = {
  id: string;
  dataURL: string;
  mimeType: string;
  created: number;
  lastRetrieved?: number;
};

export type OpenProjectDto = {
  snapshot: ProjectSnapshotV1;
  files: BinaryFileDto[];
  recoveredFromVersionId?: string;
};

export type CliEditorContextDto = {
  projectId: string;
  versionId: string;
  selectionIds: string[];
  viewport: { x: number; y: number; width: number; height: number; zoom: number };
  activeCompositionId?: string;
};

export type AssetSearchResultDto = {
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

export type AgentStatusDto = {
  available: boolean;
  authenticated: boolean;
  authMode?: string;
  planType?: string;
  imageGenerationAvailable: boolean;
  rateLimitPercent?: number;
  message?: string;
};

export type AgentEventDto =
  | { type: "started"; projectId: string }
  | { type: "status"; message: string }
  | { type: "delta"; text: string }
  | { type: "rate-limit"; percent: number }
  | { type: "proposal"; proposal: AgentProposalV1; files?: BinaryFileDto[] }
  | { type: "error"; message: string }
  | { type: "completed"; threadId?: string };

export interface DesktopBridge {
  system: {
    preflight(): Promise<{
      platform: string;
      arch: string;
      ffmpeg: boolean;
      ffprobe: boolean;
      browser: boolean;
      codex: boolean;
    }>;
    revealLogs(): Promise<void>;
    setPresentationMode(enabled: boolean): Promise<void>;
    onPresentationModeChange(callback: (enabled: boolean) => void): () => void;
    completeClose(input: {
      requestId: string;
      ok: boolean;
      error?: string;
    }): Promise<{ accepted: boolean }>;
    onPrepareClose(callback: (request: { requestId: string }) => void): () => void;
  };
  cli: {
    ready(): Promise<void>;
    updateEditorContext(input: CliEditorContextDto): Promise<void>;
    completeFlush(input: {
      requestId: string;
      ok: boolean;
      error?: string;
      context?: CliEditorContextDto;
    }): Promise<void>;
    onFlushRequest(callback: (request: { requestId: string }) => void): () => void;
    onProjectUpdate(callback: (event:
      | { kind: "open"; project: OpenProjectDto }
      | { kind: "project-mutated"; project: OpenProjectDto }
      | { kind: "proposal-accepted"; project: OpenProjectDto }
    ) => void): () => void;
    onProposalResolved(callback: (result: { proposalId: string; accepted: boolean }) => void): () => void;
  };
  projects: {
    list(): Promise<ProjectSummaryDto[]>;
    create(name: string): Promise<OpenProjectDto>;
    open(projectId: string): Promise<OpenProjectDto>;
    commit(input: {
      projectId: string;
      baseVersionId: string;
      cause: "direct-edit";
      scene?: { elements: unknown[]; appState: Record<string, unknown>; files?: Record<string, unknown> };
      snapshot?: ProjectSnapshotV1;
    }): Promise<OpenProjectDto>;
    history(projectId: string): Promise<ProjectSummaryDto[]>;
    restore(projectId: string, versionId: string): Promise<OpenProjectDto>;
    reveal(projectId: string): Promise<void>;
  };
  assets: {
    importDialog(projectId: string): Promise<OpenProjectDto>;
    importDropped(projectId: string, files: File[]): Promise<OpenProjectDto>;
    search(provider: "brandfetch" | "pexels" | "brightdata", query: string): Promise<AssetSearchResultDto[]>;
    insertRemote(projectId: string, result: AssetSearchResultDto): Promise<OpenProjectDto>;
    status(projectId: string): Promise<Array<{ assetId: string; available: boolean }>>;
    reveal(projectId: string, assetId: string): Promise<void>;
    repair(projectId: string, assetId: string): Promise<OpenProjectDto | null>;
    getSettings(): Promise<{
      brandfetchConfigured: boolean;
      brandfetchApiKeyConfigured: boolean;
      pexelsConfigured: boolean;
      brightDataConfigured: boolean;
    }>;
    saveSettings(input: {
      brandfetchClientId?: string;
      brandfetchApiKey?: string;
      pexelsApiKey?: string;
      brightDataApiKey?: string;
    }): Promise<void>;
  };
  agent: {
    getStatus(): Promise<AgentStatusDto>;
    getProposal(projectId: string): Promise<AgentProposalV1 | null>;
    login(): Promise<{ authUrl?: string; verificationUrl?: string; userCode?: string }>;
    run(input: {
      projectId: string;
      baseVersionId: string;
      prompt: string;
      scope: "selection" | "fullCanvas";
      selectionIds: string[];
      viewport: { x: number; y: number; width: number; height: number; zoom: number };
      elements: unknown[];
      activeCompositionId?: string;
    }): Promise<{ turnId: string }>;
    cancel(): Promise<void>;
    resolveProposal(input: {
      projectId: string;
      proposalId: string;
      accept: boolean;
    }): Promise<OpenProjectDto | null>;
    onEvent(callback: (event: AgentEventDto) => void): () => void;
  };
  voice: {
    prepare(): Promise<void>;
    transcribe(samples: ArrayBuffer): Promise<{ text: string }>;
    cancel(): Promise<void>;
  };
  compositions: {
    create(input: {
      projectId: string;
      baseVersionId: string;
      name: string;
      width: number;
      height: number;
      fps: 24 | 30 | 60;
      durationMs: number;
      sourceElements: unknown[];
    }): Promise<OpenProjectDto>;
    update(input: {
      projectId: string;
      baseVersionId: string;
      composition: CompositionV1;
    }): Promise<OpenProjectDto>;
    refresh(input: {
      projectId: string;
      baseVersionId: string;
      compositionId: string;
      sourceElements: unknown[];
    }): Promise<AgentProposalV1>;
    preview(projectId: string, composition: CompositionV1): Promise<{ url?: string; html?: string }>;
  };
  renders: {
    start(input: { projectId: string; compositionId: string }): Promise<RenderJobRecord>;
    cancel(jobId: string): Promise<void>;
    onUpdate(callback: (job: RenderJobRecord) => void): () => void;
  };
}

declare global {
  interface Window {
    eac: DesktopBridge;
  }
}

export {};
