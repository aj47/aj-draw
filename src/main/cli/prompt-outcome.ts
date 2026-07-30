import type { AgentProposalV1 } from "@eac/model";
import type { CanvasAgentTurnResult } from "../agent/index.js";

/**
 * Converts a Codex turn into a truthful CLI result. Assistant prose is never
 * treated as evidence that a canvas mutation happened; only the main-owned
 * proposal store can establish that outcome.
 */
export function completedCliPromptResult(
  result: CanvasAgentTurnResult,
  proposal: AgentProposalV1 | null,
): Record<string, unknown> {
  if (!proposal) {
    const detail = result.status === "completed"
      ? "The agent completed without calling canvas.stage_proposal. No canvas changes were staged."
      : `The agent turn ended with status ${result.status} before staging a proposal.`;
    throw new Error(detail);
  }
  return {
    projectId: result.projectId,
    turnId: result.turnId,
    status: "proposal_staged",
    turnStatus: result.status,
    assistantText: result.assistantText,
    proposal,
  };
}
