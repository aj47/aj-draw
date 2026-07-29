import { CaptureUpdateAction, Sidebar } from "@excalidraw/excalidraw";
import type { AssetRecord } from "@eac/model";
import {
  AlertTriangle,
  Box,
  Clapperboard,
  Clock3,
  Download,
  ExternalLink,
  FolderOpen,
  FolderInput,
  ImagePlus,
  KeyRound,
  Search,
  Sparkles,
  Wrench
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { assetsOf, compositionsOf, projectIdOf, versionIdOf } from "../project-shape";
import { useWorkspaceStore } from "../store";
import type { AssetSearchResultDto, ProjectSummaryDto } from "../env";

type AnyRecord = Record<string, unknown>;

const assetId = (asset: AssetRecord) => String((asset as unknown as AnyRecord).id);
const assetName = (asset: AssetRecord) =>
  String(
    (asset as unknown as AnyRecord).originalFilename ??
      (asset as unknown as AnyRecord).name ??
      "Untitled asset"
  );
const assetMime = (asset: AssetRecord) => String((asset as unknown as AnyRecord).mimeType ?? "");

function AssetsPanel() {
  const snapshot = useWorkspaceStore((state) => state.snapshot);
  const api = useWorkspaceStore((state) => state.excalidrawApi);
  const searchResults = useWorkspaceStore((state) => state.assetSearch);
  const searchBusy = useWorkspaceStore((state) => state.assetSearchBusy);
  const proposal = useWorkspaceStore((state) => state.proposal);
  const agentBusy = useWorkspaceStore((state) => state.agentBusy);
  const searchAssets = useWorkspaceStore((state) => state.searchAssets);
  const set = useWorkspaceStore((state) => state.set);
  const [provider, setProvider] = useState<"brandfetch" | "pexels" | "brightdata">("pexels");
  const [query, setQuery] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [brandfetchClientId, setBrandfetchClientId] = useState("");
  const [brandfetchApiKey, setBrandfetchApiKey] = useState("");
  const [pexelsApiKey, setPexelsApiKey] = useState("");
  const [brightDataApiKey, setBrightDataApiKey] = useState("");
  const [brandfetchConfigured, setBrandfetchConfigured] = useState(false);
  const [brandfetchApiKeyConfigured, setBrandfetchApiKeyConfigured] = useState(false);
  const [pexelsConfigured, setPexelsConfigured] = useState(false);
  const [brightDataConfigured, setBrightDataConfigured] = useState(false);
  const [brandfetchDirty, setBrandfetchDirty] = useState(false);
  const [brandfetchApiKeyDirty, setBrandfetchApiKeyDirty] = useState(false);
  const [pexelsDirty, setPexelsDirty] = useState(false);
  const [brightDataDirty, setBrightDataDirty] = useState(false);
  const [assetAvailability, setAssetAvailability] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!snapshot) return;
    let active = true;
    void window.eac.assets.status(projectIdOf(snapshot)).then((statuses) => {
      if (active) setAssetAvailability(Object.fromEntries(statuses.map((status) => [status.assetId, status.available])));
    }).catch((error) => {
      if (active) set({ error: error instanceof Error ? error.message : String(error) });
    });
    return () => {
      active = false;
    };
  }, [set, snapshot?.versionId]);
  const assets = snapshot
    ? assetsOf(snapshot).filter((asset) => asset.source.provider !== "proxy" || assetAvailability[asset.id] === false)
    : [];
  const mutationsLocked = Boolean(proposal) || agentBusy;

  if (!snapshot) return null;

  const openSettings = async () => {
    if (settingsOpen) {
      setSettingsOpen(false);
      return;
    }
    try {
      const configured = await window.eac.assets.getSettings();
      setBrandfetchConfigured(configured.brandfetchConfigured);
      setBrandfetchApiKeyConfigured(configured.brandfetchApiKeyConfigured);
      setPexelsConfigured(configured.pexelsConfigured);
      setBrightDataConfigured(configured.brightDataConfigured);
      setBrandfetchClientId("");
      setBrandfetchApiKey("");
      setPexelsApiKey("");
      setBrightDataApiKey("");
      setBrandfetchDirty(false);
      setBrandfetchApiKeyDirty(false);
      setPexelsDirty(false);
      setBrightDataDirty(false);
      setSettingsOpen(true);
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  const applyResult = (result: { snapshot: typeof snapshot; files: Array<{ id: string; dataURL: string; mimeType: string; created: number }> }) => {
    set({ snapshot: result.snapshot, hydratedFiles: result.files });
    api?.addFiles(
      result.files.map((file) => ({
        id: file.id as never,
        dataURL: file.dataURL as never,
        mimeType: file.mimeType as never,
        created: file.created,
        lastRetrieved: Date.now()
      }))
    );
    api?.updateScene({
      elements: result.snapshot.elements as never,
      captureUpdate: CaptureUpdateAction.IMMEDIATELY
    });
  };

  const insertRemote = async (result: AssetSearchResultDto) => {
    if (mutationsLocked) return;
    try {
      await useWorkspaceStore.getState().flushPendingEdits?.();
      applyResult(await window.eac.assets.insertRemote(projectIdOf(snapshot), result));
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <div className="studio-panel assets-panel">
      <section className="studio-section generate-section">
        <div className="studio-section-heading">
          <div>
            <span>IMAGE STUDIO</span>
            <strong>Build from the canvas</strong>
          </div>
          <Sparkles size={17} />
        </div>
        <button
          type="button"
          className="studio-hero-action"
          disabled={mutationsLocked}
          onClick={() => {
            set({
              prompt:
                useWorkspaceStore.getState().selectedIds.length > 0
                  ? "Generate an image using the selected image as a visual reference: "
                  : "Generate an image and place it in the visible viewport: "
            });
          }}
        >
          <ImagePlus size={17} />
          <span>
            <strong>Generate with Codex</strong>
            <small>Uses selected images as references</small>
          </span>
        </button>
        <button
          type="button"
          className="text-action"
          disabled={mutationsLocked}
          onClick={async () => {
            try {
              await useWorkspaceStore.getState().flushPendingEdits?.();
              applyResult(await window.eac.assets.importDialog(projectIdOf(snapshot)));
            } catch (error) {
              set({ error: error instanceof Error ? error.message : String(error) });
            }
          }}
        >
          <FolderInput size={15} /> Import image, video, or audio
        </button>
      </section>

      <section className="studio-section search-section">
        <div className="source-toggle" role="group" aria-label="Asset search provider">
          <button
            type="button"
            className={provider === "pexels" ? "selected" : ""}
            onClick={() => {
              setProvider("pexels");
              set({ assetSearch: [] });
            }}
          >
            Photos
          </button>
          <button
            type="button"
            className={provider === "brandfetch" ? "selected" : ""}
            onClick={() => {
              setProvider("brandfetch");
              set({ assetSearch: [] });
            }}
          >
            Logos
          </button>
          <button
            type="button"
            className={provider === "brightdata" ? "selected" : ""}
            onClick={() => {
              setProvider("brightdata");
              set({ assetSearch: [] });
            }}
          >
            Web
          </button>
        </div>
        <form
          className="asset-search-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (query.trim()) void searchAssets(provider, query.trim());
          }}
        >
          <Search size={15} aria-hidden="true" />
          <input
            aria-label={`Search ${provider === "pexels" ? "Pexels" : provider === "brandfetch" ? "Brandfetch" : "Google Images with Bright Data"}`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={provider === "pexels" ? "Search Pexels photos" : provider === "brandfetch" ? "Search official logos" : "Search Google Images"}
          />
        </form>
        {provider === "brightdata" ? (
          <p className="provider-rights-note">
            <AlertTriangle size={14} aria-hidden="true" />
            Web images may be copyrighted. Verify usage rights before publishing.
          </p>
        ) : null}
        {searchBusy ? <p className="panel-status">Searching local provider connection…</p> : null}
        {searchResults.length > 0 ? (
          <div className="search-grid">
            {searchResults.map((result) => (
              <article key={`${result.provider}-${result.id}`}>
                <img src={result.previewUrl} alt="" loading="lazy" />
                <div>
                  <span title={result.title}>{result.title}</span>
                  <button type="button" disabled={mutationsLocked} onClick={() => void insertRemote(result)}>
                    Add
                  </button>
                </div>
                {result.attribution ? <small>{result.attribution}</small> : null}
              </article>
            ))}
          </div>
        ) : null}
      </section>

      <section className="studio-section project-assets">
        <div className="studio-section-heading compact">
          <strong>Project assets</strong>
          <span>{assets.length}</span>
        </div>
        {assets.length === 0 ? (
          <div className="panel-empty">
            <Box size={19} />
            <p>Imported and generated media stays stable here across versions.</p>
          </div>
        ) : (
          <div className="asset-list">
            {assets.map((asset) => {
              const id = assetId(asset);
              const mime = assetMime(asset);
              const url = `eac-asset://asset/${projectIdOf(snapshot)}/${id}`;
              const available = assetAvailability[id] !== false;
              return (
                <article className={`asset-row ${available ? "" : "is-missing"}`} key={id}>
                  <div className="asset-thumbnail">
                    {!available ? <AlertTriangle size={18} /> : mime.startsWith("image/") ? <img src={url} alt="" /> : <Box size={18} />}
                  </div>
                  <div>
                    <strong title={assetName(asset)}>{assetName(asset)}</strong>
                    <small>{available ? (mime || "media asset") : "Missing local asset"}</small>
                    {asset.source.attribution ? <small title={asset.source.attribution}>{asset.source.attribution}</small> : null}
                  </div>
                  <div className="asset-actions">
                    <button
                      type="button"
                      aria-label={`Reveal ${assetName(asset)}`}
                      title="Reveal in Finder"
                      onClick={() => void window.eac.assets.reveal(projectIdOf(snapshot), id)}
                    >
                      <FolderOpen size={13} />
                    </button>
                    {available ? (
                      <a href={url} download={assetName(asset)} aria-label={`Download ${assetName(asset)}`}>
                        <Download size={14} />
                      </a>
                    ) : (
                      <button
                        type="button"
                        aria-label={`Repair ${assetName(asset)}`}
                        title="Repair missing asset"
                        onClick={async () => {
                          try {
                            const repaired = await window.eac.assets.repair(projectIdOf(snapshot), id);
                            if (!repaired) return;
                            applyResult(repaired);
                            setAssetAvailability((current) => ({ ...current, [id]: true }));
                          } catch (error) {
                            set({ error: error instanceof Error ? error.message : String(error) });
                          }
                        }}
                      >
                        <Wrench size={13} />
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="studio-section provider-settings">
        <button type="button" className="settings-disclosure" onClick={() => void openSettings()}>
          <KeyRound size={14} /> Provider settings
          <span>{settingsOpen ? "Hide" : "Configure"}</span>
        </button>
        {settingsOpen ? (
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              try {
                await window.eac.assets.saveSettings({
                  ...(brandfetchDirty ? { brandfetchClientId } : {}),
                  ...(brandfetchApiKeyDirty ? { brandfetchApiKey } : {}),
                  ...(pexelsDirty ? { pexelsApiKey } : {}),
                  ...(brightDataDirty ? { brightDataApiKey } : {})
                });
                setSettingsOpen(false);
              } catch (error) {
                set({ error: error instanceof Error ? error.message : String(error) });
              }
            }}
          >
            <label>
              Brandfetch client ID
              <input
                value={brandfetchClientId}
                placeholder={brandfetchConfigured ? "Configured — enter to replace" : "Not configured"}
                onChange={(event) => {
                  setBrandfetchClientId(event.target.value);
                  setBrandfetchDirty(true);
                }}
              />
            </label>
            <label>
              Brandfetch API key
              <input
                type="password"
                value={brandfetchApiKey}
                placeholder={brandfetchApiKeyConfigured ? "Configured — enter to replace" : "Required for managed logo imports"}
                onChange={(event) => {
                  setBrandfetchApiKey(event.target.value);
                  setBrandfetchApiKeyDirty(true);
                }}
              />
            </label>
            <label>
              Pexels API key
              <input
                type="password"
                value={pexelsApiKey}
                placeholder={pexelsConfigured ? "Configured — enter to replace" : "Not configured"}
                onChange={(event) => {
                  setPexelsApiKey(event.target.value);
                  setPexelsDirty(true);
                }}
              />
            </label>
            <label>
              Bright Data API key
              <input
                type="password"
                value={brightDataApiKey}
                placeholder={brightDataConfigured ? "Configured — enter to replace" : "Required for Web search"}
                onChange={(event) => {
                  setBrightDataApiKey(event.target.value);
                  setBrightDataDirty(true);
                }}
              />
            </label>
            <button className="primary-button small" type="submit">Save securely</button>
          </form>
        ) : null}
      </section>
    </div>
  );
}

function HistoryPanel() {
  const snapshot = useWorkspaceStore((state) => state.snapshot);
  const set = useWorkspaceStore((state) => state.set);
  const proposal = useWorkspaceStore((state) => state.proposal);
  const agentBusy = useWorkspaceStore((state) => state.agentBusy);
  const [history, setHistory] = useState<ProjectSummaryDto[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!snapshot) return;
    void window.eac.projects.history(projectIdOf(snapshot)).then(setHistory).catch(() => setHistory([]));
  }, [snapshot]);

  if (!snapshot) return null;

  return (
    <div className="studio-panel history-panel">
      <section className="studio-section">
        <div className="studio-section-heading">
          <div>
            <span>LOCAL HISTORY</span>
            <strong>Immutable versions</strong>
          </div>
          <Clock3 size={17} />
        </div>
        <p className="panel-explainer">
          Restoring creates a new version. Nothing later in the timeline is deleted.
        </p>
        <div className="history-list">
          {history.map((version, index) => (
            <article key={version.versionId} className={version.versionId === versionIdOf(snapshot) ? "current" : ""}>
              <span className="history-dot" aria-hidden="true" />
              <div>
                <strong>{index === 0 ? "Current canvas" : `Version ${history.length - index}`}</strong>
                <small>{new Date(version.updatedAt).toLocaleString()}</small>
              </div>
              {version.versionId === versionIdOf(snapshot) ? (
                <span className="current-label">Current</span>
              ) : (
                <button
                  type="button"
                  disabled={busy || agentBusy || Boolean(proposal)}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await useWorkspaceStore.getState().flushPendingEdits?.();
                      const result = await window.eac.projects.restore(projectIdOf(snapshot), version.versionId);
                      useWorkspaceStore.getState().applyOpenProject(result);
                    } catch (error) {
                      set({ error: error instanceof Error ? error.message : String(error) });
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Restore
                </button>
              )}
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

function CompositionsPanel() {
  const snapshot = useWorkspaceStore((state) => state.snapshot);
  const activeComposition = useWorkspaceStore((state) => state.activeComposition);
  const set = useWorkspaceStore((state) => state.set);
  if (!snapshot) return null;
  const compositions = compositionsOf(snapshot);

  return (
    <div className="studio-panel compositions-panel">
      <section className="studio-section">
        <div className="studio-section-heading">
          <div>
            <span>COMPOSITIONS</span>
            <strong>Saved motion stages</strong>
          </div>
          <Clapperboard size={17} />
        </div>
        <p className="panel-explainer">Open a saved composition to restore its preview and timeline.</p>
        {compositions.length === 0 ? (
          <div className="panel-empty">
            <Clapperboard size={19} />
            <p>Select canvas elements and choose Animate to create a composition.</p>
          </div>
        ) : (
          <div className="composition-list">
            {compositions.map((composition) => {
              const active = activeComposition?.id === composition.id;
              return (
                <article key={composition.id} className={active ? "current" : ""}>
                  <div>
                    <strong>{composition.name}</strong>
                    <small>{composition.width} × {composition.height} · {composition.fps} fps · {(composition.durationMs / 1000).toFixed(1)}s</small>
                  </div>
                  <button
                    type="button"
                    disabled={active}
                    onClick={() => set({ activeComposition: composition, playheadMs: 0, cleanPreview: false })}
                  >
                    {active ? "Open" : "Open timeline"}
                  </button>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

function ActivityPanel() {
  const transcript = useWorkspaceStore((state) => state.agentTranscript);
  const status = useWorkspaceStore((state) => state.agentStatus);
  const busy = useWorkspaceStore((state) => state.agentBusy);
  const renderJob = useWorkspaceStore((state) => state.renderJob);
  const set = useWorkspaceStore((state) => state.set);
  const renderCanCancel = renderJob?.status === "queued" || renderJob?.status === "running";

  return (
    <div className="studio-panel activity-panel">
      <section className="studio-section">
        <div className="studio-section-heading">
          <div>
            <span>AGENT CONNECTION</span>
            <strong>{status?.authenticated ? "Codex connected" : "Codex needs sign-in"}</strong>
          </div>
          <span className={`connection-dot ${status?.authenticated ? "online" : ""}`} />
        </div>
        <dl className="status-list">
          <div><dt>Plan</dt><dd>{status?.planType ?? "—"}</dd></div>
          <div><dt>Image generation</dt><dd>{status?.imageGenerationAvailable ? "Available" : "Unavailable"}</dd></div>
          <div><dt>Current turn</dt><dd>{busy ? "Running" : "Idle"}</dd></div>
        </dl>
      </section>
      <section className="studio-section agent-log">
        <strong>Latest activity</strong>
        <pre>{transcript || "Agent events and proposal summaries will appear here."}</pre>
      </section>
      {renderJob ? (
        <section className="studio-section render-status">
          <strong>MP4 export</strong>
          <p>{String((renderJob as unknown as AnyRecord).status)}</p>
          <progress value={Number((renderJob as unknown as AnyRecord).progress ?? 0)} max={1} />
          {renderCanCancel || renderJob.status === "cancelling" ? (
            <button
              type="button"
              className="text-action render-cancel"
              disabled={!renderCanCancel}
              onClick={async () => {
                try {
                  await window.eac.renders.cancel(renderJob.id);
                } catch (error) {
                  set({ error: error instanceof Error ? error.message : String(error) });
                }
              }}
            >
              {renderJob.status === "cancelling" ? "Cancelling…" : "Cancel export"}
            </button>
          ) : null}
        </section>
      ) : null}
      <button
        type="button"
        className="text-action"
        onClick={() => void window.eac.system.revealLogs().catch((error) => {
          set({ error: error instanceof Error ? error.message : String(error) });
        })}
      >
        <FolderOpen size={14} /> Reveal local logs
      </button>
      <a className="docs-link" href="https://learn.chatgpt.com/docs/app-server" target="_blank" rel="noreferrer">
        Codex app-server documentation <ExternalLink size={13} />
      </a>
    </div>
  );
}

export function StudioSidebar() {
  const studioTab = useWorkspaceStore((state) => state.studioTab);
  const set = useWorkspaceStore((state) => state.set);

  return (
    <Sidebar
      name="studio"
      docked
      className="studio-sidebar"
      onStateChange={(state) => set({ studioOpen: Boolean(state), studioTab: (state?.tab as typeof studioTab) ?? studioTab })}
    >
      <Sidebar.Tabs>
        <Sidebar.Header>
          <Sidebar.TabTriggers>
            <Sidebar.TabTrigger tab="assets" onSelect={() => set({ studioTab: "assets" })}>
              Assets
            </Sidebar.TabTrigger>
            <Sidebar.TabTrigger tab="compositions" onSelect={() => set({ studioTab: "compositions" })}>
              Motion
            </Sidebar.TabTrigger>
            <Sidebar.TabTrigger tab="history" onSelect={() => set({ studioTab: "history" })}>
              History
            </Sidebar.TabTrigger>
            <Sidebar.TabTrigger tab="activity" onSelect={() => set({ studioTab: "activity" })}>
              Activity
            </Sidebar.TabTrigger>
          </Sidebar.TabTriggers>
        </Sidebar.Header>
        <Sidebar.Tab tab="assets"><AssetsPanel /></Sidebar.Tab>
        <Sidebar.Tab tab="compositions"><CompositionsPanel /></Sidebar.Tab>
        <Sidebar.Tab tab="history"><HistoryPanel /></Sidebar.Tab>
        <Sidebar.Tab tab="activity"><ActivityPanel /></Sidebar.Tab>
      </Sidebar.Tabs>
    </Sidebar>
  );
}
