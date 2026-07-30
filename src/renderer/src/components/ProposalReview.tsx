import type { AgentProposalV1, ProjectSnapshotV1 } from "@eac/model";
import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { Check, ScanText, X } from "lucide-react";
import { compositionsOf, projectIdOf } from "../project-shape";
import { useWorkspaceStore } from "../store";

const proposalSummary = (proposal: AgentProposalV1): string =>
  String((proposal as unknown as Record<string, unknown>).summary ?? "Review the staged canvas changes");

const operationCount = (proposal: AgentProposalV1): number => {
  const operations = (proposal as unknown as Record<string, unknown>).operations;
  return Array.isArray(operations) ? operations.length : 0;
};

const proposalTouchesText = (proposal: AgentProposalV1, snapshot: ProjectSnapshotV1): boolean => {
  const textElementIds = new Set(
    snapshot.elements.filter((element) => element.type === "text").map((element) => element.id)
  );
  for (const operation of proposal.operations) {
    if (operation.kind === "text.replace") return true;
    if (operation.kind === "element.create" || operation.kind === "asset.insert") {
      if (operation.element.type === "text") return true;
      continue;
    }
    if (operation.kind === "element.update" && textElementIds.has(operation.elementId)) return true;
    if (operation.kind === "layer.upsert" && operation.layer.type === "text") return true;
    if (
      operation.kind === "composition.create" &&
      operation.composition.layers.some((layer) => layer.type === "text")
    ) return true;
  }
  return false;
};

export function ProposalReview() {
  const snapshot = useWorkspaceStore((state) => state.snapshot);
  const proposal = useWorkspaceStore((state) => state.proposal);
  const appState = useWorkspaceStore((state) => state.appState);
  const set = useWorkspaceStore((state) => state.set);

  if (!snapshot || !proposal) return null;
  const includesText = proposalTouchesText(proposal, snapshot);
  const normalZoom = Math.abs((appState?.zoom.value ?? 1) - 1) < 0.005;

  const reviewTextAtNormalZoom = () => {
    const api = useWorkspaceStore.getState().excalidrawApi;
    if (!api) return;
    api.updateScene({
      appState: { ...api.getAppState(), zoom: { value: 1 } } as never,
      captureUpdate: CaptureUpdateAction.NEVER
    });
  };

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
      {includesText ? (
        <div className="proposal-text-check" role="status">
          <ScanText size={16} aria-hidden="true" />
          <span>Inspect every line at 100%. Clipping or overflow blocks acceptance.</span>
          {!normalZoom ? (
            <button type="button" className="secondary-button" onClick={reviewTextAtNormalZoom}>
              Set 100%
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="proposal-actions">
        <button type="button" className="secondary-button" onClick={() => void resolve(false)}>
          <X size={16} /> Reject
        </button>
        <button
          type="button"
          className="accept-button"
          disabled={includesText && !normalZoom}
          title={includesText && !normalZoom ? "Review staged text at 100% before accepting" : undefined}
          onClick={() => void resolve(true)}
        >
          <Check size={16} /> Accept all
        </button>
      </div>
    </aside>
  );
}
