import type { AgentProposalV1 } from "@eac/model";
import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { Check, X } from "lucide-react";
import { compositionsOf, projectIdOf } from "../project-shape";
import { useWorkspaceStore } from "../store";

const proposalSummary = (proposal: AgentProposalV1): string =>
  String((proposal as unknown as Record<string, unknown>).summary ?? "Review the staged canvas changes");

const operationCount = (proposal: AgentProposalV1): number => {
  const operations = (proposal as unknown as Record<string, unknown>).operations;
  return Array.isArray(operations) ? operations.length : 0;
};

export function ProposalReview() {
  const snapshot = useWorkspaceStore((state) => state.snapshot);
  const proposal = useWorkspaceStore((state) => state.proposal);
  const set = useWorkspaceStore((state) => state.set);

  if (!snapshot || !proposal) return null;

  const resolve = async (accept: boolean) => {
    try {
      const result = await window.eac.agent.resolveProposal({
        projectId: projectIdOf(snapshot),
        proposalId: String(proposal.id),
        accept
      });
      if (result) {
        const state = useWorkspaceStore.getState();
        const api = state.excalidrawApi;
        // Replace the amber ghost with the saved base, then capture the
        // accepted operation group exactly once in Excalidraw's undo stack.
        api?.updateScene({
          elements: snapshot.elements as never,
          captureUpdate: CaptureUpdateAction.NEVER
        });
        api?.addFiles(result.files as never);
        api?.updateScene({
          elements: result.snapshot.elements as never,
          captureUpdate: CaptureUpdateAction.IMMEDIATELY
        });
        const activeId = state.activeComposition?.id;
        const activeComposition = activeId
          ? compositionsOf(result.snapshot).find((composition) => composition.id === activeId) ?? null
          : null;
        set({
          snapshot: result.snapshot,
          hydratedFiles: result.files,
          proposal: null,
          activeComposition,
          error: null
        });
      } else {
        set({ proposal: null });
      }
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <aside className="proposal-review" aria-label="Staged agent changes">
      <div className="proposal-kicker">
        <span className="proposal-pulse" aria-hidden="true" />
        STAGED CHANGE
      </div>
      <strong>{proposalSummary(proposal)}</strong>
      <p>
        {operationCount(proposal)} operation{operationCount(proposal) === 1 ? "" : "s"} · the
        saved canvas is unchanged
      </p>
      <div className="proposal-actions">
        <button type="button" className="secondary-button" onClick={() => void resolve(false)}>
          <X size={16} /> Reject
        </button>
        <button type="button" className="accept-button" onClick={() => void resolve(true)}>
          <Check size={16} /> Accept all
        </button>
      </div>
    </aside>
  );
}
