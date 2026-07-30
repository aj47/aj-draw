import {
  AgentProposalV1Schema,
  AgentScopeSchema,
  CanvasOperationSchema,
  CompositionV1Schema,
  ExcalidrawElementSchema,
  LayerV1Schema,
  ProjectSnapshotV1Schema,
  SCHEMA_VERSION,
  type AgentProposalV1,
  type AgentScope,
  type CanvasOperation,
  type CompositionV1,
  type ExcalidrawElement,
  type ProjectSnapshotV1,
} from "./schemas.js";
import { generateNKeysBetween } from "fractional-indexing";
import { analyzeTextElementLayout } from "./text-layout.js";

export type OperationValidationCode =
  | "STALE_BASE_VERSION"
  | "WRONG_PROJECT"
  | "INVALID_PROPOSAL_STATE"
  | "SCOPE_VIOLATION"
  | "MISSING_ELEMENT"
  | "DUPLICATE_ELEMENT"
  | "MISSING_ASSET"
  | "MISSING_COMPOSITION"
  | "DUPLICATE_COMPOSITION"
  | "MISSING_LAYER"
  | "TEXT_LAYOUT"
  | "INVALID_OPERATION";

export class OperationValidationError extends Error {
  readonly code: OperationValidationCode;
  readonly operationIndex?: number;

  constructor(code: OperationValidationCode, message: string, operationIndex?: number) {
    super(message);
    this.name = "OperationValidationError";
    this.code = code;
    this.operationIndex = operationIndex;
  }
}

export interface ApplyOperationOptions {
  /** Scope is mandatory when applying a bare operation array. */
  scope?: AgentScope;
  /**
   * Allows turn-staged records which have not yet joined snapshot.assets.
   * Existing project assets are authorized from the captured scope, never by
   * their mere presence in the project asset index.
   */
  knownAssetIds?: Iterable<string>;
}

function isProposal(input: AgentProposalV1 | readonly CanvasOperation[]): input is AgentProposalV1 {
  return !Array.isArray(input);
}

function assertElementInViewport(element: ExcalidrawElement, scope: AgentScope, index: number): void {
  const viewport = scope.viewport;
  const right = element.x + element.width;
  const bottom = element.y + element.height;
  const viewportRight = viewport.x + viewport.width;
  const viewportBottom = viewport.y + viewport.height;
  if (
    element.x < viewport.x ||
    element.y < viewport.y ||
    right > viewportRight ||
    bottom > viewportBottom
  ) {
    throw new OperationValidationError(
      "SCOPE_VIOLATION",
      `New element ${element.id} must fit inside the captured viewport`,
      index,
    );
  }
}

function assertMayReadExisting(
  elementId: string,
  scope: AgentScope,
  createdIds: ReadonlySet<string>,
  index: number,
): void {
  if (createdIds.has(elementId) || scope.mode === "full-canvas") return;
  if (!scope.selectedElementIds.includes(elementId)) {
    throw new OperationValidationError(
      "SCOPE_VIOLATION",
      `Operation targets element ${elementId}, which was not in the captured selection`,
      index,
    );
  }
}

function assertSourceIdsInScope(
  sourceIds: readonly string[],
  scope: AgentScope,
  createdIds: ReadonlySet<string>,
  index: number,
): void {
  for (const sourceId of sourceIds) assertMayReadExisting(sourceId, scope, createdIds, index);
}

function getElement(
  elements: readonly ExcalidrawElement[],
  elementId: string,
  index: number,
): ExcalidrawElement {
  const element = elements.find((candidate) => candidate.id === elementId && !candidate.isDeleted);
  if (!element) {
    throw new OperationValidationError(
      "MISSING_ELEMENT",
      `Element ${elementId} does not exist`,
      index,
    );
  }
  return element;
}

function ensureKnownAsset(
  assetId: string,
  assets: ReadonlySet<string>,
  index: number,
): void {
  if (!assets.has(assetId)) {
    throw new OperationValidationError(
      "MISSING_ASSET",
      `Asset ${assetId} was not referenced by the captured scope or staged for this turn`,
      index,
    );
  }
}

function customAssetReferences(
  customData: Readonly<Record<string, unknown>> | undefined,
  index: number,
): string[] {
  if (!customData) return [];
  const references: string[] = [];
  for (const [key, value] of Object.entries(customData)) {
    if (!/assetId$/iu.test(key)) continue;
    if (typeof value !== "string" || !value) {
      throw new OperationValidationError(
        "INVALID_OPERATION",
        `Element customData.${key} must be a non-empty asset ID`,
        index,
      );
    }
    references.push(value);
  }
  return references;
}

function scopeElementAssetReferences(
  element: ExcalidrawElement,
  projectAssetIds: ReadonlySet<string>,
): string[] {
  const references: string[] = [];
  if (typeof element.fileId === "string" && projectAssetIds.has(element.fileId)) {
    references.push(element.fileId);
  }
  for (const [key, value] of Object.entries(element.customData ?? {})) {
    if (/assetId$/iu.test(key) && typeof value === "string" && projectAssetIds.has(value)) {
      references.push(value);
    }
  }
  return references;
}

function assetsAuthorizedByScope(snapshot: ProjectSnapshotV1, scope: AgentScope): Set<string> {
  const projectAssetIds = new Set(Object.keys(snapshot.assets));
  const selectedIds = new Set(scope.selectedElementIds);
  const elements = scope.mode === "full-canvas"
    ? snapshot.elements
    : snapshot.elements.filter((element) => selectedIds.has(element.id));
  const authorized = scope.mode === "full-canvas"
    ? new Set(projectAssetIds)
    : new Set<string>();
  for (const element of elements) {
    if (element.isDeleted) continue;
    for (const assetId of scopeElementAssetReferences(element, projectAssetIds)) authorized.add(assetId);
  }
  for (const compositionId of scope.compositionIds) {
    const composition = snapshot.compositions[compositionId];
    if (!composition) continue;
    for (const layer of composition.layers) {
      if (layer.assetId && projectAssetIds.has(layer.assetId)) authorized.add(layer.assetId);
    }
  }
  return authorized;
}

function assertElementAssetReferences(
  element: ExcalidrawElement,
  allowedAssetIds: ReadonlySet<string>,
  projectAssetIds: ReadonlySet<string>,
  index: number,
  fallbackAssetId?: string,
): void {
  const customReferences = customAssetReferences(element.customData, index);
  for (const assetId of customReferences) ensureKnownAsset(assetId, allowedAssetIds, index);

  const fileId = typeof element.fileId === "string" ? element.fileId : undefined;
  if (fileId && (projectAssetIds.has(fileId) || allowedAssetIds.has(fileId))) {
    ensureKnownAsset(fileId, allowedAssetIds, index);
  }

  if (element.type !== "image") return;
  const primaryCustomReference = typeof element.customData?.assetId === "string"
    ? element.customData.assetId
    : typeof element.customData?.posterAssetId === "string"
      ? element.customData.posterAssetId
      : undefined;
  if (
    !fallbackAssetId &&
    !primaryCustomReference &&
    (!fileId || !allowedAssetIds.has(fileId))
  ) {
    throw new OperationValidationError(
      "MISSING_ASSET",
      `Image element ${element.id} must reference an asset authorized by the captured scope or this turn`,
      index,
    );
  }
}

function assertMayTargetComposition(
  compositionId: string,
  scope: AgentScope,
  createdCompositionIds: ReadonlySet<string>,
  index: number,
): void {
  if (createdCompositionIds.has(compositionId) || scope.compositionIds.includes(compositionId)) return;
  throw new OperationValidationError(
    "SCOPE_VIOLATION",
    `Operation targets composition ${compositionId}, which was not explicitly captured`,
    index,
  );
}

function compositionSourceIds(composition: CompositionV1): Set<string> {
  return new Set([
    ...composition.sourceBindings.map(({ sourceElementId }) => sourceElementId),
    ...composition.layers.flatMap(({ sourceElementIds }) => sourceElementIds),
  ]);
}

function assertSourceIdsInScopeOrComposition(
  sourceIds: readonly string[],
  composition: CompositionV1,
  scope: AgentScope,
  createdIds: ReadonlySet<string>,
  index: number,
): void {
  const existingCompositionSources = compositionSourceIds(composition);
  for (const sourceId of sourceIds) {
    if (!existingCompositionSources.has(sourceId)) {
      assertMayReadExisting(sourceId, scope, createdIds, index);
    }
  }
}

interface NormalizedApplication {
  operations: CanvasOperation[];
  scope: AgentScope;
  allowedAssetIds: Set<string>;
  projectAssetIds: Set<string>;
}

function normalizeApplication(
  snapshot: ProjectSnapshotV1,
  input: AgentProposalV1 | readonly CanvasOperation[],
  options: ApplyOperationOptions,
): NormalizedApplication {
  const projectAssetIds = new Set(Object.keys(snapshot.assets));
  if (isProposal(input)) {
    const proposal = AgentProposalV1Schema.parse(input);
    if (proposal.projectId !== snapshot.projectId) {
      throw new OperationValidationError("WRONG_PROJECT", "Proposal belongs to another project");
    }
    if (proposal.baseVersionId !== snapshot.versionId) {
      throw new OperationValidationError(
        "STALE_BASE_VERSION",
        `Proposal is based on ${proposal.baseVersionId}; current version is ${snapshot.versionId}`,
      );
    }
    if (proposal.status !== "staged") {
      throw new OperationValidationError(
        "INVALID_PROPOSAL_STATE",
        `Only staged proposals can be applied (received ${proposal.status})`,
      );
    }
    const allowedAssetIds = assetsAuthorizedByScope(snapshot, proposal.scope);
    for (const assetId of options.knownAssetIds ?? []) allowedAssetIds.add(assetId);
    for (const assetId of proposal.stagedAssetIds) allowedAssetIds.add(assetId);
    return { operations: proposal.operations, scope: proposal.scope, allowedAssetIds, projectAssetIds };
  }

  if (!options.scope) {
    throw new OperationValidationError(
      "INVALID_OPERATION",
      "A captured scope is required when applying an operation array",
    );
  }
  const scope = AgentScopeSchema.parse(options.scope);
  const allowedAssetIds = assetsAuthorizedByScope(snapshot, scope);
  for (const assetId of options.knownAssetIds ?? []) allowedAssetIds.add(assetId);
  return {
    operations: input.map((operation) => CanvasOperationSchema.parse(operation)),
    scope,
    allowedAssetIds,
    projectAssetIds,
  };
}

function validateInitialScope(snapshot: ProjectSnapshotV1, scope: AgentScope): void {
  const elementIds = new Set(snapshot.elements.filter((element) => !element.isDeleted).map(({ id }) => id));
  for (const selectedId of scope.selectedElementIds) {
    if (!elementIds.has(selectedId)) {
      throw new OperationValidationError(
        "MISSING_ELEMENT",
        `Captured selection contains missing element ${selectedId}`,
      );
    }
  }
  for (const compositionId of scope.compositionIds) {
    if (!snapshot.compositions[compositionId]) {
      throw new OperationValidationError(
        "MISSING_COMPOSITION",
        `Captured composition ${compositionId} does not exist`,
      );
    }
  }
}

/**
 * Fully validates proposal base/scope/invariants by applying it to a detached
 * snapshot. The input is never mutated.
 */
export function validateCanvasOperations(
  snapshotInput: ProjectSnapshotV1,
  input: AgentProposalV1 | readonly CanvasOperation[],
  options: ApplyOperationOptions = {},
): void {
  void applyCanvasOperations(snapshotInput, input, options);
}

/**
 * Applies an ordered operation group to a structured clone. The returned
 * snapshot deliberately keeps the same versionId: persistence assigns a new
 * immutable version only after the user accepts the proposal.
 */
export function applyCanvasOperations(
  snapshotInput: ProjectSnapshotV1,
  input: AgentProposalV1 | readonly CanvasOperation[],
  options: ApplyOperationOptions = {},
): ProjectSnapshotV1 {
  const snapshot = ProjectSnapshotV1Schema.parse(structuredClone(snapshotInput));
  const { operations, scope, allowedAssetIds, projectAssetIds } = normalizeApplication(snapshot, input, options);
  validateInitialScope(snapshot, scope);
  const createdIds = new Set<string>();
  const createdCompositionIds = new Set<string>();
  const affectedTextOperations = new Map<string, number>();

  for (const [index, rawOperation] of operations.entries()) {
    const operation = CanvasOperationSchema.parse(rawOperation);
    switch (operation.kind) {
      case "element.create": {
        if (snapshot.elements.some(({ id }) => id === operation.element.id)) {
          throw new OperationValidationError(
            "DUPLICATE_ELEMENT",
            `Element ${operation.element.id} already exists`,
            index,
          );
        }
        if (scope.mode === "selection" && scope.selectedElementIds.length === 0) {
          assertElementInViewport(operation.element, scope, index);
        }
        assertElementAssetReferences(operation.element, allowedAssetIds, projectAssetIds, index);
        snapshot.elements.push(ExcalidrawElementSchema.parse(operation.element));
        createdIds.add(operation.element.id);
        if (operation.element.type === "text") affectedTextOperations.set(operation.element.id, index);
        break;
      }
      case "element.update": {
        assertMayReadExisting(operation.elementId, scope, createdIds, index);
        const element = getElement(snapshot.elements, operation.elementId, index);
        Object.assign(element, operation.changes);
        if (
          element.type === "text" &&
          ["width", "height", "fontSize", "textAlign"].some((field) =>
            Object.hasOwn(operation.changes, field))
        ) {
          affectedTextOperations.set(element.id, index);
        }
        break;
      }
      case "element.delete": {
        assertMayReadExisting(operation.elementId, scope, createdIds, index);
        const element = getElement(snapshot.elements, operation.elementId, index);
        element.isDeleted = true;
        affectedTextOperations.delete(element.id);
        break;
      }
      case "element.group": {
        for (const elementId of operation.elementIds) {
          assertMayReadExisting(elementId, scope, createdIds, index);
          const element = getElement(snapshot.elements, elementId, index);
          element.groupIds = [operation.groupId, ...(element.groupIds ?? []).filter((id) => id !== operation.groupId)];
        }
        break;
      }
      case "element.reorder": {
        const targetIds = new Set(operation.elementIds);
        if (targetIds.size !== operation.elementIds.length) {
          throw new OperationValidationError(
            "INVALID_OPERATION",
            "Reorder element IDs must be unique",
            index,
          );
        }
        for (const elementId of targetIds) {
          assertMayReadExisting(elementId, scope, createdIds, index);
          getElement(snapshot.elements, elementId, index);
        }
        const needsReference = operation.placement === "before" || operation.placement === "after";
        if (needsReference !== Boolean(operation.referenceElementId)) {
          throw new OperationValidationError(
            "INVALID_OPERATION",
            `${operation.placement} reorder operations ${needsReference ? "require" : "cannot include"} a reference element`,
            index,
          );
        }
        if (operation.referenceElementId) {
          if (targetIds.has(operation.referenceElementId)) {
            throw new OperationValidationError(
              "INVALID_OPERATION",
              "A reorder reference element cannot also be moved",
              index,
            );
          }
          assertMayReadExisting(operation.referenceElementId, scope, createdIds, index);
          getElement(snapshot.elements, operation.referenceElementId, index);
        }

        // Preserve the targets' existing relative order regardless of the
        // order supplied by an agent. This makes multi-element moves stable.
        const moving = snapshot.elements.filter((element) => targetIds.has(element.id));
        const remaining = snapshot.elements.filter((element) => !targetIds.has(element.id));
        let insertionIndex = operation.placement === "front" ? remaining.length : 0;
        if (operation.referenceElementId) {
          const referenceIndex = remaining.findIndex(({ id }) => id === operation.referenceElementId);
          if (referenceIndex < 0) {
            throw new OperationValidationError(
              "MISSING_ELEMENT",
              `Reference element ${operation.referenceElementId} does not exist`,
              index,
            );
          }
          insertionIndex = referenceIndex + (operation.placement === "after" ? 1 : 0);
        }
        snapshot.elements = [
          ...remaining.slice(0, insertionIndex),
          ...moving,
          ...remaining.slice(insertionIndex),
        ];
        const fractionalIndices = generateNKeysBetween(null, null, snapshot.elements.length);
        snapshot.elements.forEach((element, elementIndex) => {
          element.index = fractionalIndices[elementIndex];
        });
        break;
      }
      case "text.replace": {
        assertMayReadExisting(operation.elementId, scope, createdIds, index);
        const element = getElement(snapshot.elements, operation.elementId, index);
        if (element.type !== "text") {
          throw new OperationValidationError(
            "INVALID_OPERATION",
            `Element ${operation.elementId} is not text`,
            index,
          );
        }
        element.text = operation.text;
        element.originalText = operation.text;
        affectedTextOperations.set(element.id, index);
        break;
      }
      case "asset.insert": {
        ensureKnownAsset(operation.assetId, allowedAssetIds, index);
        if (snapshot.elements.some(({ id }) => id === operation.element.id)) {
          throw new OperationValidationError(
            "DUPLICATE_ELEMENT",
            `Element ${operation.element.id} already exists`,
            index,
          );
        }
        if (scope.mode === "selection" && scope.selectedElementIds.length === 0) {
          assertElementInViewport(operation.element, scope, index);
        }
        const element = ExcalidrawElementSchema.parse(operation.element);
        assertElementAssetReferences(element, allowedAssetIds, projectAssetIds, index, operation.assetId);
        element.customData = { ...(element.customData ?? {}), assetId: operation.assetId };
        snapshot.elements.push(element);
        createdIds.add(element.id);
        if (element.type === "text") affectedTextOperations.set(element.id, index);
        break;
      }
      case "asset.replace": {
        assertMayReadExisting(operation.elementId, scope, createdIds, index);
        ensureKnownAsset(operation.assetId, allowedAssetIds, index);
        if (
          operation.fileId &&
          (projectAssetIds.has(operation.fileId) || allowedAssetIds.has(operation.fileId))
        ) {
          ensureKnownAsset(operation.fileId, allowedAssetIds, index);
        }
        const element = getElement(snapshot.elements, operation.elementId, index);
        if (element.type !== "image") {
          throw new OperationValidationError(
            "INVALID_OPERATION",
            `Element ${operation.elementId} is not an image`,
            index,
          );
        }
        // Do not touch x/y/width/height/angle/scale: replacement is in-place.
        element.fileId = operation.fileId ?? operation.assetId;
        element.status = "saved";
        const nextCustomData = { ...(element.customData ?? {}) };
        delete nextCustomData.posterAssetId;
        delete nextCustomData.mediaAssetId;
        delete nextCustomData.mediaKind;
        element.customData = {
          ...nextCustomData,
          assetId: operation.assetId,
          ...(operation.mimeType ? { mimeType: operation.mimeType } : {}),
          ...(operation.naturalWidth ? { naturalWidth: operation.naturalWidth } : {}),
          ...(operation.naturalHeight ? { naturalHeight: operation.naturalHeight } : {}),
        };
        break;
      }
      case "composition.create": {
        if (snapshot.compositions[operation.composition.id]) {
          throw new OperationValidationError(
            "DUPLICATE_COMPOSITION",
            `Composition ${operation.composition.id} already exists`,
            index,
          );
        }
        assertSourceIdsInScope(
          operation.composition.sourceBindings.map(({ sourceElementId }) => sourceElementId),
          scope,
          createdIds,
          index,
        );
        for (const layer of operation.composition.layers) {
          assertSourceIdsInScope(layer.sourceElementIds, scope, createdIds, index);
          if (layer.assetId) ensureKnownAsset(layer.assetId, allowedAssetIds, index);
        }
        snapshot.compositions[operation.composition.id] = CompositionV1Schema.parse(operation.composition);
        createdCompositionIds.add(operation.composition.id);
        break;
      }
      case "composition.update": {
        assertMayTargetComposition(operation.compositionId, scope, createdCompositionIds, index);
        const composition = snapshot.compositions[operation.compositionId];
        if (!composition) {
          throw new OperationValidationError(
            "MISSING_COMPOSITION",
            `Composition ${operation.compositionId} does not exist`,
            index,
          );
        }
        const sourceIds = (operation.changes.sourceBindings ?? composition.sourceBindings).map(
          ({ sourceElementId }) => sourceElementId,
        );
        assertSourceIdsInScopeOrComposition(sourceIds, composition, scope, createdIds, index);
        snapshot.compositions[operation.compositionId] = CompositionV1Schema.parse({
          ...composition,
          ...operation.changes,
          updatedAt: new Date().toISOString(),
        });
        break;
      }
      case "layer.upsert": {
        assertMayTargetComposition(operation.compositionId, scope, createdCompositionIds, index);
        const composition = snapshot.compositions[operation.compositionId];
        if (!composition) {
          throw new OperationValidationError(
            "MISSING_COMPOSITION",
            `Composition ${operation.compositionId} does not exist`,
            index,
          );
        }
        assertSourceIdsInScopeOrComposition(operation.layer.sourceElementIds, composition, scope, createdIds, index);
        if (operation.layer.assetId) ensureKnownAsset(operation.layer.assetId, allowedAssetIds, index);
        const layer = LayerV1Schema.parse(operation.layer);
        const existingIndex = composition.layers.findIndex(({ id }) => id === layer.id);
        if (existingIndex === -1) composition.layers.push(layer);
        else composition.layers[existingIndex] = layer;
        composition.updatedAt = new Date().toISOString();
        snapshot.compositions[operation.compositionId] = CompositionV1Schema.parse(composition);
        break;
      }
      case "layer.delete": {
        assertMayTargetComposition(operation.compositionId, scope, createdCompositionIds, index);
        const composition = snapshot.compositions[operation.compositionId];
        if (!composition) {
          throw new OperationValidationError(
            "MISSING_COMPOSITION",
            `Composition ${operation.compositionId} does not exist`,
            index,
          );
        }
        const layer = composition.layers.find(({ id }) => id === operation.layerId);
        if (!layer) {
          throw new OperationValidationError(
            "MISSING_LAYER",
            `Layer ${operation.layerId} does not exist`,
            index,
          );
        }
        composition.layers = composition.layers.filter(({ id }) => id !== operation.layerId);
        composition.layers = composition.layers.map((candidate) =>
          candidate.parentId === operation.layerId ? { ...candidate, parentId: null } : candidate,
        );
        composition.updatedAt = new Date().toISOString();
        snapshot.compositions[operation.compositionId] = CompositionV1Schema.parse(composition);
        break;
      }
    }
  }

  for (const [elementId, operationIndex] of affectedTextOperations) {
    const element = getElement(snapshot.elements, elementId, operationIndex);
    const issues = analyzeTextElementLayout(element);
    if (issues.length > 0) {
      throw new OperationValidationError(
        "TEXT_LAYOUT",
        `Text element ${elementId} cannot be staged: ${issues.map(({ message }) => message).join("; ")}`,
        operationIndex,
      );
    }
  }

  return ProjectSnapshotV1Schema.parse(snapshot);
}

/** Applies a staged proposal and records the accepted operation group. */
export function acceptAgentProposal(
  snapshot: ProjectSnapshotV1,
  proposalInput: AgentProposalV1,
  acceptedAt = new Date().toISOString(),
): ProjectSnapshotV1 {
  const proposal = AgentProposalV1Schema.parse(proposalInput);
  const next = applyCanvasOperations(snapshot, proposal);
  const affectedCompositionIds = new Set<string>();
  for (const operation of proposal.operations) {
    if (operation.kind === "composition.create") {
      affectedCompositionIds.add(operation.composition.id);
    } else if (
      operation.kind === "composition.update" ||
      operation.kind === "layer.upsert" ||
      operation.kind === "layer.delete"
    ) {
      affectedCompositionIds.add(operation.compositionId);
    }
  }
  for (const compositionId of affectedCompositionIds) {
    const composition = next.compositions[compositionId];
    if (!composition) continue;
    composition.acceptedPromptHistory.push({
      prompt: proposal.summary,
      acceptedAt,
      proposalId: proposal.id,
    });
  }
  next.acceptedAgentOperations.push({
    schemaVersion: SCHEMA_VERSION,
    proposalId: proposal.id,
    summary: proposal.summary,
    operations: proposal.operations,
    acceptedAt,
  });
  return ProjectSnapshotV1Schema.parse(next);
}
