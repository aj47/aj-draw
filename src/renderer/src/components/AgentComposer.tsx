import { CircleStop, CornerDownLeft, Globe2, MousePointer2, Sparkles } from "lucide-react";
import { useMemo } from "react";
import { projectIdOf, versionIdOf } from "../project-shape";
import { useWorkspaceStore } from "../store";

export function AgentComposer() {
  const snapshot = useWorkspaceStore((state) => state.snapshot);
  const api = useWorkspaceStore((state) => state.excalidrawApi);
  const appState = useWorkspaceStore((state) => state.appState);
  const prompt = useWorkspaceStore((state) => state.prompt);
  const scope = useWorkspaceStore((state) => state.scope);
  const selectedIds = useWorkspaceStore((state) => state.selectedIds);
  const busy = useWorkspaceStore((state) => state.agentBusy);
  const proposal = useWorkspaceStore((state) => state.proposal);
  const status = useWorkspaceStore((state) => state.agentStatus);
  const set = useWorkspaceStore((state) => state.set);

  const scopeLabel = scope === "selection" ? "Selection" : "Full canvas";
  const helper = useMemo(() => {
    if (scope === "fullCanvas") return "Agent can inspect and change every element for this turn";
    if (selectedIds.length === 0) return "No selection · creation is limited to the visible viewport";
    return `${selectedIds.length} selected element${selectedIds.length === 1 ? "" : "s"}`;
  }, [scope, selectedIds.length]);

  const submit = async () => {
    if (!snapshot || !api || !appState || !prompt.trim() || busy || proposal) return;
    if (!status?.authenticated) {
      try {
        set({ agentBusy: true, agentTranscript: "Waiting for ChatGPT sign-in…", error: null });
        const login = await window.eac.agent.login();
        const url = login.authUrl ?? login.verificationUrl;
        if (url) window.open(url, "_blank", "noopener,noreferrer");
        let authenticated = false;
        for (let attempt = 0; attempt < 90; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          const nextStatus = await window.eac.agent.getStatus();
          set({ agentStatus: nextStatus });
          if (nextStatus.authenticated) {
            authenticated = true;
            set({ agentBusy: false, agentTranscript: "Codex connected. Send your request when ready." });
            break;
          }
        }
        if (!authenticated) {
          set({
            agentBusy: false,
            error: "ChatGPT sign-in did not finish in time. Complete the browser flow, then try again."
          });
        }
      } catch (error) {
        set({ agentBusy: false, error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    const elements = api.getSceneElements();
    const scopedElements =
      scope === "fullCanvas"
        ? elements
        : elements.filter((element) => selectedIds.includes(element.id));

    set({ agentBusy: true, agentTranscript: "Preparing canvas context…", error: null });
    try {
      await useWorkspaceStore.getState().flushPendingEdits?.();
      const persistedSnapshot = useWorkspaceStore.getState().snapshot;
      const persistedComposition = useWorkspaceStore.getState().activeComposition;
      if (!persistedSnapshot) throw new Error("The project closed before the agent turn started");
      await window.eac.agent.run({
        projectId: projectIdOf(persistedSnapshot),
        baseVersionId: versionIdOf(persistedSnapshot),
        prompt: prompt.trim(),
        scope,
        selectionIds: selectedIds,
        viewport: {
          x: -appState.scrollX,
          y: -appState.scrollY,
          width: appState.width / appState.zoom.value,
          height: appState.height / appState.zoom.value,
          zoom: appState.zoom.value
        },
        elements: [...scopedElements],
        activeCompositionId:
          scope === "fullCanvas" || selectedIds.length > 0 ? persistedComposition?.id : undefined
      });
      set({ prompt: "" });
    } catch (error) {
      set({
        agentBusy: false,
        scope: "selection",
        error: error instanceof Error ? error.message : String(error)
      });
    }
  };

  return (
    <div className={`agent-composer ${scope === "fullCanvas" ? "is-full-scope" : ""}`}>
      <div className="scope-row">
        <button
          className="scope-button"
          type="button"
          aria-label={`Agent scope: ${scopeLabel}`}
          aria-pressed={scope === "fullCanvas"}
          onClick={() => set({ scope: scope === "selection" ? "fullCanvas" : "selection" })}
          disabled={busy || Boolean(proposal)}
        >
          {scope === "selection" ? <MousePointer2 size={14} /> : <Globe2 size={14} />}
          {scopeLabel}
        </button>
        <span>{helper}</span>
        {status?.rateLimitPercent !== undefined ? (
          <span className="rate-limit">{Math.round(status.rateLimitPercent)}% used</span>
        ) : null}
      </div>
      <div className="composer-input-row">
        <Sparkles size={18} className="composer-spark" aria-hidden="true" />
        <textarea
          aria-label="Ask the canvas agent"
          value={prompt}
          rows={1}
          placeholder={status?.authenticated ? "Ask the agent to build, restyle, or animate…" : "Connect Codex to use the agent…"}
          onChange={(event) => set({ prompt: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
          disabled={busy || Boolean(proposal)}
        />
        {busy ? (
          <button
            className="send-button stop"
            type="button"
            aria-label="Stop agent"
            onClick={() => void window.eac.agent.cancel()}
          >
            <CircleStop size={18} />
          </button>
        ) : (
          <button
            className="send-button"
            type="button"
            aria-label="Send to agent"
            onClick={() => void submit()}
            disabled={!prompt.trim() || Boolean(proposal)}
          >
            <CornerDownLeft size={18} />
          </button>
        )}
      </div>
    </div>
  );
}
