import { contextBridge, ipcRenderer, webUtils } from "electron";

const invoke = <T>(channel: string, payload?: unknown): Promise<T> =>
  ipcRenderer.invoke(channel, payload) as Promise<T>;

const subscribe = <T>(channel: string, callback: (value: T) => void) => {
  const listener = (_event: Electron.IpcRendererEvent, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

const bridge = {
  system: {
    preflight: () => invoke("system:preflight"),
    revealLogs: () => invoke("system:revealLogs"),
    setPresentationMode: (enabled: boolean) => invoke("system:setPresentationMode", { enabled }),
    onPresentationModeChange: (callback: (enabled: boolean) => void) =>
      subscribe("system:presentation-mode-changed", callback),
    completeClose: (input: unknown) => invoke("system:close-ready", input),
    onPrepareClose: (callback: (request: unknown) => void) =>
      subscribe("system:prepare-close", callback)
  },
  cli: {
    ready: () => invoke("cli:renderer-ready"),
    updateEditorContext: (input: unknown) => invoke("cli:updateEditorContext", input),
    completeFlush: (input: unknown) => invoke("cli:flush-ready", input),
    onFlushRequest: (callback: (request: unknown) => void) => subscribe("cli:flush-request", callback),
    onProjectUpdate: (callback: (project: unknown) => void) => subscribe("cli:project-update", callback),
    onProposalResolved: (callback: (result: unknown) => void) => subscribe("cli:proposal-resolved", callback)
  },
  projects: {
    list: () => invoke("projects:list"),
    create: (name: string) => invoke("projects:create", { name }),
    open: (projectId: string) => invoke("projects:open", { projectId }),
    commit: (input: unknown) => invoke("projects:commit", input),
    history: (projectId: string) => invoke("projects:history", { projectId }),
    restore: (projectId: string, versionId: string) =>
      invoke("projects:restore", { projectId, versionId }),
    reveal: (projectId: string) => invoke("projects:reveal", { projectId })
  },
  assets: {
    importDialog: (projectId: string) => invoke("assets:importDialog", { projectId }),
    importDropped: (projectId: string, files: File[]) =>
      invoke("assets:importDropped", {
        projectId,
        paths: files.map((file) => webUtils.getPathForFile(file)).filter(Boolean)
      }),
    search: (provider: string, query: string) => invoke("assets:search", { provider, query }),
    insertRemote: (projectId: string, result: unknown) =>
      invoke("assets:insertRemote", { projectId, result }),
    status: (projectId: string) => invoke("assets:status", { projectId }),
    reveal: (projectId: string, assetId: string) => invoke("assets:reveal", { projectId, assetId }),
    repair: (projectId: string, assetId: string) => invoke("assets:repair", { projectId, assetId }),
    getSettings: () => invoke("assets:getSettings"),
    saveSettings: (input: unknown) => invoke("assets:saveSettings", input)
  },
  agent: {
    getStatus: () => invoke("agent:status"),
    getProposal: (projectId: string) => invoke("agent:getProposal", { projectId }),
    login: () => invoke("agent:login"),
    run: (input: unknown) => invoke("agent:run", input),
    cancel: () => invoke("agent:cancel"),
    resolveProposal: (input: unknown) => invoke("agent:resolveProposal", input),
    onEvent: (callback: (event: unknown) => void) => subscribe("agent:event", callback)
  },
  voice: {
    prepare: () => invoke("voice:prepare"),
    transcribe: (samples: ArrayBuffer) => invoke("voice:transcribe", { samples, sampleRate: 16_000 }),
    cancel: () => invoke("voice:cancel")
  },
  compositions: {
    create: (input: unknown) => invoke("compositions:create", input),
    update: (input: unknown) => invoke("compositions:update", input),
    refresh: (input: unknown) => invoke("compositions:refresh", input),
    preview: (projectId: string, composition: unknown) =>
      invoke("compositions:preview", { projectId, composition })
  },
  renders: {
    start: (input: unknown) => invoke("renders:start", input),
    cancel: (jobId: string) => invoke("renders:cancel", { jobId }),
    onUpdate: (callback: (job: unknown) => void) => subscribe("renders:update", callback)
  }
};

contextBridge.exposeInMainWorld("eac", bridge);
