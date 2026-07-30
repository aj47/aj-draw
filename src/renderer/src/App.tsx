import { AlertTriangle, LoaderCircle, X } from "lucide-react";
import { useEffect } from "react";
import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { CanvasWorkspace } from "./components/CanvasWorkspace";
import { ProjectHome } from "./components/ProjectHome";
import { currentCliEditorContext } from "./cli-context";
import { compositionsOf } from "./project-shape";
import { useWorkspaceStore } from "./store";

export function App() {
  const booting = useWorkspaceStore((state) => state.booting);
  const snapshot = useWorkspaceStore((state) => state.snapshot);
  const loadEpoch = useWorkspaceStore((state) => state.loadEpoch);
  const error = useWorkspaceStore((state) => state.error);
  const presentationMode = useWorkspaceStore((state) => state.presentationMode);
  const loadProjects = useWorkspaceStore((state) => state.loadProjects);
  const handleAgentEvent = useWorkspaceStore((state) => state.handleAgentEvent);
  const set = useWorkspaceStore((state) => state.set);

  useEffect(() => {
    if (!snapshot) return;
    const projectId = snapshot.projectId;
    const versionId = snapshot.versionId;
    void window.eac.agent.getProposal(projectId).then((proposal) => {
      const current = useWorkspaceStore.getState().snapshot;
      if (!current || current.projectId !== projectId || current.versionId !== versionId) return;
      if (proposal && proposal.baseVersionId !== versionId) {
        set({
          proposal: null,
          error: "A staged proposal no longer matches this project version. Reject it from the CLI or regenerate it."
        });
        return;
      }
      set({ proposal });
    }).catch((proposalError) => {
      set({ error: proposalError instanceof Error ? proposalError.message : String(proposalError) });
    });
  }, [snapshot?.projectId, snapshot?.versionId, loadEpoch, set]);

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
    const unsubscribeCliFlush = window.eac.cli.onFlushRequest((request) => {
      void (async () => {
        try {
          await useWorkspaceStore.getState().flushPendingEdits?.();
          const context = currentCliEditorContext();
          if (!context) throw new Error("No canvas is ready in the app");
          await window.eac.cli.completeFlush({ requestId: request.requestId, ok: true, context });
        } catch (flushError) {
          await window.eac.cli.completeFlush({
            requestId: request.requestId,
            ok: false,
            error: flushError instanceof Error ? flushError.message : String(flushError)
          }).catch(() => undefined);
        }
      })();
    });
    const unsubscribeCliProject = window.eac.cli.onProjectUpdate((event) => {
      if (event.kind === "open") {
        useWorkspaceStore.getState().applyOpenProject(event.project);
        return;
      }
      const state = useWorkspaceStore.getState();
      const api = state.excalidrawApi;
      const previous = state.snapshot;
      if (api && previous) {
        api.updateScene({ elements: previous.elements as never, captureUpdate: CaptureUpdateAction.NEVER });
        api.addFiles(event.project.files as never);
        api.updateScene({
          elements: event.project.snapshot.elements as never,
          captureUpdate: CaptureUpdateAction.IMMEDIATELY
        });
      }
      const activeId = state.activeComposition?.id;
      set({
        snapshot: event.project.snapshot,
        hydratedFiles: event.project.files,
        proposal: null,
        activeComposition: activeId
          ? compositionsOf(event.project.snapshot).find((composition) => composition.id === activeId) ?? null
          : null,
        error: null
      });
    });
    const unsubscribeCliProposal = window.eac.cli.onProposalResolved(() => set({ proposal: null }));
    void window.eac.cli.ready().catch((readyError) => {
      set({ error: readyError instanceof Error ? readyError.message : String(readyError) });
    });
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
      unsubscribeCliFlush();
      unsubscribeCliProject();
      unsubscribeCliProposal();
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
      {error && !presentationMode ? (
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
