import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectStore } from "./project-store.js";

const cleanup: string[] = [];

async function storeFixture(): Promise<{ directory: string; store: ProjectStore }> {
  const directory = await mkdtemp(join(tmpdir(), "eac-project-store-"));
  cleanup.push(directory);
  return { directory, store: new ProjectStore(directory) };
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("ProjectStore", () => {
  it("creates the complete managed layout and lists the project", async () => {
    const { directory, store } = await storeFixture();
    const created = await store.createProject("  Storyboard  ");
    const projectDirectory = join(directory, created.snapshot.projectId);
    await expect(readFile(join(projectDirectory, "HEAD"), "utf8")).resolves.toBe(
      `${created.snapshot.versionId}\n`,
    );
    for (const relativePath of [
      "history",
      "assets/sha256",
      "renders",
      "tmp/imports",
      "tmp/proposals",
      "tmp/jobs",
    ]) {
      await expect(readdir(join(projectDirectory, relativePath))).resolves.toBeDefined();
    }
    expect(await store.listProjects()).toEqual([
      expect.objectContaining({
        projectId: created.snapshot.projectId,
        name: "Storyboard",
        headVersionId: created.snapshot.versionId,
      }),
    ]);
  });

  it("commits immutable snapshots and rejects a stale base", async () => {
    const { directory, store } = await storeFixture();
    const created = await store.createProject("History");
    const firstPath = join(
      directory,
      created.snapshot.projectId,
      "history",
      `${created.snapshot.versionId}.json`,
    );
    const originalBytes = await readFile(firstPath, "utf8");
    const edited = structuredClone(created.snapshot);
    edited.elements.push({
      id: "rect_1",
      type: "rectangle",
      x: 0,
      y: 0,
      width: 100,
      height: 80,
      angle: 0,
    });
    const committed = await store.commitProject(created.snapshot.projectId, edited, {
      expectedHeadVersionId: created.snapshot.versionId,
      reason: "direct-edit",
    });
    expect(committed.snapshot.parentVersionId).toBe(created.snapshot.versionId);
    expect(committed.snapshot.versionId).not.toBe(created.snapshot.versionId);
    expect(await readFile(firstPath, "utf8")).toBe(originalBytes);
    await expect(
      store.commitProject(created.snapshot.projectId, created.snapshot, {
        expectedHeadVersionId: created.snapshot.versionId,
        reason: "direct-edit",
      }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  });

  it("serializes same-base commits so exactly one wins", async () => {
    const { directory, store } = await storeFixture();
    const created = await store.createProject("Concurrent history");
    const left = structuredClone(created.snapshot);
    left.name = "Left";
    const right = structuredClone(created.snapshot);
    right.name = "Right";
    const results = await Promise.allSettled([
      store.commitSnapshot(created.snapshot.projectId, created.snapshot.versionId, left),
      store.commitSnapshot(created.snapshot.projectId, created.snapshot.versionId, right),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const head = (await readFile(join(directory, created.snapshot.projectId, "HEAD"), "utf8")).trim();
    const history = await readdir(join(directory, created.snapshot.projectId, "history"));
    expect(history).toHaveLength(2);
    expect(history).toContain(`${head}.json`);
  });

  it("restores by creating a new descendant without deleting later history", async () => {
    const { directory, store } = await storeFixture();
    const created = await store.createProject("Restore");
    const edited = structuredClone(created.snapshot);
    edited.name = "Later name";
    const later = await store.commitProject(created.snapshot.projectId, edited, {
      expectedHeadVersionId: created.snapshot.versionId,
      reason: "direct-edit",
    });
    const restored = await store.restoreProject(created.snapshot.projectId, created.snapshot.versionId, {
      expectedHeadVersionId: later.snapshot.versionId,
    });
    expect(restored.snapshot.name).toBe("Restore");
    expect(restored.snapshot.parentVersionId).toBe(later.snapshot.versionId);
    expect(restored.snapshot.restoredFromVersionId).toBe(created.snapshot.versionId);
    expect(restored.snapshot.commitReason).toBe("restore");
    expect(
      await readdir(join(directory, created.snapshot.projectId, "history")),
    ).toHaveLength(3);
  });

  it("recovers the newest valid snapshot when HEAD is corrupt", async () => {
    const { directory, store } = await storeFixture();
    const created = await store.createProject("Recover");
    const edited = structuredClone(created.snapshot);
    edited.name = "Recovered latest";
    const latest = await store.commitProject(created.snapshot.projectId, edited, {
      expectedHeadVersionId: created.snapshot.versionId,
      reason: "direct-edit",
    });
    const projectDirectory = join(directory, created.snapshot.projectId);
    await writeFile(join(projectDirectory, "HEAD"), "../../escape\n");
    const opened = await store.openProject(created.snapshot.projectId);
    expect(opened.recovered).toBe(true);
    expect(opened.snapshot.versionId).toBe(latest.snapshot.versionId);
    expect(await readFile(join(projectDirectory, "HEAD"), "utf8")).toBe(
      `${latest.snapshot.versionId}\n`,
    );
  });

  it("skips a corrupt newest file and recovers an earlier valid snapshot", async () => {
    const { directory, store } = await storeFixture();
    const created = await store.createProject("Recover old");
    const edited = structuredClone(created.snapshot);
    edited.name = "Broken version";
    const latest = await store.commitProject(created.snapshot.projectId, edited, {
      expectedHeadVersionId: created.snapshot.versionId,
      reason: "direct-edit",
    });
    const projectDirectory = join(directory, created.snapshot.projectId);
    await writeFile(
      join(projectDirectory, "history", `${latest.snapshot.versionId}.json`),
      "not json",
    );
    const opened = await store.openProject(created.snapshot.projectId);
    expect(opened.recovered).toBe(true);
    expect(opened.snapshot.versionId).toBe(created.snapshot.versionId);
  });

  it("rejects traversal-like project and version identifiers", async () => {
    const { store } = await storeFixture();
    await expect(store.openProject("../outside")).rejects.toMatchObject({ code: "INVALID_ID" });
    const created = await store.createProject("Safe");
    await expect(
      store.readVersion(created.snapshot.projectId, "../../outside"),
    ).rejects.toMatchObject({ code: "INVALID_ID" });
  });

  it("does not follow a replaced history directory symlink", async () => {
    const { directory, store } = await storeFixture();
    const external = await mkdtemp(join(tmpdir(), "eac-external-history-"));
    cleanup.push(external);
    const created = await store.createProject("Symlink defense");
    const historyDirectory = join(directory, created.snapshot.projectId, "history");
    await rm(historyDirectory, { recursive: true });
    await symlink(external, historyDirectory);
    await expect(
      store.commitSnapshot(
        created.snapshot.projectId,
        created.snapshot.versionId,
        created.snapshot,
      ),
    ).rejects.toMatchObject({ code: "UNSAFE_PATH" });
    await expect(readdir(external)).resolves.toEqual([]);
  });
});
