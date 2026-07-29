import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, posix, resolve, sep } from "node:path";
import {
  AssetRecordSchema,
  AssetSourceSchema,
  SafeSegmentSchema,
  SCHEMA_VERSION,
  type AssetRecord,
  type AssetSource,
} from "@eac/model";
import { defaultProjectsRoot } from "./project-store.js";

export class AssetStoreError extends Error {
  readonly code:
    | "INVALID_ID"
    | "NOT_FOUND"
    | "UNSAFE_PATH"
    | "HASH_MISMATCH"
    | "INVALID_DATA";

  constructor(code: AssetStoreError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AssetStoreError";
    this.code = code;
  }
}

export interface ImportAssetInput {
  data: Uint8Array;
  originalFilename: string;
  mimeType: string;
  width?: number;
  height?: number;
  durationMs?: number;
  derivativeOf?: string;
  proxyAssetId?: string;
  source: AssetSource;
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
};

function assertSafeId(value: string, label: string): void {
  if (!SafeSegmentSchema.safeParse(value).success) {
    throw new AssetStoreError("INVALID_ID", `Invalid ${label}`);
  }
}

function normalizeMimeType(value: string): string {
  const normalized = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/u.test(normalized)) {
    throw new AssetStoreError("INVALID_DATA", "Invalid asset MIME type");
  }
  return normalized;
}

function extensionFor(mimeType: string, originalFilename: string): string {
  const known = MIME_EXTENSIONS[mimeType];
  if (known) return known;
  const candidate = extname(originalFilename).slice(1).toLowerCase();
  return /^[a-z0-9]{1,12}$/u.test(candidate) ? candidate : "bin";
}

function containedPath(root: string, ...segments: string[]): string {
  const normalizedRoot = resolve(root);
  const result = resolve(normalizedRoot, ...segments);
  if (result !== normalizedRoot && !result.startsWith(`${normalizedRoot}${sep}`)) {
    throw new AssetStoreError("UNSAFE_PATH", "Resolved path leaves the managed asset root");
  }
  return result;
}

async function syncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, "r");
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EISDIR" && code !== "ENOTSUP") throw error;
  } finally {
    await handle?.close();
  }
}

async function durableWriteIfMissing(path: string, bytes: Uint8Array): Promise<void> {
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await handle?.close();
  }
  await syncDirectory(dirname(path));
}

export class AssetStore {
  readonly projectsRoot: string;

  constructor(projectsRoot = defaultProjectsRoot()) {
    this.projectsRoot = resolve(projectsRoot);
  }

  async importAsset(projectId: string, input: ImportAssetInput): Promise<AssetRecord> {
    const projectDirectory = await this.assertManagedProject(projectId);
    const data = Buffer.from(input.data);
    if (data.byteLength === 0) throw new AssetStoreError("INVALID_DATA", "Asset is empty");
    const mimeType = normalizeMimeType(input.mimeType);
    const contentHash = createHash("sha256").update(data).digest("hex");
    const extension = extensionFor(mimeType, input.originalFilename);
    const filename = `${contentHash}.${extension}`;
    const assetDirectory = containedPath(projectDirectory, "assets", "sha256");
    await mkdir(assetDirectory, { recursive: true, mode: 0o700 });
    await this.assertRealDirectory(assetDirectory, projectDirectory);
    const destination = containedPath(assetDirectory, filename);
    await durableWriteIfMissing(destination, data);

    // Existing content is accepted only when it still matches its address.
    const persisted = await readFile(destination);
    const persistedHash = createHash("sha256").update(persisted).digest("hex");
    if (persistedHash !== contentHash) {
      throw new AssetStoreError("HASH_MISMATCH", "Content-addressed asset failed verification");
    }

    const source = AssetSourceSchema.parse(input.source);
    return AssetRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `asset_${contentHash}`,
      contentHash,
      mimeType,
      byteLength: data.byteLength,
      width: input.width,
      height: input.height,
      durationMs: input.durationMs,
      relativePath: posix.join("assets", "sha256", filename),
      originalFilename: basename(input.originalFilename) || "asset",
      derivativeOf: input.derivativeOf,
      proxyAssetId: input.proxyAssetId,
      source,
      createdAt: new Date().toISOString(),
    });
  }

  async importBytes(projectId: string, input: ImportAssetInput): Promise<AssetRecord>;
  async importBytes(
    projectId: string,
    data: Uint8Array,
    metadata: Omit<ImportAssetInput, "data">,
  ): Promise<AssetRecord>;
  async importBytes(
    projectId: string,
    inputOrData: ImportAssetInput | Uint8Array,
    metadata?: Omit<ImportAssetInput, "data">,
  ): Promise<AssetRecord> {
    if (inputOrData instanceof Uint8Array) {
      if (!metadata) {
        throw new AssetStoreError("INVALID_DATA", "Asset metadata is required");
      }
      return this.importAsset(projectId, { ...metadata, data: inputOrData });
    }
    return this.importAsset(projectId, inputOrData);
  }

  async importFile(
    projectId: string,
    sourcePath: string,
    input: Omit<ImportAssetInput, "data" | "originalFilename"> & { originalFilename?: string },
  ): Promise<AssetRecord> {
    const info = await lstat(sourcePath);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new AssetStoreError("UNSAFE_PATH", "Import source must be a regular file");
    }
    return this.importAsset(projectId, {
      ...input,
      data: await readFile(sourcePath),
      originalFilename: input.originalFilename ?? basename(sourcePath),
    });
  }

  async readAsset(projectId: string, recordInput: AssetRecord): Promise<Buffer> {
    const projectDirectory = await this.assertManagedProject(projectId);
    const record = AssetRecordSchema.parse(recordInput);
    const path = await this.resolveRecordPath(projectDirectory, record);
    const data = await readFile(path);
    const actualHash = createHash("sha256").update(data).digest("hex");
    if (actualHash !== record.contentHash) {
      throw new AssetStoreError("HASH_MISMATCH", `Asset ${record.id} no longer matches its hash`);
    }
    return data;
  }

  /** Main-process-only safe resolver; never expose this path over IPC. */
  async resolveAssetPath(projectId: string, recordInput: AssetRecord): Promise<string> {
    const projectDirectory = await this.assertManagedProject(projectId);
    return this.resolveRecordPath(projectDirectory, AssetRecordSchema.parse(recordInput));
  }

  async toDataUrl(projectId: string, record: AssetRecord): Promise<string> {
    const data = await this.readAsset(projectId, record);
    return `data:${record.mimeType};base64,${data.toString("base64")}`;
  }

  async hasAsset(projectId: string, record: AssetRecord): Promise<boolean> {
    try {
      await this.readAsset(projectId, record);
      return true;
    } catch (error) {
      if (
        (error instanceof AssetStoreError && error.code === "NOT_FOUND") ||
        (error as NodeJS.ErrnoException).code === "ENOENT"
      ) {
        return false;
      }
      throw error;
    }
  }

  /** Atomically restores the exact immutable bytes for a missing or corrupt managed asset. */
  async repairAsset(
    projectId: string,
    recordInput: AssetRecord,
    replacement: Uint8Array,
  ): Promise<AssetRecord> {
    const projectDirectory = await this.assertManagedProject(projectId);
    const record = AssetRecordSchema.parse(recordInput);
    const bytes = Buffer.from(replacement);
    const actualHash = createHash("sha256").update(bytes).digest("hex");
    if (actualHash !== record.contentHash || bytes.byteLength !== record.byteLength) {
      throw new AssetStoreError("HASH_MISMATCH", "Repair bytes do not match the immutable asset record");
    }
    const parts = record.relativePath.split("/");
    const filename = parts[2] ?? "";
    if (
      parts.length !== 3 ||
      parts[0] !== "assets" ||
      parts[1] !== "sha256" ||
      !filename.startsWith(`${record.contentHash}.`) ||
      !/^[a-f0-9]{64}\.[a-z0-9]{1,12}$/u.test(filename)
    ) {
      throw new AssetStoreError("UNSAFE_PATH", "Only managed content-addressed assets can be repaired");
    }
    const assetDirectory = containedPath(projectDirectory, "assets", "sha256");
    await this.assertRealDirectory(assetDirectory, projectDirectory);
    const destination = containedPath(assetDirectory, filename);
    try {
      const info = await lstat(destination);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new AssetStoreError("UNSAFE_PATH", "Asset repair target is not a regular file");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const temporary = containedPath(assetDirectory, `.${randomUUID()}.repair`);
    let handle;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, destination);
      await syncDirectory(assetDirectory);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    await this.readAsset(projectId, record);
    return record;
  }

  /**
   * Writes a proposal asset outside immutable project state. Promotion hashes
   * and imports it; rejection can remove the entire proposal directory.
   */
  async stageAsset(
    projectId: string,
    proposalId: string,
    input: ImportAssetInput,
  ): Promise<{ stagedPath: string; record: AssetRecord }> {
    assertSafeId(proposalId, "proposal ID");
    const projectDirectory = await this.assertManagedProject(projectId);
    const data = Buffer.from(input.data);
    if (data.byteLength === 0) throw new AssetStoreError("INVALID_DATA", "Asset is empty");
    const mimeType = normalizeMimeType(input.mimeType);
    const hash = createHash("sha256").update(data).digest("hex");
    const filename = `${hash}.${extensionFor(mimeType, input.originalFilename)}`;
    const directory = containedPath(projectDirectory, "tmp", "proposals", proposalId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await this.assertRealDirectory(directory, projectDirectory);
    const path = containedPath(directory, filename);
    await durableWriteIfMissing(path, data);
    const record = AssetRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: `asset_${hash}`,
      contentHash: hash,
      mimeType,
      byteLength: data.byteLength,
      width: input.width,
      height: input.height,
      durationMs: input.durationMs,
      relativePath: posix.join("tmp", "proposals", proposalId, filename),
      originalFilename: basename(input.originalFilename) || "asset",
      derivativeOf: input.derivativeOf,
      proxyAssetId: input.proxyAssetId,
      source: AssetSourceSchema.parse(input.source),
      createdAt: new Date().toISOString(),
    });
    return { stagedPath: path, record };
  }

  async promoteStagedAsset(projectId: string, stagedRecordInput: AssetRecord): Promise<AssetRecord> {
    const stagedRecord = AssetRecordSchema.parse(stagedRecordInput);
    if (!stagedRecord.relativePath.startsWith("tmp/proposals/")) {
      throw new AssetStoreError("UNSAFE_PATH", "Only proposal assets can be promoted");
    }
    const bytes = await this.readAsset(projectId, stagedRecord);
    return this.importAsset(projectId, {
      data: bytes,
      originalFilename: stagedRecord.originalFilename,
      mimeType: stagedRecord.mimeType,
      width: stagedRecord.width,
      height: stagedRecord.height,
      durationMs: stagedRecord.durationMs,
      derivativeOf: stagedRecord.derivativeOf,
      proxyAssetId: stagedRecord.proxyAssetId,
      source: stagedRecord.source,
    });
  }

  async discardProposalAssets(projectId: string, proposalId: string): Promise<void> {
    assertSafeId(proposalId, "proposal ID");
    const projectDirectory = await this.assertManagedProject(projectId);
    const directory = containedPath(projectDirectory, "tmp", "proposals", proposalId);
    try {
      const info = await lstat(directory);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new AssetStoreError("UNSAFE_PATH", "Proposal path is not a real directory");
      }
      await rm(directory, { recursive: true, force: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async assertManagedProject(projectId: string): Promise<string> {
    assertSafeId(projectId, "project ID");
    const projectDirectory = containedPath(this.projectsRoot, projectId);
    let info;
    try {
      info = await lstat(projectDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AssetStoreError("NOT_FOUND", `Project ${projectId} does not exist`);
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new AssetStoreError("UNSAFE_PATH", "Project path is not a real directory");
    }
    const [rootRealPath, projectRealPath] = await Promise.all([
      realpath(this.projectsRoot),
      realpath(projectDirectory),
    ]);
    if (!projectRealPath.startsWith(`${rootRealPath}${sep}`)) {
      throw new AssetStoreError("UNSAFE_PATH", "Project directory leaves the managed root");
    }
    return projectDirectory;
  }

  private async assertRealDirectory(directory: string, projectDirectory: string): Promise<void> {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new AssetStoreError("UNSAFE_PATH", "Asset directory is not a real directory");
    }
    const [projectRealPath, directoryRealPath] = await Promise.all([
      realpath(projectDirectory),
      realpath(directory),
    ]);
    if (!directoryRealPath.startsWith(`${projectRealPath}${sep}`)) {
      throw new AssetStoreError("UNSAFE_PATH", "Asset directory leaves the project root");
    }
  }

  private async resolveRecordPath(projectDirectory: string, record: AssetRecord): Promise<string> {
    if (record.relativePath.includes("\\") || record.relativePath.startsWith("/")) {
      throw new AssetStoreError("UNSAFE_PATH", "Asset record contains an unsafe path");
    }
    const parts = record.relativePath.split("/");
    const isManagedAsset =
      parts.length === 3 && parts[0] === "assets" && parts[1] === "sha256";
    const isStagedAsset =
      parts.length === 4 && parts[0] === "tmp" && parts[1] === "proposals";
    if (!isManagedAsset && !isStagedAsset) {
      throw new AssetStoreError("UNSAFE_PATH", "Asset record is outside an allowed asset directory");
    }
    if (isStagedAsset && !SafeSegmentSchema.safeParse(parts[2]).success) {
      throw new AssetStoreError("UNSAFE_PATH", "Asset proposal directory is invalid");
    }
    const filename = parts.at(-1) ?? "";
    if (!filename.startsWith(`${record.contentHash}.`) || !/^[a-f0-9]{64}\.[a-z0-9]{1,12}$/u.test(filename)) {
      throw new AssetStoreError("UNSAFE_PATH", "Asset filename does not match its content hash");
    }
    const path = containedPath(projectDirectory, ...parts);
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AssetStoreError("NOT_FOUND", `Asset ${record.id} is missing`);
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new AssetStoreError("UNSAFE_PATH", "Asset path is not a regular file");
    }
    const [projectRealPath, assetRealPath] = await Promise.all([
      realpath(projectDirectory),
      realpath(path),
    ]);
    if (!assetRealPath.startsWith(`${projectRealPath}${sep}`)) {
      throw new AssetStoreError("UNSAFE_PATH", "Asset leaves the project root");
    }
    return path;
  }
}
