import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";

import { nativeImage } from "electron";

import type { AssetRecord } from "@eac/model";

import type { CodexAppServerClient } from "../agent/codex-app-server-client.js";
import type { AssetStore } from "../services/asset-store.js";

const MAX_GENERATED_BYTES = 100 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);

function matchesRasterSignature(bytes: Uint8Array, mimeType: string): boolean {
  if (mimeType === "image/png") {
    return bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return mimeType === "image/webp" && bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
}

export interface GenerateImageRequest {
  projectId: string;
  projectDirectory: string;
  prompt: string;
  referenceAssets: AssetRecord[];
}

export interface GeneratedImageResult {
  stagingId: string;
  record: AssetRecord;
}

/**
 * Runs imagegen in a separate ephemeral, workspace-limited Codex thread. The
 * only accepted output is a validated raster file copied into the managed
 * proposal store; paths or conversational claims never cross the boundary.
 */
export class IsolatedImageGenerator {
  constructor(
    private readonly client: CodexAppServerClient,
    private readonly assets: AssetStore,
  ) {}

  async generate(request: GenerateImageRequest): Promise<GeneratedImageResult> {
    const prompt = request.prompt.trim();
    if (!prompt || prompt.length > 4_000) throw new Error("Image prompt must be between 1 and 4,000 characters");

    const stagingId = randomUUID();
    const projectDirectory = resolve(request.projectDirectory);
    const jobDirectory = resolve(projectDirectory, "tmp", "jobs", "imagegen", stagingId);
    this.assertInside(projectDirectory, jobDirectory);
    const referenceDirectory = join(jobDirectory, "references");
    const outputDirectory = join(jobDirectory, "output");
    await mkdir(referenceDirectory, { recursive: true, mode: 0o700 });
    await mkdir(outputDirectory, { recursive: true, mode: 0o700 });

    try {
      const referencePaths: string[] = [];
      for (const [index, asset] of request.referenceAssets.slice(0, 5).entries()) {
        if (!asset.mimeType.startsWith("image/")) continue;
        const source = await this.assets.resolveAssetPath(request.projectId, asset);
        const extension = extname(asset.originalFilename).toLowerCase() || ".png";
        const destination = join(referenceDirectory, `reference-${index + 1}${extension}`);
        await copyFile(source, destination);
        referencePaths.push(destination);
      }

      await this.client.start();
      const skills = await this.client.listSkills([jobDirectory], true);
      const imagegen = skills.data
        .find((entry) => entry.cwd === jobDirectory)
        ?.skills.find((skill) => skill.name === "imagegen" && skill.enabled !== false);
      if (!imagegen?.path) throw new Error("The built-in imagegen skill is not available for this Codex account");
      const models = await this.client.listModels({ limit: 100, includeHidden: false });
      const model = models.data.find((candidate) => candidate.isDefault)?.model ??
        models.data.find((candidate) => !candidate.hidden)?.model;

      const thread = await this.client.startThread({
        model,
        cwd: jobDirectory,
        runtimeWorkspaceRoots: [jobDirectory],
        approvalPolicy: "never",
        sandbox: "workspace-write",
        serviceName: "excalidraw_agent_canvas_imagegen",
        ephemeral: true,
        baseInstructions:
          "Generate exactly one final raster image with the built-in imagegen skill. Copy the selected final output into ./output as generated.png, generated.jpg, or generated.webp. Never read files outside this workspace and do not leave the final only in the Codex generated-images directory.",
        developerInstructions:
          "Only reference images under ./references are authorized inputs. Do not use an API-key or CLI fallback. The turn is successful only after one final image exists under ./output.",
      });
      const input = [
        { type: "skill" as const, name: "imagegen", path: imagegen.path },
        ...referencePaths.map((path) => ({ type: "localImage" as const, path, detail: "high" as const })),
        {
          type: "text" as const,
          text: [
            "Create one project-ready image for this canvas request:",
            prompt,
            referencePaths.length
              ? `Use the ${referencePaths.length} supplied image${referencePaths.length === 1 ? "" : "s"} only as visual references.`
              : "No reference images were supplied.",
            "No watermark. Copy the chosen final bitmap into ./output before completing.",
          ].join("\n\n"),
        },
      ];
      const turn = await this.client.startTurn({
        threadId: thread.thread.id,
        input,
        cwd: jobDirectory,
        runtimeWorkspaceRoots: [jobDirectory],
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [jobDirectory],
          networkAccess: false,
        },
        model,
      });
      const completed = await this.client.waitForTurn(thread.thread.id, turn.turn.id, 10 * 60_000);
      if (completed.status !== "completed") {
        throw new Error("Image generation did not complete successfully");
      }

      const output = await this.readValidatedOutput(outputDirectory);
      const staged = await this.assets.stageAsset(request.projectId, stagingId, {
        data: output.bytes,
        originalFilename: `codex-generated${output.extension}`,
        mimeType: output.mimeType,
        width: output.width,
        height: output.height,
        source: { provider: "generated" },
      });
      return { stagingId, record: staged.record };
    } finally {
      await rm(jobDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async readValidatedOutput(outputDirectory: string): Promise<{
    bytes: Uint8Array;
    extension: string;
    mimeType: string;
    width: number;
    height: number;
  }> {
    const entries = await readdir(outputDirectory, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile() && IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase()));
    if (files.length !== 1) throw new Error("Image generation must produce exactly one PNG, JPEG, or WebP output");
    const entry = files[0];
    if (!entry) throw new Error("Image generation produced no usable output");
    const path = resolve(outputDirectory, entry.name);
    this.assertInside(resolve(outputDirectory), path);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_GENERATED_BYTES) {
      throw new Error("Generated image output is invalid or too large");
    }
    const bytes = await readFile(path);
    const extension = extname(path).toLowerCase();
    const mimeType = IMAGE_EXTENSIONS.get(extension);
    if (!mimeType) throw new Error("Generated image type is unsupported");
    if (!matchesRasterSignature(bytes, mimeType)) {
      throw new Error("Generated image bytes do not match their filename type");
    }
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) throw new Error("Generated image could not be decoded");
    const { width, height } = image.getSize();
    if (width <= 0 || height <= 0 || width > 16_384 || height > 16_384) {
      throw new Error("Generated image dimensions are invalid");
    }
    return { bytes, extension, mimeType, width, height };
  }

  private assertInside(root: string, candidate: string): void {
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    if (!candidate.startsWith(prefix)) throw new Error(`Unsafe image-generation path: ${basename(candidate)}`);
  }
}
