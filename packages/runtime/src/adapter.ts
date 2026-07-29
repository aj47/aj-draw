import type { CompositionV1 } from "@eac/model";

import {
  compileHyperframesComposition,
  createPreviewArtifact,
  type CompileCompositionOptions,
  type CompiledCompositionArtifact,
  type PreviewArtifact,
} from "./compiler";

export type CompositionRuntimeId = "hyperframes" | "remotion";

export interface RuntimeSupport {
  supported: boolean;
  reason?: string;
}

export interface RuntimeCompileRequest {
  composition: CompositionV1;
  options?: CompileCompositionOptions;
}

export interface RuntimePreviewRequest {
  projectId: string;
  artifact: CompiledCompositionArtifact;
}

export interface RuntimeRenderRequest {
  jobId: string;
  projectId: string;
  compositionId: string;
  artifact: CompiledCompositionArtifact;
  signal?: AbortSignal;
}

export interface RuntimeRenderResult {
  jobId: string;
  outputId: string;
}

export interface RuntimeRenderDriver {
  render(request: RuntimeRenderRequest): Promise<RuntimeRenderResult>;
  cancel(jobId: string): Promise<boolean> | boolean;
}

/**
 * The shared runtime boundary. Remotion intentionally has only a reserved ID
 * in v1; callers must not silently switch runtimes when HyperFrames rejects a
 * composition.
 */
export interface CompositionRuntimeAdapter {
  readonly id: CompositionRuntimeId;
  supports(composition: CompositionV1): RuntimeSupport;
  compile(request: RuntimeCompileRequest): Promise<CompiledCompositionArtifact>;
  createPreview(request: RuntimePreviewRequest): PreviewArtifact;
  render(request: RuntimeRenderRequest): Promise<RuntimeRenderResult>;
  cancel(jobId: string): Promise<boolean>;
}

export class HyperframesRuntimeAdapter implements CompositionRuntimeAdapter {
  readonly id = "hyperframes" as const;

  constructor(private readonly renderDriver?: RuntimeRenderDriver) {}

  supports(composition: CompositionV1): RuntimeSupport {
    if (composition.runtimeId !== this.id) {
      return {
        supported: false,
        reason: `Composition requests ${composition.runtimeId}; automatic runtime fallback is disabled`,
      };
    }
    if (![24, 30, 60].includes(composition.fps)) {
      return { supported: false, reason: `HyperFrames does not support ${composition.fps} fps` };
    }
    if (composition.width % 2 !== 0 || composition.height % 2 !== 0) {
      return { supported: false, reason: "H.264 output requires even composition dimensions" };
    }
    return { supported: true };
  }

  async compile(request: RuntimeCompileRequest): Promise<CompiledCompositionArtifact> {
    const support = this.supports(request.composition);
    if (!support.supported) throw new Error(support.reason ?? "Unsupported composition");
    return compileHyperframesComposition(request.composition, request.options);
  }

  createPreview(request: RuntimePreviewRequest): PreviewArtifact {
    return createPreviewArtifact(request.artifact, request.projectId);
  }

  async render(request: RuntimeRenderRequest): Promise<RuntimeRenderResult> {
    if (!this.renderDriver) {
      throw new Error("HyperFrames render driver is unavailable in this process");
    }
    return this.renderDriver.render(request);
  }

  async cancel(jobId: string): Promise<boolean> {
    return (await this.renderDriver?.cancel(jobId)) ?? false;
  }
}

/** Reserved for a future explicit adapter registration; v1 never falls back. */
export const REMOTION_RUNTIME_ID: CompositionRuntimeId = "remotion";
