import type {
  AgentProposalV1,
  CompositionV1,
  ProjectSnapshotV1,
  RenderJobRecord
} from "@eac/model";
import type { AppState, BinaryFiles, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { create } from "zustand";
import type {
  AgentEventDto,
  AgentStatusDto,
  AssetSearchResultDto,
  BinaryFileDto,
  ProjectSummaryDto
} from "./env";

export type StudioTab = "assets" | "compositions" | "history" | "activity";

type WorkspaceState = {
  booting: boolean;
  error: string | null;
  projects: ProjectSummaryDto[];
  snapshot: ProjectSnapshotV1 | null;
  loadEpoch: number;
  hydratedFiles: BinaryFileDto[];
  excalidrawApi: ExcalidrawImperativeAPI | null;
  appState: AppState | null;
  files: BinaryFiles;
  selectedIds: string[];
  studioOpen: boolean;
  studioTab: StudioTab;
  scope: "selection" | "fullCanvas";
  prompt: string;
  agentStatus: AgentStatusDto | null;
  agentBusy: boolean;
  agentTranscript: string;
  proposal: AgentProposalV1 | null;
  activeComposition: CompositionV1 | null;
  cleanPreview: boolean;
  presentationMode: boolean;
  timelineHeight: number;
  playheadMs: number;
  assetSearch: AssetSearchResultDto[];
  assetSearchBusy: boolean;
  renderAvailable: boolean;
  renderJob: RenderJobRecord | null;
  flushPendingEdits: (() => Promise<void>) | null;
  flushCompositionEdits: (() => Promise<void>) | null;
  set: (patch: Partial<Omit<WorkspaceState, "set">>) => void;
  loadProjects: () => Promise<void>;
  openProject: (projectId: string) => Promise<void>;
  createProject: (name: string) => Promise<void>;
  applyOpenProject: (result: {
    snapshot: ProjectSnapshotV1;
    files: BinaryFileDto[];
    recoveredFromVersionId?: string;
  }) => void;
  searchAssets: (provider: "brandfetch" | "pexels" | "brightdata", query: string) => Promise<void>;
  handleAgentEvent: (event: AgentEventDto) => void;
};

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  booting: true,
  error: null,
  projects: [],
  snapshot: null,
  loadEpoch: 0,
  hydratedFiles: [],
  excalidrawApi: null,
  appState: null,
  files: {},
  selectedIds: [],
  studioOpen: false,
  studioTab: "assets",
  scope: "selection",
  prompt: "",
  agentStatus: null,
  agentBusy: false,
  agentTranscript: "",
  proposal: null,
  activeComposition: null,
  cleanPreview: false,
  presentationMode: false,
  timelineHeight: 252,
  playheadMs: 0,
  assetSearch: [],
  assetSearchBusy: false,
  renderAvailable: false,
  renderJob: null,
  flushPendingEdits: null,
  flushCompositionEdits: null,
  set: (patch) => set(patch),
  loadProjects: async () => {
    try {
      const projects = await window.eac.projects.list();
      set({ projects, booting: false, error: null });
    } catch (error) {
      set({ booting: false, error: error instanceof Error ? error.message : String(error) });
    }
  },
  openProject: async (projectId) => {
    set({ booting: true, error: null });
    try {
      const result = await window.eac.projects.open(projectId);
      get().applyOpenProject(result);
    } catch (error) {
      set({ booting: false, error: error instanceof Error ? error.message : String(error) });
    }
  },
  createProject: async (name) => {
    set({ booting: true, error: null });
    try {
      const result = await window.eac.projects.create(name);
      get().applyOpenProject(result);
      void get().loadProjects();
    } catch (error) {
      set({ booting: false, error: error instanceof Error ? error.message : String(error) });
    }
  },
  applyOpenProject: ({ snapshot, files, recoveredFromVersionId }) => {
    set({
      snapshot,
      loadEpoch: get().loadEpoch + 1,
      hydratedFiles: files,
      excalidrawApi: null,
      appState: null,
      files: {},
      selectedIds: [],
      booting: false,
      error: recoveredFromVersionId
        ? "Project HEAD was damaged. The newest valid immutable version was recovered."
        : null,
      proposal: null,
      activeComposition: null,
      presentationMode: false,
      agentTranscript: ""
    });
  },
  searchAssets: async (provider, query) => {
    set({ assetSearchBusy: true, error: null });
    try {
      const assetSearch = await window.eac.assets.search(provider, query);
      set({ assetSearch, assetSearchBusy: false });
    } catch (error) {
      set({
        assetSearchBusy: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  },
  handleAgentEvent: (event) => {
    if (event.type === "started") set({ agentBusy: true, error: null });
    if (event.type === "status") set({ agentTranscript: event.message });
    if (event.type === "delta") {
      set({ agentTranscript: `${get().agentTranscript}${event.text}` });
    }
    if (event.type === "rate-limit") {
      const current = get().agentStatus;
      if (current) set({ agentStatus: { ...current, rateLimitPercent: event.percent } });
    }
    if (event.type === "proposal") {
      const stagedFiles = event.files ?? [];
      if (stagedFiles.length > 0) {
        get().excalidrawApi?.addFiles(stagedFiles as never);
      }
      const byId = new Map(get().hydratedFiles.map((file) => [file.id, file]));
      stagedFiles.forEach((file) => byId.set(file.id, file));
      set({
        proposal: event.proposal,
        agentBusy: false,
        hydratedFiles: [...byId.values()]
      });
    }
    if (event.type === "completed") set({ agentBusy: false, scope: "selection" });
    if (event.type === "error") set({ agentBusy: false, error: event.message, scope: "selection" });
  }
}));
