import type { CompositionV1, Keyframe, LayerV1, Transition } from "@eac/model";
import {
  ArrowDown,
  ArrowUp,
  DiamondPlus,
  GripVertical,
  Lock,
  Minus,
  Plus,
  Volume2,
  VolumeX
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  compositionDurationMs,
  compositionFps,
  compositionLayers,
  layerName,
  layerTiming,
  withLayerTiming,
  withLayers
} from "../composition-shape";
import { projectIdOf, versionIdOf } from "../project-shape";
import { useWorkspaceStore } from "../store";

const frameSnap = (value: number, fps: number) => Math.round(value / (1000 / fps)) * (1000 / fps);

const replaceLayer = (composition: CompositionV1, layer: LayerV1): CompositionV1 =>
  withLayers(
    composition,
    compositionLayers(composition).map((candidate) =>
      String(candidate.id) === String(layer.id) ? layer : candidate
    )
  );

const layerTransform = (layer: LayerV1) => layer.baseTransform;

export function Timeline({ composition }: { composition: CompositionV1 }) {
  const height = useWorkspaceStore((state) => state.timelineHeight);
  const playheadMs = useWorkspaceStore((state) => state.playheadMs);
  const set = useWorkspaceStore((state) => state.set);
  const proposal = useWorkspaceStore((state) => state.proposal);
  const [zoom, setZoom] = useState(1);
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingComposition = useRef<CompositionV1 | null>(null);
  const saveDrain = useRef<Promise<void> | null>(null);
  const duration = compositionDurationMs(composition);
  const fps = compositionFps(composition);
  const layers = compositionLayers(composition);
  const pixelsPerMs = (120 * zoom) / 1000;
  const trackWidth = Math.max(720, duration * pixelsPerMs);
  const selectedLayer = layers.find((layer) => String(layer.id) === selectedLayerId) ?? null;

  const ticks = useMemo(() => {
    const interval = duration > 60_000 ? 5000 : duration > 20_000 ? 2000 : 1000;
    return Array.from({ length: Math.floor(duration / interval) + 1 }, (_, index) => index * interval);
  }, [duration]);

  const flushPending = useCallback((): Promise<void> => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (saveDrain.current) return saveDrain.current;

    const drain = (async () => {
      while (pendingComposition.current) {
        const nextComposition = pendingComposition.current;
        pendingComposition.current = null;
        const snapshot = useWorkspaceStore.getState().snapshot;
        if (!snapshot) {
          pendingComposition.current = nextComposition;
          throw new Error("The project closed before composition edits could be saved");
        }
        try {
          const result = await window.eac.compositions.update({
            projectId: projectIdOf(snapshot),
            baseVersionId: versionIdOf(snapshot),
            composition: nextComposition
          });
          set({ snapshot: result.snapshot, hydratedFiles: result.files, error: null });
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          pendingComposition.current ??= nextComposition;
          set({ error: failure.message });
          throw failure;
        }
      }
    })();
    const tracked = drain.finally(() => {
      if (saveDrain.current === tracked) saveDrain.current = null;
    });
    saveDrain.current = tracked;
    return tracked;
  }, [set]);

  const persist = (nextComposition: CompositionV1, immediate = false) => {
    set({ activeComposition: nextComposition });
    pendingComposition.current = nextComposition;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (immediate) void flushPending().catch(() => undefined);
    else saveTimer.current = setTimeout(() => void flushPending().catch(() => undefined), 750);
  };

  useEffect(() => {
    set({ flushCompositionEdits: flushPending });
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      if (pendingComposition.current) void flushPending().catch(() => undefined);
      if (useWorkspaceStore.getState().flushCompositionEdits === flushPending) {
        useWorkspaceStore.setState({ flushCompositionEdits: null });
      }
    };
  }, [flushPending, set]);

  const updateTiming = (layer: LayerV1, startMs: number, layerDurationMs: number) => {
    const frameMs = 1000 / fps;
    const snappedStart = Math.max(0, frameSnap(startMs, fps));
    const maxStart = Math.max(0, duration - frameMs);
    const start = Math.min(snappedStart, maxStart);
    const layerDuration = Math.max(
      frameMs,
      Math.min(frameSnap(layerDurationMs, fps), duration - start)
    );
    persist(replaceLayer(composition, withLayerTiming(layer, start, layerDuration)));
  };

  const trimLayer = (layer: LayerV1, edge: "start" | "end", deltaMs: number) => {
    const timing = layerTiming(layer);
    if (edge === "end") {
      updateTiming(layer, timing.startMs, timing.durationMs + deltaMs);
      return;
    }
    const frameMs = 1000 / fps;
    const originalEnd = timing.startMs + timing.durationMs;
    const start = Math.max(0, Math.min(originalEnd - frameMs, frameSnap(timing.startMs + deltaMs, fps)));
    const next = {
      ...withLayerTiming(layer, start, originalEnd - start),
      sourceInMs: Math.max(0, frameSnap(layer.sourceInMs + (start - timing.startMs) * layer.playbackRate, fps))
    };
    persist(replaceLayer(composition, next));
  };

  const updateLayer = (layer: LayerV1, patch: Partial<LayerV1>) => {
    persist(replaceLayer(composition, { ...layer, ...patch }));
  };

  const updateTransform = (
    layer: LayerV1,
    key: keyof LayerV1["baseTransform"],
    value: number
  ) => {
    const next = { ...layerTransform(layer), [key]: value };
    updateLayer(layer, { baseTransform: next });
  };

  const moveLayer = (layer: LayerV1, direction: -1 | 1) => {
    const ordered = [...layers].sort((a, b) => a.zIndex - b.zIndex);
    const index = ordered.findIndex((candidate) => candidate.id === layer.id);
    const target = index + direction;
    if (target < 0 || target >= ordered.length) return;
    const currentLayer = ordered[index];
    const targetLayer = ordered[target];
    if (!currentLayer || !targetLayer) return;
    ordered[index] = targetLayer;
    ordered[target] = currentLayer;
    persist(
      withLayers(
        composition,
        layers.map((candidate) => ({
          ...candidate,
          zIndex: ordered.findIndex((item) => item.id === candidate.id)
        }))
      ),
      true
    );
  };

  const addKeyframes = (layer: LayerV1, properties: readonly Keyframe["property"][]) => {
    const transform = layerTransform(layer);
    const atMs = Math.max(0, Math.min(layer.durationMs, frameSnap(playheadMs - layer.startMs, fps)));
    const replaced = new Set(properties);
    const keyframes = layer.keyframes.filter(
      (item) => !(replaced.has(item.property) && item.atMs === atMs)
    );
    for (const property of properties) {
      keyframes.push({
        id: `keyframe_${crypto.randomUUID()}`,
        property,
        atMs,
        value: transform[property],
        easing: "ease-in-out"
      });
    }
    updateLayer(layer, {
      keyframes
    });
  };

  const setTransition = (layer: LayerV1, phase: "in" | "out", kind: "none" | Transition["kind"]) => {
    const transitions = layer.transitions.filter((transition) => transition.phase !== phase);
    if (kind !== "none") {
      transitions.push({
        kind,
        phase,
        durationMs: Math.min(500, layer.durationMs / 2),
        easing: "ease",
        ...(kind === "slide" ? { direction: phase === "in" ? "left" : "right" } : {})
      });
    }
    updateLayer(layer, { transitions });
  };

  return (
    <section
      className={`timeline ${proposal ? "is-locked" : ""}`}
      style={{ height }}
      aria-label="Composition timeline"
      aria-disabled={Boolean(proposal)}
      inert={proposal ? true : undefined}
    >
      <div
        className="timeline-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize timeline"
        onPointerDown={(event) => {
          const startY = event.clientY;
          const startHeight = height;
          const onMove = (moveEvent: PointerEvent) =>
            set({ timelineHeight: Math.max(190, Math.min(430, startHeight + startY - moveEvent.clientY)) });
          const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
          };
          window.addEventListener("pointermove", onMove);
          window.addEventListener("pointerup", onUp);
        }}
      />
      <header className="timeline-toolbar">
        <div>
          <strong>Timeline</strong>
          <span>{fps} fps · snap to frame · {(duration / 1000).toFixed(1)}s</span>
        </div>
        <div className="timeline-zoom">
          <button type="button" aria-label="Zoom timeline out" onClick={() => setZoom(Math.max(0.5, zoom - 0.25))}>
            <Minus size={14} />
          </button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" aria-label="Zoom timeline in" onClick={() => setZoom(Math.min(2.5, zoom + 0.25))}>
            <Plus size={14} />
          </button>
        </div>
      </header>
      <div className="timeline-body">
        <div className="layer-column">
          <div className="layer-ruler-spacer">LAYERS</div>
          {layers.map((layer, index) => (
            <button
              type="button"
              className={`layer-label ${selectedLayerId === String(layer.id) ? "is-selected" : ""}`}
              key={String(layer.id)}
              onClick={() => setSelectedLayerId(String(layer.id))}
            >
              <GripVertical size={13} aria-hidden="true" />
              <span>{layerName(layer, index)}</span>
              {layer.type === "audio" ? (
                layer.audio?.muted ? <VolumeX size={13} /> : <Volume2 size={13} />
              ) : (
                <Lock size={12} aria-label="Layer unlocked" className="layer-lock" />
              )}
            </button>
          ))}
        </div>
        <div className="tracks-scroll">
          <div className="tracks" style={{ width: trackWidth }}>
            <div className="time-ruler">
              {ticks.map((tick) => (
                <span key={tick} style={{ left: tick * pixelsPerMs }}>
                  {(tick / 1000).toFixed(0)}s
                </span>
              ))}
            </div>
            <div className="playhead" style={{ left: playheadMs * pixelsPerMs }} aria-hidden="true" />
            {layers.map((layer, index) => {
              const timing = layerTiming(layer);
              return (
                <div className="track-row" key={String(layer.id)}>
                  <button
                    type="button"
                    className={`timing-block block-tone-${index % 4}`}
                    style={{
                      left: timing.startMs * pixelsPerMs,
                      width: Math.max(28, timing.durationMs * pixelsPerMs)
                    }}
                    onClick={() => setSelectedLayerId(String(layer.id))}
                    onPointerDown={(event) => {
                      if ((event.target as HTMLElement).dataset.handle) return;
                      const startX = event.clientX;
                      const initialStart = timing.startMs;
                      const onMove = (moveEvent: PointerEvent) => {
                        const nextStart = Math.max(
                          0,
                          Math.min(
                            duration - timing.durationMs,
                            initialStart + (moveEvent.clientX - startX) / pixelsPerMs
                          )
                        );
                        set({
                          activeComposition: replaceLayer(
                            composition,
                            withLayerTiming(layer, nextStart, timing.durationMs)
                          )
                        });
                      };
                      const onUp = (upEvent: PointerEvent) => {
                        window.removeEventListener("pointermove", onMove);
                        window.removeEventListener("pointerup", onUp);
                        updateTiming(layer, initialStart + (upEvent.clientX - startX) / pixelsPerMs, timing.durationMs);
                      };
                      window.addEventListener("pointermove", onMove);
                      window.addEventListener("pointerup", onUp);
                    }}
                  >
                    <span
                      data-handle="start"
                      className="trim-handle start"
                      onPointerDown={(event) => {
                        event.stopPropagation();
                        const startX = event.clientX;
                        const onUp = (upEvent: PointerEvent) => {
                          window.removeEventListener("pointerup", onUp);
                          trimLayer(layer, "start", (upEvent.clientX - startX) / pixelsPerMs);
                        };
                        window.addEventListener("pointerup", onUp);
                      }}
                    />
                    <span>{layerName(layer, index)}</span>
                    <span
                      data-handle="end"
                      className="trim-handle end"
                      onPointerDown={(event) => {
                        event.stopPropagation();
                        const startX = event.clientX;
                        const onUp = (upEvent: PointerEvent) => {
                          window.removeEventListener("pointerup", onUp);
                          trimLayer(layer, "end", (upEvent.clientX - startX) / pixelsPerMs);
                        };
                        window.addEventListener("pointerup", onUp);
                      }}
                    />
                  </button>
                </div>
              );
            })}
            <input
              className="timeline-scrubber"
              aria-label="Timeline playhead"
              type="range"
              min={0}
              max={duration}
              step={1000 / fps}
              value={playheadMs}
              onChange={(event) => set({ playheadMs: Number(event.target.value) })}
              style={{ width: trackWidth }}
            />
          </div>
        </div>
        {selectedLayer ? (
          <aside className="layer-inspector" aria-label="Selected layer properties">
            <div className="inspector-title">
              <strong>{layerName(selectedLayer, layers.indexOf(selectedLayer))}</strong>
              <div>
                <button type="button" title="Move layer down" onClick={() => moveLayer(selectedLayer, -1)}><ArrowDown size={13} /></button>
                <button type="button" title="Move layer up" onClick={() => moveLayer(selectedLayer, 1)}><ArrowUp size={13} /></button>
              </div>
            </div>
            <div className="inspector-fields timing-fields">
              <label>
                Start
                <input type="number" step={1 / fps} value={(selectedLayer.startMs / 1000).toFixed(2)} onChange={(event) => updateTiming(selectedLayer, Number(event.target.value) * 1000, selectedLayer.durationMs)} />
              </label>
              <label>
                Duration
                <input type="number" step={1 / fps} value={(selectedLayer.durationMs / 1000).toFixed(2)} onChange={(event) => updateTiming(selectedLayer, selectedLayer.startMs, Number(event.target.value) * 1000)} />
              </label>
            </div>
            {selectedLayer.type === "video" || selectedLayer.type === "audio" ? (
              <>
                <span className="inspector-label">MEDIA</span>
                <div className="inspector-fields timing-fields">
                  <label>
                    Source in
                    <input
                      type="number"
                      min={0}
                      step={1 / fps}
                      value={(selectedLayer.sourceInMs / 1000).toFixed(2)}
                      onChange={(event) => {
                        const value = Number(event.target.value) * 1000;
                        if (Number.isFinite(value)) {
                          updateLayer(selectedLayer, { sourceInMs: Math.max(0, frameSnap(value, fps)) });
                        }
                      }}
                    />
                  </label>
                  <label>
                    Speed
                    <input
                      type="number"
                      min={0.1}
                      max={4}
                      step={0.05}
                      value={selectedLayer.playbackRate}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (Number.isFinite(value) && value > 0) {
                          updateLayer(selectedLayer, { playbackRate: Math.max(0.1, Math.min(4, value)) });
                        }
                      }}
                    />
                  </label>
                </div>
              </>
            ) : null}
            <span className="inspector-label">TRANSFORM</span>
            <div className="inspector-fields transform-fields">
              {(["x", "y", "scaleX", "scaleY", "rotation", "opacity"] as const).map((key) => (
                <label key={key}>
                  {{ x: "X", y: "Y", scaleX: "Scale X", scaleY: "Scale Y", rotation: "Rotation", opacity: "Opacity" }[key]}
                  <input
                    type="number"
                    step={key === "opacity" || key.startsWith("scale") ? 0.05 : 1}
                    min={key === "opacity" ? 0 : undefined}
                    max={key === "opacity" ? 1 : undefined}
                    value={layerTransform(selectedLayer)[key]}
                    onChange={(event) => updateTransform(selectedLayer, key, Number(event.target.value))}
                  />
                </label>
              ))}
            </div>
            <div className="keyframe-actions">
              <button type="button" onClick={() => addKeyframes(selectedLayer, ["x", "y"])}><DiamondPlus size={13} /> Position</button>
              <button type="button" onClick={() => addKeyframes(selectedLayer, ["scaleX", "scaleY"])}><DiamondPlus size={13} /> Scale</button>
              <button type="button" onClick={() => addKeyframes(selectedLayer, ["rotation"])}><DiamondPlus size={13} /> Rotation</button>
              <button type="button" onClick={() => addKeyframes(selectedLayer, ["opacity"])}><DiamondPlus size={13} /> Opacity</button>
            </div>
            <span className="inspector-label">TRANSITIONS</span>
            <div className="inspector-fields">
              {(["in", "out"] as const).map((phase) => (
                <label key={phase}>
                  {phase === "in" ? "Entrance" : "Exit"}
                  <select
                    value={selectedLayer.transitions.find((transition) => transition.phase === phase)?.kind ?? "none"}
                    onChange={(event) => setTransition(selectedLayer, phase, event.target.value as "none" | Transition["kind"])}
                  >
                    <option value="none">None</option>
                    <option value="fade">Fade</option>
                    <option value="slide">Slide</option>
                    <option value="scale">Scale</option>
                  </select>
                </label>
              ))}
            </div>
            {selectedLayer.audio ? (
              <div className="audio-controls">
                <label>
                  Gain
                  <input type="range" min={0} max={4} step={0.05} value={selectedLayer.audio?.gain ?? 1} onChange={(event) => updateLayer(selectedLayer, { audio: { gain: Number(event.target.value), muted: selectedLayer.audio?.muted ?? false } })} />
                </label>
                <button type="button" onClick={() => updateLayer(selectedLayer, { audio: { gain: selectedLayer.audio?.gain ?? 1, muted: !(selectedLayer.audio?.muted ?? false) } })}>
                  {selectedLayer.audio?.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                  {selectedLayer.audio?.muted ? "Unmute" : "Mute"}
                </button>
              </div>
            ) : null}
          </aside>
        ) : null}
      </div>
    </section>
  );
}
