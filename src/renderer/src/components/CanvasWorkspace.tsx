import {
  CaptureUpdateAction,
  Excalidraw,
  MainMenu,
  Sidebar
} from "@excalidraw/excalidraw";
import { applyCanvasOperations, type AgentProposalV1, type CanvasOperation } from "@eac/model";
import type { AppState, BinaryFiles, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import {
  Clapperboard,
  FolderOpen,
  History,
  PanelRightOpen,
  Play,
  Presentation,
  Save,
  Video
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { currentCliEditorContext } from "../cli-context";
import { compositionsOf, projectIdOf, projectNameOf, versionIdOf } from "../project-shape";
import { useWorkspaceStore } from "../store";
import { AgentComposer } from "./AgentComposer";
import { CompositionDialog, type CompositionSetup } from "./CompositionDialog";
import { PreviewStage } from "./PreviewStage";
import { ProposalReview } from "./ProposalReview";
import { StudioSidebar } from "./StudioSidebar";
import { Timeline } from "./Timeline";

const persistedAppState = (state: AppState): Record<string, unknown> => ({
  viewBackgroundColor: state.viewBackgroundColor,
  scrollX: state.scrollX,
  scrollY: state.scrollY,
  zoom: state.zoom,
  theme: state.theme,
  gridSize: state.gridSize,
  gridStep: state.gridStep,
  gridModeEnabled: state.gridModeEnabled,
  objectsSnapModeEnabled: state.objectsSnapModeEnabled,
  name: state.name
});

const binaryFilesToRecord = (files: BinaryFiles): Record<string, unknown> =>
  Object.fromEntries(Object.entries(files).map(([id, file]) => [id, { ...file }]));

const sceneFingerprint = (scene: {
  elements: readonly OrderedExcalidrawElement[];
  appState: AppState;
  files: BinaryFiles;
}): string => JSON.stringify({
  elements: scene.elements,
  appState: persistedAppState(scene.appState),
  files: Object.values(scene.files)
    .map((file) => [file.id, file.mimeType, file.created, file.dataURL.length])
    .sort(([left], [right]) => String(left).localeCompare(String(right)))
});

const hasSameElementRevisions = (
  liveElements: readonly OrderedExcalidrawElement[],
  persistedElements: readonly { id: string; isDeleted?: boolean; [key: string]: unknown }[]
): boolean => {
  if (liveElements.length !== persistedElements.length) return false;
  const persistedById = new Map(persistedElements.map((element) => [element.id, element]));
  return liveElements.every((element) => {
    const persisted = persistedById.get(element.id);
    return Boolean(
      persisted &&
      persisted.type === element.type &&
      persisted.version === element.version &&
      persisted.versionNonce === element.versionNonce &&
      Boolean(persisted.isDeleted) === Boolean(element.isDeleted)
    );
  });
};

const operationElementIds = (operations: readonly CanvasOperation[]): Set<string> => {
  const ids = new Set<string>();
  for (const operation of operations) {
    if (operation.kind === "element.create" || operation.kind === "asset.insert") {
      ids.add(operation.element.id);
    } else if (
      operation.kind === "element.update" ||
      operation.kind === "element.delete" ||
      operation.kind === "text.replace" ||
      operation.kind === "asset.replace"
    ) {
      ids.add(operation.elementId);
    } else if (operation.kind === "element.group" || operation.kind === "element.reorder") {
      operation.elementIds.forEach((id) => ids.add(id));
    }
  }
  return ids;
};

const stagedSceneElements = (
  snapshot: NonNullable<ReturnType<typeof useWorkspaceStore.getState>["snapshot"]>,
  proposal: AgentProposalV1
): unknown[] => {
  const preview = applyCanvasOperations(snapshot, proposal);
  const affected = operationElementIds(proposal.operations);
  const deleted = new Set(
    proposal.operations
      .filter((operation): operation is Extract<CanvasOperation, { kind: "element.delete" }> =>
        operation.kind === "element.delete"
      )
      .map((operation) => operation.elementId)
  );
  const previewById = new Map(preview.elements.map((element) => [element.id, element]));
  const sourceById = new Map(snapshot.elements.map((element) => [element.id, element]));
  const orderedIds = [
    ...preview.elements.map((element) => element.id),
    ...snapshot.elements.map((element) => element.id).filter((id) => !previewById.has(id))
  ];

  return orderedIds.flatMap((id) => {
    const next = deleted.has(id) ? sourceById.get(id) : previewById.get(id);
    if (!next || (!deleted.has(id) && next.isDeleted)) return [];
    if (!affected.has(id)) return [next];
    const isImage = next.type === "image";
    return [
      {
        ...next,
        isDeleted: false,
        strokeColor: "#bf700d",
        backgroundColor: isImage ? next.backgroundColor : "#fff1d5",
        opacity: deleted.has(id) ? 30 : isImage ? 68 : 82,
        customData: {
          ...(next.customData ?? {}),
          eacProposalId: proposal.id,
          eacStaged: true
        }
      }
    ];
  });
};

export function CanvasWorkspace() {
  const snapshot = useWorkspaceStore((state) => state.snapshot)!;
  const loadEpoch = useWorkspaceStore((state) => state.loadEpoch);
  const hydratedFiles = useWorkspaceStore((state) => state.hydratedFiles);
  const proposal = useWorkspaceStore((state) => state.proposal);
  const agentBusy = useWorkspaceStore((state) => state.agentBusy);
  const activeComposition = useWorkspaceStore((state) => state.activeComposition);
  const presentationMode = useWorkspaceStore((state) => state.presentationMode);
  const renderAvailable = useWorkspaceStore((state) => state.renderAvailable);
  const timelineHeight = useWorkspaceStore((state) => state.timelineHeight);
  const set = useWorkspaceStore((state) => state.set);
  const [compositionDialogOpen, setCompositionDialogOpen] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestScene = useRef<{
    elements: readonly OrderedExcalidrawElement[];
    appState: AppState;
    files: BinaryFiles;
  } | null>(null);
  const initialSceneObserved = useRef(false);
  const commitDrain = useRef<Promise<void> | null>(null);
  const commitQueued = useRef(false);
  const lastCommitError = useRef<Error | null>(null);
  const latestFingerprint = useRef<string | null>(null);
  const lastCommittedFingerprint = useRef<string | null>(null);
  const cliContextTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Proposal previews are rendered through Excalidraw so they remain fully
  // inspectable, but they are not authoritative editor state. Keep a ref in
  // addition to Zustand state so synchronous updateScene/onChange cycles and
  // stale React closures can never feed a ghost scene into autosave.
  const proposalPreviewActive = useRef(false);

  const captureExcalidrawApi = useCallback((api: ExcalidrawImperativeAPI) => {
    useWorkspaceStore.setState({ excalidrawApi: api });
    const context = currentCliEditorContext();
    if (context) void window.eac.cli.updateEditorContext(context).catch(() => undefined);
  }, []);

  useEffect(() => () => {
    if (cliContextTimer.current) clearTimeout(cliContextTimer.current);
  }, []);

  const initialData = useMemo(
    () => ({
      elements: snapshot.elements as never,
      appState: snapshot.appState as never,
      files: Object.fromEntries(
        hydratedFiles.map((file) => [
          file.id,
          {
            id: file.id,
            dataURL: file.dataURL,
            mimeType: file.mimeType,
            created: file.created,
            lastRetrieved: file.lastRetrieved ?? Date.now()
          }
        ])
      ) as never,
      scrollToContent: typeof snapshot.appState.scrollX !== "number"
    }),
    [loadEpoch]
  );

  const commitLatest = useCallback((): Promise<void> => {
    commitQueued.current = true;
    if (commitDrain.current) return commitDrain.current;

    const drain = (async () => {
      while (commitQueued.current) {
        commitQueued.current = false;
        const scene = latestScene.current;
        const current = useWorkspaceStore.getState().snapshot;
        const fingerprint = latestFingerprint.current;
        if (
          !scene ||
          !current ||
          !fingerprint ||
          fingerprint === lastCommittedFingerprint.current ||
          useWorkspaceStore.getState().proposal
        ) continue;

        lastCommitError.current = null;
        try {
          const result = await window.eac.projects.commit({
            projectId: projectIdOf(current),
            baseVersionId: versionIdOf(current),
            cause: "direct-edit",
            scene: {
              elements: [...scene.elements],
              appState: persistedAppState(scene.appState),
              files: binaryFilesToRecord(scene.files)
            }
          });
          lastCommittedFingerprint.current = fingerprint;
          set({ snapshot: result.snapshot, hydratedFiles: result.files, error: null });
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          lastCommitError.current = failure;
          set({ error: failure.message });
          break;
        }

        if (
          latestFingerprint.current !== lastCommittedFingerprint.current &&
          !useWorkspaceStore.getState().proposal
        ) commitQueued.current = true;
      }
    })();
    const tracked = drain.finally(() => {
      if (commitDrain.current === tracked) commitDrain.current = null;
    });
    commitDrain.current = tracked;
    return tracked;
  }, [set]);

  const flushCanvasEdits = useCallback(async (): Promise<void> => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    // A staged proposal is a transient ghost over an already-persisted base;
    // it must never be mistaken for a pending direct edit during teardown.
    if (useWorkspaceStore.getState().proposal) return;

    // Excalidraw may update its internal store one task before delivering the
    // host onChange callback. Read the imperative API at the durability
    // boundary so an immediate project switch or native close cannot flush a
    // stale cached scene after a keyboard edit.
    await new Promise<void>((resolve) => {
      const fallback = setTimeout(resolve, 50);
      requestAnimationFrame(() => {
        clearTimeout(fallback);
        resolve();
      });
    });
    const state = useWorkspaceStore.getState();
    if (state.proposal) return;
    if (state.excalidrawApi) {
      const scene = {
        elements: state.excalidrawApi.getSceneElements(),
        appState: state.excalidrawApi.getAppState(),
        files: state.excalidrawApi.getFiles()
      };
      latestScene.current = scene;
      latestFingerprint.current = sceneFingerprint(scene);
    }
    if (latestFingerprint.current !== lastCommittedFingerprint.current) {
      await commitLatest();
    } else if (commitDrain.current) {
      await commitDrain.current;
    }
    if (
      latestFingerprint.current !== lastCommittedFingerprint.current &&
      lastCommitError.current
    ) throw lastCommitError.current;
  }, [commitLatest]);

  const flushWorkspaceEdits = useCallback(async (): Promise<void> => {
    await flushCanvasEdits();
    await useWorkspaceStore.getState().flushCompositionEdits?.();
  }, [flushCanvasEdits]);

  useEffect(() => {
    initialSceneObserved.current = false;
    latestScene.current = null;
    latestFingerprint.current = null;
    lastCommittedFingerprint.current = null;
    commitQueued.current = false;
    lastCommitError.current = null;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
  }, [loadEpoch]);

  useEffect(() => {
    // Main-process mutations (asset import, proposal acceptance, composition
    // creation) already produced an immutable project version. Adopt the live
    // scene as that version's baseline so Excalidraw's resulting onChange does
    // not create a second, byte-identical direct-edit history entry.
    const api = useWorkspaceStore.getState().excalidrawApi;
    if (!api) return;
    const elements = api.getSceneElements();
    // This effect can run after the user has already changed the scene. Only
    // adopt a main-process version when the live scene still represents that
    // persisted snapshot; otherwise its pending direct edit must be flushed.
    if (!hasSameElementRevisions(elements, snapshot.elements)) return;
    const scene = {
      elements,
      appState: api.getAppState(),
      files: api.getFiles()
    };
    const fingerprint = sceneFingerprint(scene);
    latestScene.current = scene;
    latestFingerprint.current = fingerprint;
    lastCommittedFingerprint.current = fingerprint;
    commitQueued.current = false;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
  }, [snapshot.versionId]);

  useEffect(() => {
    set({ flushPendingEdits: flushWorkspaceEdits });
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      if (useWorkspaceStore.getState().flushPendingEdits === flushWorkspaceEdits) {
        useWorkspaceStore.setState({ flushPendingEdits: null });
      }
    };
  }, [flushWorkspaceEdits, set]);

  useEffect(() => {
    const api = useWorkspaceStore.getState().excalidrawApi;
    if (!api || !proposal) return;
    proposalPreviewActive.current = true;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    commitQueued.current = false;
    try {
      api.updateScene({
        elements: stagedSceneElements(snapshot, proposal) as never,
        captureUpdate: CaptureUpdateAction.NEVER
      });
    } catch (error) {
      proposalPreviewActive.current = false;
      void window.eac.agent.resolveProposal({
        projectId: projectIdOf(snapshot),
        proposalId: proposal.id,
        accept: false
      }).catch(() => undefined);
      set({
        proposal: null,
        error: error instanceof Error ? error.message : "The staged proposal could not be previewed."
      });
      return;
    }
    return () => {
      // Rejecting keeps the same persisted version and needs the original
      // scene restored. Accepting advances the version after deliberately
      // capturing the accepted scene as one undo step, so its cleanup must
      // not overwrite that scene.
      const currentVersion = useWorkspaceStore.getState().snapshot?.versionId;
      if (currentVersion === snapshot.versionId) {
        api.updateScene({
          elements: snapshot.elements as never,
          captureUpdate: CaptureUpdateAction.NEVER
        });
      }
      proposalPreviewActive.current = false;
    };
  }, [proposal, snapshot, set]);

  const createComposition = async (setup: CompositionSetup) => {
    try {
      await flushWorkspaceEdits();
      const state = useWorkspaceStore.getState();
      const api = state.excalidrawApi;
      const current = state.snapshot;
      if (!api || !current) throw new Error("The project closed before composition creation");
      const selectedIds = new Set(state.selectedIds);
      const selected = api.getSceneElements().filter((element) => selectedIds.has(element.id));
      if (selected.length === 0) throw new Error("Select one or more canvas elements first");
      const existingIds = new Set(compositionsOf(current).map((composition) => String(composition.id)));
      const result = await window.eac.compositions.create({
        projectId: projectIdOf(current),
        baseVersionId: versionIdOf(current),
        ...setup,
        sourceElements: selected
      });
      const nextCompositions = compositionsOf(result.snapshot);
      const created = nextCompositions.find((composition) => !existingIds.has(String(composition.id))) ?? nextCompositions.at(-1);
      set({
        snapshot: result.snapshot,
        hydratedFiles: result.files,
        activeComposition: created ?? null,
        playheadMs: 0,
        error: null
      });
      setCompositionDialogOpen(false);
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  const startRender = async () => {
    try {
      if (useWorkspaceStore.getState().proposal) {
        throw new Error("Accept or reject the staged change before exporting");
      }
      await flushWorkspaceEdits();
      const current = useWorkspaceStore.getState().snapshot;
      const composition = useWorkspaceStore.getState().activeComposition;
      if (!current || !composition) throw new Error("Open a composition before exporting");
      const renderJob = await window.eac.renders.start({
        projectId: projectIdOf(current),
        compositionId: String(composition.id)
      });
      set({ renderJob });
      useWorkspaceStore.getState().excalidrawApi?.toggleSidebar({ name: "studio", tab: "activity" });
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  const enterPresentationMode = useCallback(() => {
    if (proposal || agentBusy) {
      useWorkspaceStore.getState().excalidrawApi?.setToast({
        message: proposal
          ? "Accept or reject the staged change before presenting."
          : "Stop the active agent turn before presenting."
      });
      return;
    }
    setCompositionDialogOpen(false);
    useWorkspaceStore.getState().excalidrawApi?.toggleSidebar({ name: null, force: false });
    set({ presentationMode: true, cleanPreview: false });
    void window.eac.system.setPresentationMode(true).catch((error) => {
      set({
        presentationMode: false,
        error: error instanceof Error ? error.message : "Could not enter presentation mode."
      });
    });
  }, [agentBusy, proposal, set]);

  useEffect(() => window.eac.system.onPresentationModeChange((enabled) => {
    set({ presentationMode: enabled });
  }), [set]);

  useEffect(() => {
    if (!presentationMode) return;
    const exitPresentationMode = () => {
      set({ presentationMode: false });
      void window.eac.system.setPresentationMode(false).catch(() => undefined);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      exitPresentationMode();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [presentationMode, set]);

  return (
    <main
      className={`workspace ${activeComposition ? "has-composition" : ""} ${proposal ? "has-proposal" : ""} ${presentationMode ? "is-presenting" : ""}`}
      style={{ "--timeline-height": `${timelineHeight}px` } as CSSProperties}
      onDragOver={(event) => {
        if ([...event.dataTransfer.items].some((item) => item.kind === "file")) event.preventDefault();
      }}
      onDrop={async (event) => {
        const files = [...event.dataTransfer.files];
        if (!files.some((file) => file.type.startsWith("video/") || file.type.startsWith("audio/"))) return;
        event.preventDefault();
        if (proposal || agentBusy) {
          useWorkspaceStore.getState().excalidrawApi?.setToast({
            message: proposal
              ? "Accept or reject the staged change before importing media."
              : "Stop the active agent turn before importing media."
          });
          return;
        }
        try {
          await flushWorkspaceEdits();
          const result = await window.eac.assets.importDropped(projectIdOf(snapshot), files);
          set({ snapshot: result.snapshot, hydratedFiles: result.files });
          const api = useWorkspaceStore.getState().excalidrawApi;
          api?.addFiles(result.files as never);
          api?.updateScene({
            elements: result.snapshot.elements as never,
            captureUpdate: CaptureUpdateAction.IMMEDIATELY
          });
        } catch (error) {
          set({ error: error instanceof Error ? error.message : String(error) });
        }
      }}
    >
      <div className="workspace-stage-row">
        <section className="canvas-shell" aria-label="Infinite canvas">
          <Excalidraw
            key={`${projectIdOf(snapshot)}-${loadEpoch}`}
            name={projectNameOf(snapshot)}
            initialData={initialData}
            autoFocus
            handleKeyboardGlobally
            viewModeEnabled={Boolean(proposal) || presentationMode}
            zenModeEnabled={presentationMode}
            aiEnabled={false}
            UIOptions={{
              canvasActions: {
                export: false,
                saveAsImage: false,
                loadScene: false,
                saveToActiveFile: false,
                clearCanvas: false,
                toggleTheme: true,
                changeViewBackgroundColor: true
              },
              tools: { image: true },
              dockedSidebarBreakpoint: 900
            }}
            excalidrawAPI={captureExcalidrawApi}
            onChange={(elements, appState, files) => {
              set({
                appState,
                files,
                selectedIds: Object.entries(appState.selectedElementIds)
                  .filter(([, selected]) => selected)
                  .map(([id]) => id)
              });
              const reviewActive = proposalPreviewActive.current || Boolean(
                useWorkspaceStore.getState().proposal
              );
              if (reviewActive) return;

              latestScene.current = { elements, appState, files };
              latestFingerprint.current = sceneFingerprint(latestScene.current);
              if (cliContextTimer.current) clearTimeout(cliContextTimer.current);
              cliContextTimer.current = setTimeout(() => {
                const context = currentCliEditorContext();
                if (context) void window.eac.cli.updateEditorContext(context).catch(() => undefined);
              }, 80);
              if (
                !initialSceneObserved.current &&
                hasSameElementRevisions(elements, snapshot.elements)
              ) {
                initialSceneObserved.current = true;
                lastCommittedFingerprint.current = latestFingerprint.current;
                return;
              }
              initialSceneObserved.current = true;
              if (latestFingerprint.current === lastCommittedFingerprint.current) return;
              if (saveTimer.current) clearTimeout(saveTimer.current);
              saveTimer.current = setTimeout(() => {
                saveTimer.current = null;
                void commitLatest();
              }, 750);
            }}
            onPointerUpdate={({ button }) => {
              if (
                button === "up" &&
                saveTimer.current &&
                !proposalPreviewActive.current &&
                !useWorkspaceStore.getState().proposal
              ) {
                clearTimeout(saveTimer.current);
                saveTimer.current = null;
                void commitLatest();
              }
            }}
            renderTopRightUI={() => presentationMode ? null : (
              <div className="canvas-actions">
                <Sidebar.Trigger
                  name="studio"
                  tab="assets"
                  title="Open Image Studio"
                  aria-label="Open Image Studio"
                  icon={<PanelRightOpen size={16} />}
                >
                  <span className="canvas-action-label">Studio</span>
                </Sidebar.Trigger>
                <button
                  type="button"
                  aria-label="Present canvas"
                  title="Hide all UI and present the canvas"
                  disabled={Boolean(proposal) || agentBusy}
                  onClick={enterPresentationMode}
                >
                  <Presentation size={15} />
                  <span className="canvas-action-label">Present</span>
                </button>
                <button
                  type="button"
                  aria-label="Animate"
                  title="Create animation"
                  disabled={Boolean(proposal)}
                  onClick={() => {
                    if (useWorkspaceStore.getState().selectedIds.length === 0) {
                      useWorkspaceStore.getState().excalidrawApi?.setToast({
                        message: "Select one or more elements to create a composition."
                      });
                      return;
                    }
                    setCompositionDialogOpen(true);
                  }}
                >
                  <Clapperboard size={15} />
                  <span className="canvas-action-label">Animate</span>
                </button>
                <button
                  type="button"
                  aria-label="Open clean preview"
                  title="Open clean preview"
                  disabled={!activeComposition}
                  onClick={() => activeComposition && set({ cleanPreview: true })}
                >
                  <Play size={15} />
                  <span className="canvas-action-label">Preview</span>
                </button>
                <button
                  type="button"
                  aria-label="Export MP4"
                  disabled={!activeComposition || !renderAvailable || Boolean(proposal)}
                  title={renderAvailable ? "Export MP4" : "MP4 export runtime is unavailable"}
                  onClick={() => void startRender()}
                >
                  <Video size={15} />
                  <span className="canvas-action-label">Export MP4</span>
                </button>
              </div>
            )}
          >
            {!presentationMode ? <MainMenu>
              <MainMenu.Group title="Project">
                <MainMenu.Item
                  icon={<FolderOpen size={16} />}
                  onSelect={() => {
                    if (agentBusy || proposal) {
                      useWorkspaceStore.getState().excalidrawApi?.setToast({
                        message: proposal
                          ? "Accept or reject the staged change before leaving the project."
                          : "Stop the active agent turn before leaving the project."
                      });
                      return;
                    }
                    void flushWorkspaceEdits()
                      .then(() => set({ snapshot: null, activeComposition: null }))
                      .catch((error) => set({
                        error: error instanceof Error ? error.message : String(error)
                      }));
                  }}
                >
                  Project library
                </MainMenu.Item>
                <MainMenu.Item
                  icon={<Save size={16} />}
                  onSelect={() => void commitLatest()}
                >
                  Save version
                </MainMenu.Item>
                <MainMenu.Item
                  icon={<History size={16} />}
                  onSelect={() =>
                    useWorkspaceStore.getState().excalidrawApi?.toggleSidebar({
                      name: "studio",
                      tab: "history"
                    })
                  }
                >
                  Version history
                </MainMenu.Item>
              </MainMenu.Group>
              <MainMenu.Separator />
              <MainMenu.Group title="Local files">
                <MainMenu.Item
                  icon={<FolderOpen size={16} />}
                  onSelect={() => void window.eac.projects.reveal(projectIdOf(snapshot))}
                >
                  Reveal project in Finder
                </MainMenu.Item>
              </MainMenu.Group>
            </MainMenu> : null}
            {!presentationMode ? <StudioSidebar /> : null}
          </Excalidraw>
          {proposal && !presentationMode ? <div className="proposal-canvas-wash" aria-hidden="true" /> : null}
        </section>
        {activeComposition && !presentationMode ? <PreviewStage composition={activeComposition} /> : null}
      </div>
      {!presentationMode ? (
        <>
          {activeComposition ? <Timeline composition={activeComposition} /> : null}
          <AgentComposer />
          <ProposalReview />
          <CompositionDialog
            open={compositionDialogOpen}
            selectionCount={useWorkspaceStore.getState().selectedIds.length}
            onClose={() => setCompositionDialogOpen(false)}
            onCreate={createComposition}
          />
        </>
      ) : null}
    </main>
  );
}
