import { createRequire } from "node:module";
import { copyFile, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

import type { CompiledCompositionArtifact } from "@eac/runtime";

export interface MaterializeArtifactOptions {
  artifact: CompiledCompositionArtifact;
  destinationDir: string;
  resolveAssetPath: (assetId: string) => Promise<string> | string;
  runtimeSourcePath?: string;
}

/**
 * Write the immutable compiler artifact into a render-owned directory. Asset
 * records are resolved by ID, never by renderer-provided filesystem paths.
 */
export async function materializeArtifact(options: MaterializeArtifactOptions): Promise<string> {
  const destinationDir = resolve(options.destinationDir);
  await mkdir(destinationDir, { recursive: true });

  const entryPath = resolveInside(destinationDir, options.artifact.manifest.entryFile);
  await atomicWriteFile(entryPath, options.artifact.html);

  const manifestPath = resolveInside(destinationDir, "manifest.json");
  await atomicWriteFile(manifestPath, `${JSON.stringify(options.artifact.manifest, null, 2)}\n`);

  const runtimeSource = options.runtimeSourcePath ?? resolveHyperframesRuntimeSource();
  const runtimeDestination = resolveInside(
    destinationDir,
    options.artifact.manifest.runtimeScriptPath,
  );
  await mkdir(dirname(runtimeDestination), { recursive: true });
  await copyFile(runtimeSource, runtimeDestination);

  for (const asset of options.artifact.manifest.assets) {
    if (asset.src.startsWith("data:")) continue;
    if (asset.src.includes("://")) {
      throw new Error(`Export artifacts require project-relative assets: ${asset.assetId}`);
    }
    const source = await options.resolveAssetPath(asset.assetId);
    const destination = resolveInside(destinationDir, asset.src.replace(/^\.\//, ""));
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }

  return destinationDir;
}

export function resolveHyperframesRuntimeSource(): string {
  const require = createRequire(import.meta.url);
  return require.resolve("@hyperframes/core/runtime");
}

export async function removeMaterializedArtifact(directory: string): Promise<void> {
  await rm(directory, { force: true, recursive: true });
}

function resolveInside(root: string, relativePath: string): string {
  if (!relativePath || relativePath.includes("\\") || relativePath.startsWith("/")) {
    throw new Error("Artifact path must be relative");
  }
  const destination = resolve(root, relativePath);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!destination.startsWith(prefix)) throw new Error("Artifact path escapes its destination");
  return destination;
}

async function atomicWriteFile(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporaryPath, path);
}
