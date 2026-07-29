import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AssetRecord } from "@eac/model";
import { AssetStore } from "./asset-store.js";
import { ProjectStore } from "./project-store.js";

const cleanup: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "eac-asset-store-"));
  cleanup.push(root);
  const projectStore = new ProjectStore(root);
  const project = await projectStore.createProject("Assets");
  return {
    root,
    projectId: project.snapshot.projectId,
    assets: new AssetStore(root),
  };
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("AssetStore", () => {
  it("imports by content hash, deduplicates bytes, reads, and builds a data URL", async () => {
    const { root, projectId, assets } = await fixture();
    const bytes = Buffer.from("small png stand-in");
    const first = await assets.importAsset(projectId, {
      data: bytes,
      originalFilename: "picture.PNG",
      mimeType: "image/png; charset=binary",
      width: 640,
      height: 480,
      source: { provider: "clipboard" },
    });
    const second = await assets.importAsset(projectId, {
      data: bytes,
      originalFilename: "duplicate.png",
      mimeType: "image/png",
      source: { provider: "import" },
    });
    expect(second.id).toBe(first.id);
    expect(second.relativePath).toBe(first.relativePath);
    expect(first.relativePath).toMatch(/^assets\/sha256\/[a-f0-9]{64}\.png$/u);
    await expect(assets.readAsset(projectId, first)).resolves.toEqual(bytes);
    await expect(assets.toDataUrl(projectId, first)).resolves.toBe(
      `data:image/png;base64,${bytes.toString("base64")}`,
    );
    const persistedPath = join(root, projectId, ...first.relativePath.split("/"));
    await expect(readFile(persistedPath)).resolves.toEqual(bytes);
  });

  it("detects tampering instead of serving bytes under the wrong hash", async () => {
    const { root, projectId, assets } = await fixture();
    const record = await assets.importAsset(projectId, {
      data: Buffer.from("original"),
      originalFilename: "audio.mp3",
      mimeType: "audio/mpeg",
      source: { provider: "import" },
    });
    await writeFile(join(root, projectId, ...record.relativePath.split("/")), "tampered");
    await expect(assets.readAsset(projectId, record)).rejects.toMatchObject({
      code: "HASH_MISMATCH",
    });
  });

  it("atomically repairs missing or tampered assets only with their exact original bytes", async () => {
    const { root, projectId, assets } = await fixture();
    const original = Buffer.from("immutable repair source");
    const record = await assets.importAsset(projectId, {
      data: original,
      originalFilename: "repair.bin",
      mimeType: "application/octet-stream",
      source: { provider: "import" },
    });
    const path = join(root, projectId, ...record.relativePath.split("/"));
    await writeFile(path, "corrupt");

    await expect(assets.repairAsset(projectId, record, Buffer.from("wrong"))).rejects.toMatchObject({
      code: "HASH_MISMATCH",
    });
    await expect(assets.repairAsset(projectId, record, original)).resolves.toEqual(record);
    await expect(assets.readAsset(projectId, record)).resolves.toEqual(original);

    await rm(path);
    await expect(assets.repairAsset(projectId, record, original)).resolves.toEqual(record);
    await expect(assets.readAsset(projectId, record)).resolves.toEqual(original);
  });

  it("rejects traversal and symlink asset records", async () => {
    const { root, projectId, assets } = await fixture();
    const record = await assets.importAsset(projectId, {
      data: Buffer.from("safe"),
      originalFilename: "safe.bin",
      mimeType: "application/octet-stream",
      source: { provider: "import" },
    });
    const traversal = {
      ...record,
      relativePath: `../../${record.contentHash}.bin`,
    } satisfies AssetRecord;
    await expect(assets.readAsset(projectId, traversal)).rejects.toMatchObject({ code: "UNSAFE_PATH" });

    const realPath = join(root, projectId, ...record.relativePath.split("/"));
    const external = join(root, "external.bin");
    await writeFile(external, "safe");
    await rm(realPath);
    await symlink(external, realPath);
    await expect(assets.readAsset(projectId, record)).rejects.toMatchObject({ code: "UNSAFE_PATH" });
  });

  it("stages, promotes, and discards proposal assets", async () => {
    const { projectId, assets } = await fixture();
    const staged = await assets.stageAsset(projectId, "proposal_1", {
      data: Buffer.from("generated pixels"),
      originalFilename: "generated.webp",
      mimeType: "image/webp",
      source: { provider: "generated" },
    });
    expect(staged.record.relativePath).toMatch(/^tmp\/proposals\/proposal_1\//u);
    const promoted = await assets.promoteStagedAsset(projectId, staged.record);
    expect(promoted.relativePath).toMatch(/^assets\/sha256\//u);
    await assets.discardProposalAssets(projectId, "proposal_1");
    await expect(assets.readAsset(projectId, staged.record)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(assets.readAsset(projectId, promoted)).resolves.toEqual(
      Buffer.from("generated pixels"),
    );
  });

  it("does not follow a symlinked project directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "eac-symlink-root-"));
    const external = await mkdtemp(join(tmpdir(), "eac-symlink-external-"));
    cleanup.push(root, external);
    await symlink(external, join(root, "project_link"));
    const assets = new AssetStore(root);
    await expect(
      assets.importAsset("project_link", {
        data: Buffer.from("bad"),
        originalFilename: "bad.bin",
        mimeType: "application/octet-stream",
        source: { provider: "import" },
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_PATH" });
    expect(dirname(root)).toBe(dirname(external));
  });
});
