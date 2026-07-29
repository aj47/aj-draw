import type { CompiledCompositionArtifact } from "@eac/runtime";

export type RenderJobState =
  | "queued"
  | "running"
  | "cancelling"
  | "cancelled"
  | "failed"
  | "succeeded";

export interface RenderJobSnapshot {
  id: string;
  compositionId: string;
  state: RenderJobState;
  progress: number;
  stage: string;
  outputPath?: string;
  error?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface StartRenderRequest {
  jobId?: string;
  artifact: CompiledCompositionArtifact;
  outputPath: string;
  resolveAssetPath: (assetId: string) => Promise<string> | string;
  quality?: "draft" | "standard" | "high";
  expectAudio?: boolean;
}

export interface RenderBackendInput {
  projectDir: string;
  entryFile: string;
  outputPath: string;
  fps: number;
  quality: "draft" | "standard" | "high";
  ffmpegPath: string;
  ffprobePath: string;
  signal: AbortSignal;
  onProgress: (progress: number, stage: string) => void;
}

export interface RenderBackend {
  render(input: RenderBackendInput): Promise<void>;
}

export interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
}

export interface ProbeDocument {
  streams?: ProbeStream[];
  format?: {
    duration?: string | number;
    size?: string | number;
  };
}

export interface OutputValidationExpectation {
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  expectAudio: boolean;
}

export interface RenderServiceOptions {
  jobsRoot: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  runtimeSourcePath?: string;
  maxConcurrent?: number;
  backend?: RenderBackend;
  probe?: (filePath: string, ffprobePath: string, signal?: AbortSignal) => Promise<ProbeDocument>;
  validateOutput?: (
    filePath: string,
    expectation: OutputValidationExpectation,
    ffprobePath: string,
    signal?: AbortSignal,
  ) => Promise<void>;
}
