import type { CliEditorContextDto } from "./env";
import { compositionIdOf, projectIdOf, versionIdOf } from "./project-shape";
import { useWorkspaceStore } from "./store";

export function currentCliEditorContext(): CliEditorContextDto | null {
  const state = useWorkspaceStore.getState();
  if (!state.snapshot || !state.excalidrawApi) return null;
  const appState = state.appState ?? state.excalidrawApi.getAppState();
  const zoom = appState.zoom.value;
  return {
    projectId: projectIdOf(state.snapshot),
    versionId: versionIdOf(state.snapshot),
    selectionIds: [...state.selectedIds],
    viewport: {
      x: -appState.scrollX,
      y: -appState.scrollY,
      width: appState.width / zoom,
      height: appState.height / zoom,
      zoom,
    },
    ...(state.activeComposition
      ? { activeCompositionId: compositionIdOf(state.activeComposition) }
      : {}),
  };
}
