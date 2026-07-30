import { describe, expect, it } from "vitest";
import type { AgentProposalV1 } from "@eac/model";
import type { CanvasAgentTurnResult } from "../agent/index.js";
import { completedCliPromptResult } from "./prompt-outcome.js";

const result = (status: CanvasAgentTurnResult["status"]): CanvasAgentTurnResult => ({
  projectId: "project_1",
  threadId: "thread_1",
  turnId: "turn_1",
  scope: {
    mode: "full-canvas",
    selectedElementIds: [],
    compositionIds: [],
    viewport: { x: 0, y: 0, width: 100, height: 100 },
  },
  status,
  assistantText: "I staged the requested changes.",
  turn: { id: "turn_1", status, items: [], error: null },
});

const proposal: AgentProposalV1 = {
  schemaVersion: 1,
  id: "proposal_1",
  projectId: "project_1",
  baseVersionId: "version_1",
  scope: result("completed").scope,
  operations: [{
    schemaVersion: 1,
    kind: "element.delete",
    elementId: "element_1",
  }],
  stagedAssetIds: [],
  summary: "Delete one element",
  status: "staged",
  createdAt: new Date(0).toISOString(),
};

describe("completedCliPromptResult", () => {
  it("does not trust a success claim when no proposal exists", () => {
    expect(() => completedCliPromptResult(result("completed"), null)).toThrowError(
      /without calling canvas\.stage_proposal/u,
    );
  });

  it("reports a host-observed staged proposal", () => {
    expect(completedCliPromptResult(result("completed"), proposal)).toMatchObject({
      status: "proposal_staged",
      turnStatus: "completed",
      proposal: { id: "proposal_1" },
    });
  });

  it("reports failed turns honestly when nothing was staged", () => {
    expect(() => completedCliPromptResult(result("failed"), null)).toThrowError(
      /status failed/u,
    );
  });
});
