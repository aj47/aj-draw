import { describe, expect, it } from "vitest";
import {
  AgentProposalV1Schema,
  AssetRecordSchema,
  CompositionV1Schema,
  ProjectSnapshotV1Schema,
  SCHEMA_VERSION,
  type AgentProposalV1,
  type CanvasOperation,
  type ProjectSnapshotV1,
} from "./schemas.js";
import {
  OperationValidationError,
  acceptAgentProposal,
  applyCanvasOperations,
} from "./operations.js";

const now = "2026-07-28T12:00:00.000Z";

function asset(id: string, hashCharacter: string) {
  return AssetRecordSchema.parse({
    schemaVersion: 1,
    id,
    contentHash: hashCharacter.repeat(64),
    mimeType: "image/png",
    byteLength: 3,
    width: 100,
    height: 100,
    relativePath: `assets/sha256/${hashCharacter.repeat(64)}.png`,
    originalFilename: `${id}.png`,
    source: { provider: "import" },
    createdAt: now,
  });
}

function snapshot(): ProjectSnapshotV1 {
  const firstAsset = asset("asset_old", "a");
  const secondAsset = asset("asset_new", "b");
  return ProjectSnapshotV1Schema.parse({
    schemaVersion: SCHEMA_VERSION,
    projectId: "project_1",
    name: "Test",
    versionId: "version_1",
    parentVersionId: null,
    createdAt: now,
    updatedAt: now,
    commitReason: "create",
    elements: [
      {
        id: "selected",
        type: "image",
        x: 20,
        y: 30,
        width: 400,
        height: 250,
        angle: 0.25,
        scale: [-1, 1],
        fileId: "old-file",
        customData: { assetId: firstAsset.id, keep: true },
      },
      {
        id: "secret",
        type: "text",
        x: 600,
        y: 80,
        width: 100,
        height: 20,
        angle: 0,
        text: "private",
      },
    ],
    appState: { viewBackgroundColor: "#fff" },
    assets: { [firstAsset.id]: firstAsset, [secondAsset.id]: secondAsset },
    compositions: {},
    acceptedAgentOperations: [],
    agentSession: {},
  });
}

function proposal(
  operations: CanvasOperation[],
  overrides: Partial<AgentProposalV1> = {},
): AgentProposalV1 {
  return AgentProposalV1Schema.parse({
    schemaVersion: SCHEMA_VERSION,
    id: "proposal_1",
    projectId: "project_1",
    baseVersionId: "version_1",
    scope: {
      mode: "selection",
      selectedElementIds: ["selected"],
      viewport: { x: 0, y: 0, width: 1000, height: 800 },
    },
    operations,
    stagedAssetIds: [],
    summary: "Test change",
    status: "staged",
    createdAt: now,
    ...overrides,
  });
}

describe("canvas operation contracts", () => {
  it("blocks overflowing text rewrites but allows a paired size correction", () => {
    const source = snapshot();
    Object.assign(source.elements[1]!, {
      originalText: "private",
      fontSize: 20,
      lineHeight: 1.25,
      textAlign: "left",
      verticalAlign: "top",
      autoResize: false,
      width: 180,
      height: 30,
    });
    const scope = {
      mode: "full-canvas" as const,
      selectedElementIds: [],
      compositionIds: [],
      viewport: { x: 0, y: 0, width: 1000, height: 800 },
    };
    const text = "Explain one benchmark result.\nKeep the comparison easy to scan.";

    expect(() => applyCanvasOperations(source, proposal([{
      schemaVersion: 1,
      kind: "text.replace",
      elementId: "secret",
      text,
    }], { scope }))).toThrowError(
      expect.objectContaining({ code: "TEXT_LAYOUT" }),
    );

    const next = applyCanvasOperations(source, proposal([
      {
        schemaVersion: 1,
        kind: "text.replace",
        elementId: "secret",
        text,
      },
      {
        schemaVersion: 1,
        kind: "element.update",
        elementId: "secret",
        changes: { width: 390, height: 58, textAlign: "left" },
      },
    ], { scope }));
    expect(next.elements[1]).toMatchObject({ text, originalText: text, width: 390, height: 58 });
  });

  it("reorders elements semantically while preserving valid fractional indices", () => {
    const source = snapshot();
    source.elements.push({
      id: "third",
      type: "rectangle",
      x: 10,
      y: 10,
      width: 20,
      height: 20,
      angle: 0,
    });
    const next = applyCanvasOperations(source, proposal([{
      schemaVersion: 1,
      kind: "element.reorder",
      elementIds: ["selected"],
      placement: "front",
    }]));

    expect(next.elements.map(({ id }) => id)).toEqual(["secret", "third", "selected"]);
    expect(next.elements.every((element) => typeof element.index === "string")).toBe(true);
    expect(next.elements.map(({ index }) => index)).toEqual(
      [...next.elements.map(({ index }) => index)].sort(),
    );
  });

  it("requires reorder references to be captured and distinct from moved elements", () => {
    expect(() => applyCanvasOperations(snapshot(), proposal([{
      schemaVersion: 1,
      kind: "element.reorder",
      elementIds: ["selected"],
      placement: "before",
      referenceElementId: "secret",
    }]))).toThrowError(expect.objectContaining({ code: "SCOPE_VIOLATION" }));

    expect(() => applyCanvasOperations(snapshot(), proposal([{
      schemaVersion: 1,
      kind: "element.reorder",
      elementIds: ["selected"],
      placement: "after",
      referenceElementId: "selected",
    }]))).toThrowError(expect.objectContaining({ code: "INVALID_OPERATION" }));
  });

  it("rejects fields outside the element update allowlist", () => {
    const result = AgentProposalV1Schema.safeParse({
      ...proposal([
        {
          schemaVersion: 1,
          kind: "element.update",
          elementId: "selected",
          changes: { x: 10 },
        },
      ]),
      operations: [
        {
          schemaVersion: 1,
          kind: "element.update",
          elementId: "selected",
          changes: { seed: 999 },
        },
      ],
    });
    expect(result.success).toBe(false);
    expect(AgentProposalV1Schema.safeParse({
      ...proposal([{
        schemaVersion: 1,
        kind: "element.update",
        elementId: "selected",
        changes: { x: 10 },
      }]),
      operations: [{
        schemaVersion: 1,
        kind: "element.update",
        elementId: "selected",
        changes: { customData: { assetId: "asset_new" } },
      }],
    }).success).toBe(false);
  });

  it("rejects stale proposals before changing a snapshot", () => {
    const source = snapshot();
    const stale = proposal(
      [
        {
          schemaVersion: 1,
          kind: "element.delete",
          elementId: "selected",
        },
      ],
      { baseVersionId: "older_version" },
    );
    expect(() => applyCanvasOperations(source, stale)).toThrowError(
      expect.objectContaining<Partial<OperationValidationError>>({ code: "STALE_BASE_VERSION" }),
    );
    expect(source.elements[0]?.isDeleted).not.toBe(true);
  });

  it("prevents selection-scoped operations from touching unselected elements", () => {
    const scoped = proposal([
      {
        schemaVersion: 1,
        kind: "text.replace",
        elementId: "secret",
        text: "leaked",
      },
    ]);
    expect(() => applyCanvasOperations(snapshot(), scoped)).toThrowError(
      expect.objectContaining<Partial<OperationValidationError>>({ code: "SCOPE_VIOLATION" }),
    );
  });

  it("allows an empty selection to create only inside the captured viewport", () => {
    const create = (x: number): CanvasOperation => ({
      schemaVersion: 1,
      kind: "element.create",
      element: { id: `new_${x}`, type: "rectangle", x, y: 10, width: 50, height: 50, angle: 0 },
    });
    const emptyScope = {
      mode: "selection" as const,
      selectedElementIds: [],
      compositionIds: [],
      viewport: { x: 0, y: 0, width: 100, height: 100 },
    };
    const next = applyCanvasOperations(snapshot(), proposal([create(10)], { scope: emptyScope }));
    expect(next.elements.some(({ id }) => id === "new_10")).toBe(true);
    expect(() =>
      applyCanvasOperations(snapshot(), proposal([create(75)], { scope: emptyScope })),
    ).toThrowError(expect.objectContaining({ code: "SCOPE_VIOLATION" }));
  });

  it("replaces an asset without changing image geometry or unrelated metadata", () => {
    const source = snapshot();
    const before = structuredClone(source.elements[0]);
    const next = applyCanvasOperations(
      source,
      proposal([
        {
          schemaVersion: 1,
          kind: "asset.replace",
          elementId: "selected",
          assetId: "asset_new",
          fileId: "new-file",
          naturalWidth: 2048,
          naturalHeight: 1024,
        },
      ], { stagedAssetIds: ["asset_new"] }),
    );
    const replaced = next.elements[0];
    expect(replaced).toMatchObject({
      x: before?.x,
      y: before?.y,
      width: before?.width,
      height: before?.height,
      angle: before?.angle,
      scale: [-1, 1],
      fileId: "new-file",
      customData: {
        assetId: "asset_new",
        keep: true,
        naturalWidth: 2048,
        naturalHeight: 1024,
      },
    });
    expect(source.elements[0]?.fileId).toBe("old-file");
    expect(next.versionId).toBe(source.versionId);
  });

  it("allows only captured or turn-staged assets", () => {
    const hiddenAssetReplacement = proposal([
      {
        schemaVersion: 1,
        kind: "asset.replace",
        elementId: "selected",
        assetId: "asset_new",
      },
    ]);
    expect(() => applyCanvasOperations(snapshot(), hiddenAssetReplacement)).toThrowError(
      expect.objectContaining({ code: "MISSING_ASSET" }),
    );

    const fullCanvasReplacement = proposal(hiddenAssetReplacement.operations, {
      scope: {
        mode: "full-canvas",
        selectedElementIds: [],
        compositionIds: [],
        viewport: { x: 0, y: 0, width: 1000, height: 800 },
      },
    });
    expect(applyCanvasOperations(snapshot(), fullCanvasReplacement).elements[0]?.customData).toMatchObject({
      assetId: "asset_new",
    });

    const capturedAssetInsert = proposal([
      {
        schemaVersion: 1,
        kind: "asset.insert",
        assetId: "asset_old",
        element: {
          id: "captured_copy",
          type: "image",
          x: 40,
          y: 40,
          width: 100,
          height: 100,
          angle: 0,
          fileId: "file-alias",
          customData: { assetId: "asset_old" },
        },
      },
    ]);
    expect(applyCanvasOperations(snapshot(), capturedAssetInsert).elements).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "captured_copy" })]),
    );
  });

  it("blocks generic element asset-reference bypasses", () => {
    const operations: CanvasOperation[] = [
      {
        schemaVersion: 1,
        kind: "element.create",
        element: {
          id: "hidden_file",
          type: "image",
          x: 40,
          y: 40,
          width: 100,
          height: 100,
          angle: 0,
          fileId: "asset_new",
        },
      },
      {
        schemaVersion: 1,
        kind: "element.create",
        element: {
          id: "hidden_custom_data",
          type: "rectangle",
          x: 40,
          y: 40,
          width: 100,
          height: 100,
          angle: 0,
          customData: { posterAssetId: "asset_new" },
        },
      },
      {
        schemaVersion: 1,
        kind: "asset.insert",
        assetId: "asset_old",
        element: {
          id: "mixed_refs",
          type: "image",
          x: 40,
          y: 40,
          width: 100,
          height: 100,
          angle: 0,
          fileId: "asset_new",
        },
      },
    ];
    for (const operation of operations) {
      expect(() => applyCanvasOperations(snapshot(), proposal([operation]))).toThrowError(
        expect.objectContaining({ code: "MISSING_ASSET" }),
      );
    }
  });

  it("allows only an explicitly captured composition in selection scope", () => {
    const source = snapshot();
    const composition = CompositionV1Schema.parse({
      schemaVersion: 1,
      id: "composition_1",
      name: "Active composition",
      width: 1920,
      height: 1080,
      fps: 30,
      durationMs: 5000,
      background: "#111111",
      runtimeId: "hyperframes",
      sourceBindings: [
        { sourceElementId: "secret", sourceVersionId: "version_1", layerId: "layer_1" },
      ],
      layers: [
        {
          schemaVersion: 1,
          id: "layer_1",
          name: "Bound layer",
          type: "image",
          assetId: "asset_old",
          sourceElementIds: ["secret"],
          zIndex: 0,
          startMs: 0,
          durationMs: 5000,
          sourceInMs: 0,
          playbackRate: 1,
          baseTransform: { x: 0, y: 0, width: 100, height: 100, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1 },
          keyframes: [],
          transitions: [],
        },
      ],
      acceptedPromptHistory: [],
      createdAt: now,
      updatedAt: now,
    });
    source.compositions[composition.id] = composition;
    const upsert: CanvasOperation = {
      schemaVersion: 1,
      kind: "layer.upsert",
      compositionId: composition.id,
      layer: { ...composition.layers[0]!, startMs: 100, durationMs: 4900 },
    };
    const capturedScope = {
      mode: "selection" as const,
      selectedElementIds: [],
      compositionIds: [composition.id],
      viewport: { x: 0, y: 0, width: 1000, height: 800 },
    };
    const capturedProposal = proposal([upsert], { scope: capturedScope });
    const next = applyCanvasOperations(source, capturedProposal);
    expect(next.compositions[composition.id]?.layers[0]?.startMs).toBe(100);
    const accepted = acceptAgentProposal(source, capturedProposal, "2026-07-28T12:05:00.000Z");
    expect(accepted.compositions[composition.id]?.acceptedPromptHistory).toEqual([
      {
        prompt: "Test change",
        acceptedAt: "2026-07-28T12:05:00.000Z",
        proposalId: "proposal_1",
      },
    ]);
    expect(() =>
      applyCanvasOperations(source, proposal([upsert], {
        scope: { ...capturedScope, compositionIds: [] },
      })),
    ).toThrowError(expect.objectContaining({ code: "SCOPE_VIOLATION" }));
  });

  it("applies an ordered group and records one accepted proposal", () => {
    const change = proposal([
      {
        schemaVersion: 1,
        kind: "element.create",
        element: { id: "created", type: "rectangle", x: 5, y: 5, width: 20, height: 20, angle: 0 },
      },
      {
        schemaVersion: 1,
        kind: "element.group",
        elementIds: ["selected", "created"],
        groupId: "agent_group",
      },
    ]);
    const next = acceptAgentProposal(snapshot(), change, "2026-07-28T12:01:00.000Z");
    expect(next.elements.find(({ id }) => id === "selected")?.groupIds).toContain("agent_group");
    expect(next.elements.find(({ id }) => id === "created")?.groupIds).toContain("agent_group");
    expect(next.acceptedAgentOperations).toHaveLength(1);
    expect(next.acceptedAgentOperations[0]?.operations).toHaveLength(2);
  });
});
