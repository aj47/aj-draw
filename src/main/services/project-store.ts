import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  ProjectSnapshotV1Schema,
  ProjectSummarySchema,
  ProjectVersionSummarySchema,
  SCHEMA_VERSION,
  SafeSegmentSchema,
  type ProjectSnapshotV1,
  type ProjectSummary,
  type ProjectVersionSummary,
} from "@eac/model";

const APP_DIRECTORY_NAME = "Excalidraw Agent Canvas";
const PROJECTS_DIRECTORY_NAME = "Projects";

export function defaultProjectsRoot(): string {
  return join(
    homedir(),
    "Library",
    "Application Support",
    APP_DIRECTORY_NAME,
    PROJECTS_DIRECTORY_NAME,
  );
}

export class ProjectStoreError extends Error {
  readonly code:
    | "INVALID_ID"
    | "NOT_FOUND"
    | "VERSION_CONFLICT"
    | "CORRUPT_PROJECT"
    | "UNSUPPORTED_SCHEMA"
    | "UNSAFE_PATH";

  constructor(code: ProjectStoreError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProjectStoreError";
    this.code = code;
  }
}

export interface OpenProjectResult {
  snapshot: ProjectSnapshotV1;
  recovered: boolean;
  recoveryMessage?: string;
}

export interface CommitProjectOptions {
  expectedHeadVersionId: string;
  reason: "direct-edit" | "agent-accept" | "migration";
}

export interface RestoreProjectOptions {
  expectedHeadVersionId?: string;
}

function assertSafeId(value: string, label: string): void {
  if (!SafeSegmentSchema.safeParse(value).success) {
    throw new ProjectStoreError("INVALID_ID", `Invalid ${label}`);
  }
}

function containedPath(root: string, ...segments: string[]): string {
  const normalizedRoot = resolve(root);
  const result = resolve(normalizedRoot, ...segments);
  if (result !== normalizedRoot && !result.startsWith(`${normalizedRoot}${sep}`)) {
    throw new ProjectStoreError("UNSAFE_PATH", "Resolved path leaves the managed project root");
  }
  return result;
}

async function assertDirectoryIsNotSymlink(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ProjectStoreError("UNSAFE_PATH", `Managed directory is not a real directory: ${path}`);
  }
}

async function syncDirectory(path: string): Promise<void> {
  // Directory fsync is supported on macOS and ensures rename durability. Some
  // test filesystems reject it, in which case file fsync still provides the
  // strongest available guarantee.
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

async function writeNewFileDurably(path: string, contents: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(dirname(path));
}

async function replaceFileAtomically(path: string, contents: string): Promise<void> {
  const tempPath = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeNewFileDurably(tempPath, contents);
    await rename(tempPath, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    // A failed rename can leave only an unreferenced temp file; never mutate
    // the old HEAD in place.
    try {
      const { unlink } = await import("node:fs/promises");
      await unlink(tempPath);
    } catch {
      // Best-effort cleanup. Recovery ignores dotfiles.
    }
    throw error;
  }
}

function serializeSnapshot(snapshot: ProjectSnapshotV1): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

function parseSnapshot(raw: string, expectedProjectId?: string): ProjectSnapshotV1 {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new ProjectStoreError("CORRUPT_PROJECT", "Project history contains invalid JSON", {
      cause: error,
    });
  }
  if (
    typeof value === "object" &&
    value !== null &&
    "schemaVersion" in value &&
    typeof value.schemaVersion === "number" &&
    value.schemaVersion > SCHEMA_VERSION
  ) {
    throw new ProjectStoreError(
      "UNSUPPORTED_SCHEMA",
      `Project schema ${value.schemaVersion} is newer than supported schema ${SCHEMA_VERSION}`,
    );
  }
  const result = ProjectSnapshotV1Schema.safeParse(value);
  if (!result.success) {
    throw new ProjectStoreError("CORRUPT_PROJECT", "Project history failed schema validation", {
      cause: result.error,
    });
  }
  if (expectedProjectId && result.data.projectId !== expectedProjectId) {
    throw new ProjectStoreError("CORRUPT_PROJECT", "Project history belongs to another project");
  }
  return result.data;
}

export class ProjectStore {
  readonly rootDirectory: string;
  private readonly projectMutations = new Map<string, Promise<unknown>>();

  constructor(rootDirectory = defaultProjectsRoot()) {
    this.rootDirectory = resolve(rootDirectory);
  }

  async initialize(): Promise<void> {
    await mkdir(this.rootDirectory, { recursive: true, mode: 0o700 });
    await assertDirectoryIsNotSymlink(this.rootDirectory);
  }

  projectDirectory(projectId: string): string {
    assertSafeId(projectId, "project ID");
    return containedPath(this.rootDirectory, projectId);
  }

  async createProject(name: string): Promise<OpenProjectResult> {
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > 512) {
      throw new ProjectStoreError("CORRUPT_PROJECT", "Project name must contain 1–512 characters");
    }
    await this.initialize();

    const projectId = randomUUID();
    const versionId = randomUUID();
    const projectDirectory = this.projectDirectory(projectId);
    await mkdir(projectDirectory, { recursive: false, mode: 0o700 });
    await Promise.all([
      mkdir(join(projectDirectory, "history"), { mode: 0o700 }),
      mkdir(join(projectDirectory, "assets", "sha256"), { recursive: true, mode: 0o700 }),
      mkdir(join(projectDirectory, "renders"), { mode: 0o700 }),
      mkdir(join(projectDirectory, "tmp", "imports"), { recursive: true, mode: 0o700 }),
      mkdir(join(projectDirectory, "tmp", "proposals"), { recursive: true, mode: 0o700 }),
      mkdir(join(projectDirectory, "tmp", "jobs"), { recursive: true, mode: 0o700 }),
    ]);

    const now = new Date().toISOString();
    const snapshot = ProjectSnapshotV1Schema.parse({
      schemaVersion: SCHEMA_VERSION,
      projectId,
      name: trimmedName,
      versionId,
      parentVersionId: null,
      createdAt: now,
      updatedAt: now,
      commitReason: "create",
      elements: [],
      appState: { viewBackgroundColor: "#ffffff" },
      assets: {},
      compositions: {},
      acceptedAgentOperations: [],
      agentSession: {},
    });

    await this.writeSnapshot(snapshot);
    await this.writeHead(projectDirectory, versionId);
    return { snapshot, recovered: false };
  }

  async listProjects(): Promise<ProjectSummary[]> {
    await this.initialize();
    const entries = await readdir(this.rootDirectory, { withFileTypes: true });
    const summaries: ProjectSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !SafeSegmentSchema.safeParse(entry.name).success) {
        continue;
      }
      try {
        const result = await this.openProject(entry.name);
        summaries.push(
          ProjectSummarySchema.parse({
            projectId: result.snapshot.projectId,
            name: result.snapshot.name,
            headVersionId: result.snapshot.versionId,
            updatedAt: result.snapshot.updatedAt,
            recovered: result.recovered,
          }),
        );
      } catch {
        // A corrupt/unreadable directory must not prevent healthy projects
        // from appearing. Opening it directly surfaces the detailed error.
      }
    }
    return summaries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async openProject(projectId: string): Promise<OpenProjectResult> {
    await this.initialize();
    const projectDirectory = await this.assertManagedProject(projectId);
    try {
      const versionId = await this.readHead(projectDirectory);
      const snapshot = await this.readVersion(projectId, versionId);
      return { snapshot, recovered: false };
    } catch (error) {
      if (error instanceof ProjectStoreError && error.code === "UNSUPPORTED_SCHEMA") throw error;
      const snapshot = await this.recoverProject(projectId);
      return {
        snapshot,
        recovered: true,
        recoveryMessage: "HEAD was invalid; restored the newest valid immutable snapshot.",
      };
    }
  }

  async commitProject(
    projectId: string,
    snapshotInput: ProjectSnapshotV1,
    options: CommitProjectOptions,
  ): Promise<OpenProjectResult> {
    return this.withProjectMutation(projectId, async () => {
    await this.initialize();
    const projectDirectory = await this.assertManagedProject(projectId);
    assertSafeId(options.expectedHeadVersionId, "base version ID");
    const currentHead = await this.readHead(projectDirectory);
    if (currentHead !== options.expectedHeadVersionId) {
      throw new ProjectStoreError(
        "VERSION_CONFLICT",
        `Expected HEAD ${options.expectedHeadVersionId}, found ${currentHead}`,
      );
    }

    const input = ProjectSnapshotV1Schema.parse(snapshotInput);
    if (input.projectId !== projectId) {
      throw new ProjectStoreError("CORRUPT_PROJECT", "Snapshot belongs to another project");
    }
    if (input.versionId !== currentHead) {
      throw new ProjectStoreError(
        "VERSION_CONFLICT",
        "Snapshot was not derived from the current project version",
      );
    }

    const now = new Date().toISOString();
    const next = ProjectSnapshotV1Schema.parse({
      ...structuredClone(input),
      versionId: randomUUID(),
      parentVersionId: currentHead,
      restoredFromVersionId: undefined,
      updatedAt: now,
      commitReason: options.reason,
    });

    // The immutable snapshot must be completely durable before HEAD changes.
    await this.writeSnapshot(next);
    await this.writeHead(projectDirectory, next.versionId);
    return { snapshot: next, recovered: false };
    });
  }

  /** Convenience signature used by IPC services. */
  async commitSnapshot(
    projectId: string,
    baseVersionId: string,
    nextSnapshot: ProjectSnapshotV1,
    reason: CommitProjectOptions["reason"] = "direct-edit",
  ): Promise<OpenProjectResult> {
    return this.commitProject(projectId, nextSnapshot, {
      expectedHeadVersionId: baseVersionId,
      reason,
    });
  }

  async restoreProject(
    projectId: string,
    versionId: string,
    options: RestoreProjectOptions = {},
  ): Promise<OpenProjectResult> {
    return this.withProjectMutation(projectId, async () => {
    await this.initialize();
    const projectDirectory = await this.assertManagedProject(projectId);
    assertSafeId(versionId, "version ID");
    const currentHead = await this.readHead(projectDirectory);
    if (options.expectedHeadVersionId && options.expectedHeadVersionId !== currentHead) {
      throw new ProjectStoreError(
        "VERSION_CONFLICT",
        `Expected HEAD ${options.expectedHeadVersionId}, found ${currentHead}`,
      );
    }
    const selected = await this.readVersion(projectId, versionId);
    const restored = ProjectSnapshotV1Schema.parse({
      ...structuredClone(selected),
      versionId: randomUUID(),
      parentVersionId: currentHead,
      restoredFromVersionId: versionId,
      updatedAt: new Date().toISOString(),
      commitReason: "restore",
    });
    await this.writeSnapshot(restored);
    await this.writeHead(projectDirectory, restored.versionId);
    return { snapshot: restored, recovered: false };
    });
  }

  async listHistory(projectId: string): Promise<ProjectVersionSummary[]> {
    const projectDirectory = await this.assertManagedProject(projectId);
    const historyDirectory = await this.assertProjectSubdirectory(projectDirectory, "history");
    const entries = await readdir(historyDirectory, { withFileTypes: true });
    const versions: ProjectVersionSummary[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")) continue;
      const versionId = entry.name.slice(0, -5);
      if (!SafeSegmentSchema.safeParse(versionId).success) continue;
      try {
        const snapshot = await this.readVersion(projectId, versionId);
        versions.push(
          ProjectVersionSummarySchema.parse({
            versionId: snapshot.versionId,
            parentVersionId: snapshot.parentVersionId,
            restoredFromVersionId: snapshot.restoredFromVersionId,
            updatedAt: snapshot.updatedAt,
            commitReason: snapshot.commitReason,
          }),
        );
      } catch (error) {
        if (error instanceof ProjectStoreError && error.code === "UNSUPPORTED_SCHEMA") throw error;
      }
    }
    return versions.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async readVersion(projectId: string, versionId: string): Promise<ProjectSnapshotV1> {
    const projectDirectory = await this.assertManagedProject(projectId);
    assertSafeId(versionId, "version ID");
    const historyDirectory = await this.assertProjectSubdirectory(projectDirectory, "history");
    const path = containedPath(historyDirectory, `${versionId}.json`);
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ProjectStoreError("NOT_FOUND", `Project version ${versionId} does not exist`);
      }
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new ProjectStoreError("UNSAFE_PATH", "History path is not a regular file");
    }
    return parseSnapshot(await readFile(path, "utf8"), projectId);
  }

  async recoverProject(projectId: string): Promise<ProjectSnapshotV1> {
    const projectDirectory = await this.assertManagedProject(projectId);
    const historyDirectory = await this.assertProjectSubdirectory(projectDirectory, "history");
    const entries = await readdir(historyDirectory, { withFileTypes: true });
    const candidates: Array<{ snapshot: ProjectSnapshotV1; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")) continue;
      const versionId = entry.name.slice(0, -5);
      if (!SafeSegmentSchema.safeParse(versionId).success) continue;
      const path = containedPath(historyDirectory, entry.name);
      try {
        const snapshot = parseSnapshot(await readFile(path, "utf8"), projectId);
        const metadata = await stat(path);
        candidates.push({ snapshot, mtimeMs: metadata.mtimeMs });
      } catch (error) {
        if (error instanceof ProjectStoreError && error.code === "UNSUPPORTED_SCHEMA") throw error;
      }
    }
    candidates.sort((left, right) => {
      const byTimestamp = Date.parse(right.snapshot.updatedAt) - Date.parse(left.snapshot.updatedAt);
      return byTimestamp || right.mtimeMs - left.mtimeMs;
    });
    const newest = candidates[0]?.snapshot;
    if (!newest) {
      throw new ProjectStoreError("CORRUPT_PROJECT", "No valid project snapshot can be recovered");
    }
    await this.writeHead(projectDirectory, newest.versionId);
    return newest;
  }

  private async assertManagedProject(projectId: string): Promise<string> {
    const projectDirectory = this.projectDirectory(projectId);
    try {
      await assertDirectoryIsNotSymlink(projectDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ProjectStoreError("NOT_FOUND", `Project ${projectId} does not exist`);
      }
      throw error;
    }
    const [rootRealPath, projectRealPath] = await Promise.all([
      realpath(this.rootDirectory),
      realpath(projectDirectory),
    ]);
    if (!projectRealPath.startsWith(`${rootRealPath}${sep}`)) {
      throw new ProjectStoreError("UNSAFE_PATH", "Project directory leaves the managed root");
    }
    return projectDirectory;
  }

  private async withProjectMutation<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    assertSafeId(projectId, "project ID");
    const previous = this.projectMutations.get(projectId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.projectMutations.set(projectId, current);
    try {
      return await current;
    } finally {
      if (this.projectMutations.get(projectId) === current) this.projectMutations.delete(projectId);
    }
  }

  private async readHead(projectDirectory: string): Promise<string> {
    const headPath = containedPath(projectDirectory, "HEAD");
    const info = await lstat(headPath);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new ProjectStoreError("UNSAFE_PATH", "HEAD is not a regular file");
    }
    const versionId = (await readFile(headPath, "utf8")).trim();
    assertSafeId(versionId, "HEAD version ID");
    return versionId;
  }

  private async writeHead(projectDirectory: string, versionId: string): Promise<void> {
    assertSafeId(versionId, "version ID");
    await replaceFileAtomically(containedPath(projectDirectory, "HEAD"), `${versionId}\n`);
  }

  private async writeSnapshot(snapshotInput: ProjectSnapshotV1): Promise<void> {
    const snapshot = ProjectSnapshotV1Schema.parse(snapshotInput);
    const projectDirectory = await this.assertManagedProject(snapshot.projectId);
    const historyDirectory = await this.assertProjectSubdirectory(projectDirectory, "history");
    const path = containedPath(historyDirectory, `${snapshot.versionId}.json`);
    try {
      await writeNewFileDurably(path, serializeSnapshot(snapshot));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ProjectStoreError(
          "VERSION_CONFLICT",
          `Immutable version ${snapshot.versionId} already exists`,
        );
      }
      throw error;
    }
  }

  private async assertProjectSubdirectory(
    projectDirectory: string,
    relativeDirectory: string,
  ): Promise<string> {
    const directory = containedPath(projectDirectory, relativeDirectory);
    await assertDirectoryIsNotSymlink(directory);
    const [projectRealPath, directoryRealPath] = await Promise.all([
      realpath(projectDirectory),
      realpath(directory),
    ]);
    if (!directoryRealPath.startsWith(`${projectRealPath}${sep}`)) {
      throw new ProjectStoreError("UNSAFE_PATH", "Managed subdirectory leaves the project root");
    }
    return directory;
  }
}
