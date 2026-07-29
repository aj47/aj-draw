import type { AssetRecord, CompositionV1, ProjectSnapshotV1 } from "@eac/model";

type UnknownRecord = Record<string, unknown>;

export const projectIdOf = (snapshot: ProjectSnapshotV1): string => {
  return String(snapshot.projectId);
};

export const projectNameOf = (snapshot: ProjectSnapshotV1): string => {
  return String(snapshot.name ?? "Untitled project");
};

export const versionIdOf = (snapshot: ProjectSnapshotV1): string => {
  return String(snapshot.versionId);
};

export const sceneOf = (snapshot: ProjectSnapshotV1) => ({
  elements: snapshot.elements,
  appState: snapshot.appState
});

export const assetsOf = (snapshot: ProjectSnapshotV1): AssetRecord[] => {
  const value = snapshot.assets as unknown;
  if (Array.isArray(value)) return value as AssetRecord[];
  return Object.values((value ?? {}) as Record<string, AssetRecord>);
};

export const compositionsOf = (snapshot: ProjectSnapshotV1): CompositionV1[] => {
  const value = snapshot.compositions as unknown;
  if (Array.isArray(value)) return value as CompositionV1[];
  return Object.values((value ?? {}) as Record<string, CompositionV1>);
};

export const compositionIdOf = (composition: CompositionV1): string => String(composition.id);

export const compositionNameOf = (composition: CompositionV1): string =>
  String((composition as unknown as UnknownRecord).name ?? "Untitled composition");
