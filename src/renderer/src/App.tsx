import { AlertTriangle, LoaderCircle, X } from "lucide-react";
import { useEffect } from "react";
import { CanvasWorkspace } from "./components/CanvasWorkspace";
import { ProjectHome } from "./components/ProjectHome";
import { useWorkspaceStore } from "./store";

export function App() {
  const booting = useWorkspaceStore((state) => state.booting);
  const snapshot = useWorkspaceStore((state) => state.snapshot);
  const error = useWorkspaceStore((state) => state.error);
  const loadProjects = useWorkspaceStore((state) => state.loadProjects);
  const handleAgentEvent = useWorkspaceStore((state) => state.handleAgentEvent);
  const set = useWorkspaceStore((state) => state.set);

  useEffect(() => {
    void loadProjects();
    void window.eac.system.preflight().then((preflight) => {
      const renderAvailable = preflight.ffmpeg && preflight.ffprobe && preflight.browser;
      set({ renderAvailable });
      if (!renderAvailable) {
        const missing = [
          !preflight.ffmpeg ? "ffmpeg" : null,
          !preflight.ffprobe ? "ffprobe" : null,
          !preflight.browser ? "the bundled render browser" : null
        ].filter((item): item is string => item !== null);
        set({
          error: `Canvas editing is ready, but MP4 export is unavailable because ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing or not executable. Check the configured runtime paths, then restart.`
        });
      }
    }).catch((preflightError) => {
      set({
        renderAvailable: false,
        error: preflightError instanceof Error ? preflightError.message : String(preflightError)
      });
    });
    void window.eac.agent
      .getStatus()
      .then((agentStatus) => set({ agentStatus }))
      .catch((statusError) =>
        set({
          agentStatus: {
            available: false,
            authenticated: false,
            imageGenerationAvailable: false,
            message: statusError instanceof Error ? statusError.message : String(statusError)
          }
        })
      );

    const unsubscribeAgent = window.eac.agent.onEvent(handleAgentEvent);
    const unsubscribeRender = window.eac.renders.onUpdate((renderJob) => set({ renderJob }));
    const unsubscribePrepareClose = window.eac.system.onPrepareClose((request) => {
      void (async () => {
        try {
          await useWorkspaceStore.getState().flushPendingEdits?.();
          await window.eac.system.completeClose({ requestId: request.requestId, ok: true });
        } catch (closeError) {
          const message = closeError instanceof Error ? closeError.message : String(closeError);
          set({ error: `Could not save before closing: ${message}` });
          await window.eac.system.completeClose({
            requestId: request.requestId,
            ok: false,
            error: message
          }).catch(() => undefined);
        }
      })();
    });
    return () => {
      unsubscribeAgent();
      unsubscribeRender();
      unsubscribePrepareClose();
    };
  }, [handleAgentEvent, loadProjects, set]);

  if (booting && !snapshot) {
    return (
      <main className="boot-screen">
        <LoaderCircle className="spinner" size={22} />
        <span>Opening local studio…</span>
      </main>
    );
  }

  return (
    <>
      {snapshot ? <CanvasWorkspace /> : <ProjectHome />}
      {error ? (
        <div className="error-toast" role="alert">
          <AlertTriangle size={17} />
          <span>{error}</span>
          <button type="button" aria-label="Dismiss error" onClick={() => set({ error: null })}>
            <X size={15} />
          </button>
        </div>
      ) : null}
    </>
  );
}
