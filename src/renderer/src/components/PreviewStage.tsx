import type { CompositionV1 } from "@eac/model";
import "@hyperframes/player";
import type { HyperframesPlayer } from "@hyperframes/player";
import { ArrowLeft, Maximize2, Pause, Play, RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { compositionDurationMs, compositionSize } from "../composition-shape";
import { compositionIdOf, projectIdOf } from "../project-shape";
import { useWorkspaceStore } from "../store";

export function PreviewStage({ composition }: { composition: CompositionV1 }) {
  const snapshot = useWorkspaceStore((state) => state.snapshot);
  const playheadMs = useWorkspaceStore((state) => state.playheadMs);
  const cleanPreview = useWorkspaceStore((state) => state.cleanPreview);
  const api = useWorkspaceStore((state) => state.excalidrawApi);
  const set = useWorkspaceStore((state) => state.set);
  const [previewUrl, setPreviewUrl] = useState("");
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const playerRef = useRef<HyperframesPlayer>(null);
  const playheadRef = useRef(playheadMs);
  const size = compositionSize(composition);
  const duration = compositionDurationMs(composition);

  useEffect(() => {
    if (!snapshot) return;
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void window.eac.compositions
        .preview(projectIdOf(snapshot), composition)
        .then((result) => {
          if (!cancelled) setPreviewUrl(result.url ?? "");
        })
        .catch((error) => {
          if (!cancelled) {
            setLoading(false);
            set({ error: error instanceof Error ? error.message : String(error) });
          }
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [snapshot, composition, set]);

  useEffect(() => {
    playheadRef.current = playheadMs;
    const player = playerRef.current;
    if (player?.ready && Math.abs(player.currentTime * 1000 - playheadMs) > 20) {
      player.seek(playheadMs / 1000);
    }
  }, [playheadMs]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    const onReady = () => {
      setLoading(false);
      player.seek(playheadRef.current / 1000);
    };
    const onTimeUpdate = (event: Event) => {
      const currentTime = Number((event as CustomEvent<{ currentTime?: number }>).detail?.currentTime);
      if (Number.isFinite(currentTime)) {
        set({ playheadMs: Math.max(0, Math.min(duration, currentTime * 1000)) });
      }
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onError = (event: Event) => {
      setLoading(false);
      const message = (event as CustomEvent<{ message?: string }>).detail?.message;
      set({ error: message || "The HyperFrames preview could not be loaded." });
    };
    player.addEventListener("ready", onReady);
    player.addEventListener("timeupdate", onTimeUpdate);
    player.addEventListener("play", onPlay);
    player.addEventListener("pause", onPause);
    player.addEventListener("error", onError);
    // The custom element can finish synchronously from a warm preview cache
    // before React attaches this effect. Reconcile its current state so the
    // compiling label cannot remain over an already-running composition.
    if (player.ready) onReady();
    return () => {
      player.removeEventListener("ready", onReady);
      player.removeEventListener("timeupdate", onTimeUpdate);
      player.removeEventListener("play", onPlay);
      player.removeEventListener("pause", onPause);
      player.removeEventListener("error", onError);
    };
  }, [duration, previewUrl, set]);

  useEffect(() => {
    if (!cleanPreview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") set({ cleanPreview: false });
    };
    // Excalidraw consumes Escape in its global keyboard handler. Capture the
    // event first so clean preview always has a reliable, native-feeling exit.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cleanPreview, set]);

  const refresh = async () => {
    if (!snapshot || !api) return;
    try {
      const sourceIds = new Set(composition.sourceBindings.map((binding) => binding.sourceElementId));
      const sourceElements = api.getSceneElements().filter((element) => sourceIds.has(element.id));
      const proposal = await window.eac.compositions.refresh({
        projectId: projectIdOf(snapshot),
        baseVersionId: snapshot.versionId,
        compositionId: compositionIdOf(composition),
        sourceElements
      });
      set({ proposal });
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <aside className={`preview-stage ${cleanPreview ? "is-clean" : ""}`} aria-label="Composition preview">
      {cleanPreview ? (
        <button
          className="clean-preview-exit"
          type="button"
          title="Back to editor (Esc)"
          onClick={() => set({ cleanPreview: false })}
        >
          <ArrowLeft size={15} /> Back to editor
        </button>
      ) : (
        <header className="stage-header">
          <div>
            <strong>{String((composition as unknown as Record<string, unknown>).name ?? "Composition")}</strong>
            <span>
              {size.width} × {size.height} · {(duration / 1000).toFixed(1)}s
            </span>
          </div>
          <div className="stage-header-actions">
            <button type="button" onClick={() => void refresh()} title="Refresh source from canvas">
              <RefreshCw size={14} /> Refresh
            </button>
            <button type="button" onClick={() => set({ cleanPreview: true })}>
              <Maximize2 size={14} /> Clean preview
            </button>
            <button type="button" aria-label="Close composition" onClick={() => set({ activeComposition: null })}>
              <X size={15} />
            </button>
          </div>
        </header>
      )}
      <div className="stage-viewport">
        {loading ? <div className="stage-loading">Compiling local preview…</div> : null}
        <hyperframes-player
          ref={playerRef}
          aria-label="Animation composition"
          src={previewUrl || undefined}
          width={String(size.width)}
          height={String(size.height)}
          style={{ aspectRatio: `${size.width} / ${size.height}` }}
        />
      </div>
      <footer className="stage-controls">
        <button
          className="round-control"
          type="button"
          aria-label={playing ? "Pause preview" : "Play preview"}
          onClick={() => {
            const next = !playing;
            setPlaying(next);
            if (next) playerRef.current?.play();
            else playerRef.current?.pause();
          }}
        >
          {playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
        </button>
        <input
          aria-label="Preview playhead"
          type="range"
          min={0}
          max={duration}
          step={1000 / 60}
          value={playheadMs}
          onChange={(event) => set({ playheadMs: Number(event.target.value) })}
        />
        <time>{(playheadMs / 1000).toFixed(2)} / {(duration / 1000).toFixed(2)}</time>
      </footer>
    </aside>
  );
}
