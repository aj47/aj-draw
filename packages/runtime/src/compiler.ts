import type { CompositionV1, LayerV1 } from "@eac/model";

export const HYPERFRAMES_RUNTIME_VERSION = "0.7.78";
export const PREVIEW_PROTOCOL = "eac-preview:";
export const ASSET_PROTOCOL = "eac-asset:";

export interface ResolvedRuntimeAsset {
  /** A project-relative URL, a data URL, or a URL on the read-only asset protocol. */
  src: string;
  mimeType?: string;
}

export interface CompileCompositionOptions {
  resolveAsset?: (assetId: string, layer: LayerV1) => ResolvedRuntimeAsset;
  runtimeScriptPath?: string;
}

export interface CompiledAssetReference {
  assetId: string;
  layerIds: string[];
  src: string;
  mimeType?: string;
}

export interface CompiledArtifactManifestV1 {
  schemaVersion: 1;
  artifactId: string;
  runtimeId: "hyperframes";
  runtimeVersion: string;
  compositionId: string;
  entryFile: "index.html";
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  htmlSha256: string;
  runtimeScriptPath: string;
  assets: CompiledAssetReference[];
}

export interface CompiledCompositionArtifact {
  html: string;
  manifest: CompiledArtifactManifestV1;
}

export interface PreviewArtifact {
  artifactId: string;
  compositionId: string;
  entryUrl: string;
  manifestUrl: string;
  width: number;
  height: number;
  durationMs: number;
  fps: number;
}

type NumericState = {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  opacity: number;
};

type KeyframeLike = LayerV1["keyframes"][number];
type TransitionLike = LayerV1["transitions"][number];

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const SAFE_COLOR_PATTERN = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\([0-9.% ,+-]+\)|[A-Za-z]{1,32})$/;
const SAFE_FONT_PATTERN = /^[A-Za-z0-9 ,_'"-]{1,160}$/;
const SAFE_EASING_PATTERN = /^(?:linear|ease|ease-in|ease-out|ease-in-out|cubic-bezier\([0-9., +\-]+\))$/;

const DEFAULT_RUNTIME_SCRIPT_PATH = "runtime/hyperframe.runtime.iife.js";

/**
 * Compile the canonical composition into a closed, deterministic HyperFrames
 * document. The compiler emits only trusted templates and declarative CSS
 * animations; composition data is never interpreted as HTML or JavaScript.
 */
export function compileHyperframesComposition(
  composition: CompositionV1,
  options: CompileCompositionOptions = {},
): CompiledCompositionArtifact {
  validateComposition(composition);

  const runtimeScriptPath = normalizeRelativePath(
    options.runtimeScriptPath ?? DEFAULT_RUNTIME_SCRIPT_PATH,
    "runtimeScriptPath",
  );
  const layers = [...composition.layers].sort(compareLayers);
  const sourceByLayerId = new Map<string, ResolvedRuntimeAsset>();
  const assetReferences = new Map<string, CompiledAssetReference>();

  for (const layer of layers) {
    if (!layer.assetId) continue;
    const resolved = options.resolveAsset?.(layer.assetId, layer) ?? {
      src: `assets/${encodePathSegment(layer.assetId)}`,
    };
    assertSafeAssetSource(resolved.src);
    sourceByLayerId.set(layer.id, resolved);
    const existing = assetReferences.get(layer.assetId);
    if (existing) {
      existing.layerIds.push(layer.id);
      if (existing.src !== resolved.src) {
        throw new Error(`Asset ${layer.assetId} resolved to more than one source`);
      }
    } else {
      assetReferences.set(layer.assetId, {
        assetId: layer.assetId,
        layerIds: [layer.id],
        src: resolved.src,
        ...(resolved.mimeType ? { mimeType: resolved.mimeType } : {}),
      });
    }
  }

  const animationCss = layers
    .map((layer) => compileLayerAnimation(layer, composition.durationMs))
    .filter((value): value is string => value !== null)
    .join("\n");
  const body = compileLayerTree(layers, sourceByLayerId);
  const title = escapeHtml(composition.name);
  const background = safeColor(composition.background, "#000000");
  const compositionId = escapeAttribute(composition.id);

  const html = [
    "<!doctype html>",
    `<html lang="en">`,
    "<head>",
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=${composition.width}, height=${composition.height}, initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; img-src 'self' ${ASSET_PROTOCOL} data: blob:; media-src 'self' ${ASSET_PROTOCOL} data: blob:; font-src 'self' data:; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'">`,
    `<title>${title}</title>`,
    `<script src="./${escapeAttribute(runtimeScriptPath)}" data-hyperframes-preview-runtime></script>`,
    "<style>",
    compileBaseCss(composition.width, composition.height, background),
    animationCss,
    "</style>",
    "</head>",
    "<body>",
    `<main id="stage" data-composition-id="${compositionId}" data-width="${composition.width}" data-height="${composition.height}" data-duration="${formatSeconds(composition.durationMs)}" data-no-timeline>`,
    body,
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");

  const htmlSha256 = sha256Hex(html);
  const assets = [...assetReferences.values()]
    .map((asset) => ({ ...asset, layerIds: [...asset.layerIds].sort() }))
    .sort((left, right) => left.assetId.localeCompare(right.assetId));
  const artifactSeed = stableStringify({
    compositionId: composition.id,
    htmlSha256,
    runtimeVersion: HYPERFRAMES_RUNTIME_VERSION,
    assets,
  });
  const artifactId = sha256Hex(artifactSeed);

  return {
    html,
    manifest: {
      schemaVersion: 1,
      artifactId,
      runtimeId: "hyperframes",
      runtimeVersion: HYPERFRAMES_RUNTIME_VERSION,
      compositionId: composition.id,
      entryFile: "index.html",
      width: composition.width,
      height: composition.height,
      fps: composition.fps,
      durationMs: composition.durationMs,
      htmlSha256,
      runtimeScriptPath,
      assets,
    },
  };
}

export function createPreviewArtifact(
  artifact: CompiledCompositionArtifact,
  projectId: string,
): PreviewArtifact {
  const manifest = artifact.manifest;
  return {
    artifactId: manifest.artifactId,
    compositionId: manifest.compositionId,
    entryUrl: createPreviewUrl(projectId, manifest.compositionId, manifest.artifactId, manifest.entryFile),
    manifestUrl: createPreviewUrl(projectId, manifest.compositionId, manifest.artifactId, "manifest.json"),
    width: manifest.width,
    height: manifest.height,
    durationMs: manifest.durationMs,
    fps: manifest.fps,
  };
}

export function createPreviewUrl(
  projectId: string,
  compositionId: string,
  artifactId: string,
  file = "index.html",
): string {
  assertIdentifier(projectId, "projectId");
  assertIdentifier(compositionId, "compositionId");
  if (!/^[a-f0-9]{64}$/.test(artifactId)) throw new Error("artifactId must be a SHA-256 digest");
  const safeFile = normalizeRelativePath(file, "preview file");
  return `${PREVIEW_PROTOCOL}//artifact/${encodeURIComponent(projectId)}/${encodeURIComponent(compositionId)}/${artifactId}/${safeFile}`;
}

export function createAssetUrl(projectId: string, assetId: string): string {
  assertIdentifier(projectId, "projectId");
  assertIdentifier(assetId, "assetId");
  return `${ASSET_PROTOCOL}//asset/${encodeURIComponent(projectId)}/${encodeURIComponent(assetId)}`;
}

function validateComposition(composition: CompositionV1): void {
  assertIdentifier(composition.id, "composition.id");
  if (composition.runtimeId !== "hyperframes") {
    throw new Error(`Unsupported composition runtime: ${composition.runtimeId}`);
  }
  if (!Number.isInteger(composition.width) || composition.width < 16 || composition.width > 7680) {
    throw new Error("Composition width must be an integer from 16 through 7680");
  }
  if (!Number.isInteger(composition.height) || composition.height < 16 || composition.height > 7680) {
    throw new Error("Composition height must be an integer from 16 through 7680");
  }
  if (composition.width % 2 !== 0 || composition.height % 2 !== 0) {
    throw new Error("H.264 composition dimensions must be even integers");
  }
  if (![24, 30, 60].includes(composition.fps)) {
    throw new Error("Composition fps must be 24, 30, or 60");
  }
  if (!Number.isFinite(composition.durationMs) || composition.durationMs <= 0) {
    throw new Error("Composition duration must be positive");
  }
  const ids = new Set<string>();
  for (const layer of composition.layers) {
    assertIdentifier(layer.id, "layer.id");
    if (ids.has(layer.id)) throw new Error(`Duplicate layer id: ${layer.id}`);
    ids.add(layer.id);
    if (!Number.isFinite(layer.startMs) || layer.startMs < 0) {
      throw new Error(`Layer ${layer.id} has an invalid start`);
    }
    if (!Number.isFinite(layer.durationMs) || layer.durationMs <= 0) {
      throw new Error(`Layer ${layer.id} has an invalid duration`);
    }
    if (layer.startMs + layer.durationMs > composition.durationMs + 0.001) {
      throw new Error(`Layer ${layer.id} exceeds the composition duration`);
    }
  }
  for (const layer of composition.layers) {
    if (layer.parentId && !ids.has(layer.parentId)) {
      throw new Error(`Layer ${layer.id} references missing parent ${layer.parentId}`);
    }
    if (layer.parentId) {
      const parent = composition.layers.find((candidate) => candidate.id === layer.parentId);
      if (parent?.type !== "group") {
        throw new Error(`Layer ${layer.id} parent ${layer.parentId} is not a group`);
      }
    }
  }
}

function compileBaseCss(width: number, height: number, background: string): string {
  return `@font-face{font-family:"Inter";src:local("Helvetica");font-style:normal;font-weight:100 900;font-display:block}*{box-sizing:border-box}html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:${background}}body{font-family:Inter,sans-serif}#stage{position:relative;width:${width}px;height:${height}px;overflow:hidden;background:${background};isolation:isolate}.clip{position:absolute;visibility:hidden;transform-origin:center center;will-change:transform,opacity}.eac-media{display:block;object-fit:contain}.eac-text{white-space:pre-wrap;overflow-wrap:anywhere}.eac-group{pointer-events:none}.eac-missing{display:flex;align-items:center;justify-content:center;color:#ffbf66;background:#332819;border:2px dashed #c98528;font:600 24px/1.3 Inter,sans-serif}.eac-audio{display:none}`;
}

function compileLayerTree(
  layers: readonly LayerV1[],
  sourceByLayerId: ReadonlyMap<string, ResolvedRuntimeAsset>,
): string {
  const byParent = new Map<string | null, LayerV1[]>();
  for (const layer of layers) {
    const key = layer.parentId ?? null;
    const siblings = byParent.get(key) ?? [];
    siblings.push(layer);
    byParent.set(key, siblings);
  }
  for (const siblings of byParent.values()) siblings.sort(compareLayers);

  const visiting = new Set<string>();
  const rendered = new Set<string>();
  const render = (layer: LayerV1): string => {
    if (visiting.has(layer.id)) throw new Error(`Layer parent cycle at ${layer.id}`);
    visiting.add(layer.id);
    const children = (byParent.get(layer.id) ?? []).map(render).join("\n");
    visiting.delete(layer.id);
    rendered.add(layer.id);
    return compileLayerMarkup(layer, sourceByLayerId.get(layer.id), children);
  };

  const markup = (byParent.get(null) ?? []).map(render).join("\n");
  if (rendered.size !== layers.length) {
    const unreachable = layers.find((layer) => !rendered.has(layer.id));
    if (unreachable) render(unreachable);
    throw new Error("Composition contains an unreachable layer");
  }
  return markup;
}

function compileLayerMarkup(
  layer: LayerV1,
  asset: ResolvedRuntimeAsset | undefined,
  children: string,
): string {
  const domId = layerDomId(layer.id);
  const animated = layer.keyframes.length > 0 || layer.transitions.length > 0;
  const needsAsset = ["image", "video", "rendered-canvas"].includes(layer.type);
  const classNames = [
    "clip",
    `eac-${layer.type}`,
    needsAsset && asset ? "eac-media" : "",
    needsAsset && !asset ? "eac-missing" : "",
    animated ? `eac-animated-${shortHash(layer.id)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const transform = transformForState(baseState(layer));
  const width = finitePositive(layer.baseTransform.width) ?? 0;
  const height = finitePositive(layer.baseTransform.height) ?? 0;
  const dimensions = `${width > 0 ? `width:${formatNumber(width)}px;` : ""}${height > 0 ? `height:${formatNumber(height)}px;` : ""}`;
  const style = `${dimensions}z-index:${Math.trunc(layer.zIndex)};transform:${transform};opacity:${formatNumber(clamp01(layer.baseTransform.opacity))}`;
  const timing = `data-start="${formatSeconds(layer.startMs)}" data-duration="${formatSeconds(layer.durationMs)}" data-track-index="${Math.trunc(layer.zIndex)}"`;
  const common = `id="${domId}" data-layer-id="${escapeAttribute(layer.id)}" class="${classNames}" ${timing} style="${escapeAttribute(style)}"`;

  if (layer.type === "text") {
    const authoredStyle = layer.textStyle;
    const fontFamily = safeFont(authoredStyle?.fontFamily);
    const fontSize = finitePositive(authoredStyle?.fontSize) ?? 48;
    const fontWeight = safeFontWeight(authoredStyle?.fontWeight);
    const color = safeColor(authoredStyle?.color, "#ffffff");
    const align = safeTextAlign(authoredStyle?.textAlign);
    const lineHeight = clamp(authoredStyle?.lineHeight ?? 1.15, 0.5, 10);
    const textStyle = `display:block;width:100%;font-family:${fontFamily};font-size:${formatNumber(fontSize)}px;font-weight:${fontWeight};color:${color};text-align:${align};line-height:${formatNumber(lineHeight)}`;
    return `<div ${common}><span class="eac-text" style="${escapeAttribute(textStyle)}">${escapeHtml(layer.text ?? "")}</span>${children}</div>`;
  }

  if (layer.type === "group") return `<div ${common}>${children}</div>`;

  if (layer.type === "audio") {
    if (!asset) return "";
    const audio = layer.audio;
    const volume = audio?.muted ? 0 : clampGain(audio?.gain ?? 1);
    return `<audio ${common} preload="auto" src="${escapeAttribute(asset.src)}" data-media-start="${formatSeconds(layer.sourceInMs)}" data-playback-rate="${formatNumber(layer.playbackRate)}" data-volume="${formatNumber(volume)}"></audio>`;
  }

  if (!asset) {
    return `<div ${common}>Missing asset${children}</div>`;
  }

  if (layer.type === "video") {
    const video = `<video ${common} preload="auto" src="${escapeAttribute(asset.src)}" data-media-start="${formatSeconds(layer.sourceInMs)}" data-playback-rate="${formatNumber(layer.playbackRate)}" muted playsinline></video>`;
    const audioSettings = layer.audio;
    if (!audioSettings || audioSettings.muted || audioSettings.gain <= 0) return video;
    return `${video}\n<audio id="${domId}-audio" class="eac-audio" ${timing} preload="auto" src="${escapeAttribute(asset.src)}" data-media-start="${formatSeconds(layer.sourceInMs)}" data-playback-rate="${formatNumber(layer.playbackRate)}" data-volume="${formatNumber(clampGain(audioSettings.gain))}"></audio>`;
  }

  return `<img ${common} src="${escapeAttribute(asset.src)}" alt="">`;
}

function compileLayerAnimation(layer: LayerV1, compositionDurationMs: number): string | null {
  if (layer.keyframes.length === 0 && layer.transitions.length === 0) return null;
  const durationMs = Math.min(layer.durationMs, compositionDurationMs - layer.startMs);
  const times = new Set<number>([0, durationMs]);
  for (const keyframe of layer.keyframes) times.add(clamp(keyframe.atMs, 0, durationMs));
  for (const transition of layer.transitions) {
    const transitionDuration = clamp(transition.durationMs, 0, durationMs);
    if (transition.phase === "in") times.add(transitionDuration);
    else times.add(durationMs - transitionDuration);
  }

  const frames = [...times]
    .sort((left, right) => left - right)
    .map((timeMs) => {
      const state = stateAt(layer, timeMs);
      const percent = durationMs <= 0 ? 0 : (timeMs / durationMs) * 100;
      const easing = easingAt(layer.keyframes, layer.transitions, timeMs, durationMs);
      return `${formatNumber(percent)}%{transform:${transformForState(state)};opacity:${formatNumber(clamp01(state.opacity))};animation-timing-function:${easing}}`;
    })
    .join("");
  const suffix = shortHash(layer.id);
  return `@keyframes eac-kf-${suffix}{${frames}}.eac-animated-${suffix}{animation-name:eac-kf-${suffix};animation-duration:${formatNumber(durationMs / 1000)}s;animation-timing-function:linear;animation-fill-mode:both;animation-iteration-count:1;animation-play-state:paused}`;
}

function stateAt(layer: LayerV1, timeMs: number): NumericState {
  const base = baseState(layer);
  const state = {
    x: interpolateProperty(layer.keyframes, "x", timeMs, base.x),
    y: interpolateProperty(layer.keyframes, "y", timeMs, base.y),
    scaleX: interpolateScale(layer.keyframes, "scaleX", timeMs, base.scaleX),
    scaleY: interpolateScale(layer.keyframes, "scaleY", timeMs, base.scaleY),
    rotation: interpolateProperty(layer.keyframes, "rotation", timeMs, base.rotation),
    opacity: interpolateProperty(layer.keyframes, "opacity", timeMs, base.opacity),
  };
  applyTransitions(state, layer.transitions, timeMs, layer.durationMs);
  return state;
}

function applyTransitions(
  state: NumericState,
  transitions: readonly TransitionLike[],
  timeMs: number,
  durationMs: number,
): void {
  for (const transition of transitions) {
    const transitionDuration = clamp(transition.durationMs, 0, durationMs);
    if (transitionDuration <= 0) continue;
    const progress = transition.phase === "in"
      ? clamp(timeMs / transitionDuration, 0, 1)
      : clamp((timeMs - (durationMs - transitionDuration)) / transitionDuration, 0, 1);
    if (transition.phase === "out" && timeMs < durationMs - transitionDuration) continue;
    if (transition.kind === "fade") {
      state.opacity *= transition.phase === "in" ? progress : 1 - progress;
    } else if (transition.kind === "scale") {
      const scale = transition.phase === "in" ? 0.9 + progress * 0.1 : 1 - progress * 0.1;
      state.scaleX *= scale;
      state.scaleY *= scale;
    } else if (transition.kind === "slide") {
      const distance = 64;
      const amount = transition.phase === "in" ? 1 - progress : progress;
      switch (transition.direction) {
        case "right":
          state.x += distance * amount;
          break;
        case "up":
          state.y -= distance * amount;
          break;
        case "down":
          state.y += distance * amount;
          break;
        case "left":
        default:
          state.x -= distance * amount;
      }
    }
  }
}

function baseState(layer: LayerV1): NumericState {
  return {
    x: finite(layer.baseTransform.x, 0),
    y: finite(layer.baseTransform.y, 0),
    scaleX: finite(layer.baseTransform.scaleX, 1),
    scaleY: finite(layer.baseTransform.scaleY, 1),
    rotation: finite(layer.baseTransform.rotation, 0),
    opacity: clamp01(finite(layer.baseTransform.opacity, 1)),
  };
}

function interpolateProperty(
  keyframes: readonly KeyframeLike[],
  property: string,
  timeMs: number,
  fallback: number,
): number {
  const points = keyframes
    .filter((keyframe) => keyframe.property === property && typeof keyframe.value === "number")
    .map((keyframe) => ({ time: keyframe.atMs, value: keyframe.value as number }))
    .sort((left, right) => left.time - right.time);
  return interpolatePoints(points, timeMs, fallback);
}

function interpolateScale(
  keyframes: readonly KeyframeLike[],
  property: "scaleX" | "scaleY",
  timeMs: number,
  fallback: number,
): number {
  return interpolateProperty(keyframes, property, timeMs, fallback);
}

function interpolatePoints(
  points: readonly { time: number; value: number }[],
  timeMs: number,
  fallback: number,
): number {
  if (points.length === 0) return fallback;
  const before = [...points].reverse().find((point) => point.time <= timeMs) ?? { time: 0, value: fallback };
  const after = points.find((point) => point.time >= timeMs) ?? points.at(-1);
  if (!after || before.time === after.time) return before.value;
  const ratio = clamp((timeMs - before.time) / (after.time - before.time), 0, 1);
  return before.value + (after.value - before.value) * ratio;
}

function easingAt(
  keyframes: readonly KeyframeLike[],
  transitions: readonly TransitionLike[],
  timeMs: number,
  durationMs: number,
): string {
  const transition = transitions.find((candidate) => {
    const start = candidate.phase === "in" ? 0 : durationMs - candidate.durationMs;
    return Math.abs(start - timeMs) < 0.001;
  });
  if (transition && SAFE_EASING_PATTERN.test(transition.easing)) return transition.easing;
  const point = [...keyframes]
    .filter((keyframe) => keyframe.atMs <= timeMs)
    .sort((left, right) => right.atMs - left.atMs)[0];
  return point && SAFE_EASING_PATTERN.test(point.easing) ? point.easing : "linear";
}

function transformForState(state: NumericState): string {
  return `translate3d(${formatNumber(state.x)}px,${formatNumber(state.y)}px,0) rotate(${formatNumber(state.rotation)}deg) scale(${formatNumber(state.scaleX)},${formatNumber(state.scaleY)})`;
}

function compareLayers(left: LayerV1, right: LayerV1): number {
  return left.zIndex - right.zIndex || left.id.localeCompare(right.id);
}

function safeFont(value: string | undefined): string {
  return value && SAFE_FONT_PATTERN.test(value) ? value : "Inter,sans-serif";
}

function safeFontWeight(value: number | string | undefined): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(clamp(Math.round(value / 100) * 100, 100, 900));
  }
  return value === "normal" || value === "bold" ? value : "400";
}

function safeTextAlign(value: string | undefined): "left" | "center" | "right" {
  return value === "center" || value === "right" ? value : "left";
}

function safeColor(value: string | undefined, fallback: string): string {
  return value && SAFE_COLOR_PATTERN.test(value.trim()) ? value.trim() : fallback;
}

function assertSafeAssetSource(source: string): void {
  if (source.startsWith("data:") || source.startsWith(`${ASSET_PROTOCOL}//`)) return;
  normalizeRelativePath(source.replace(/^\.\//, ""), "asset source");
}

function normalizeRelativePath(value: string, field: string): string {
  if (!value || value.includes("\\") || value.startsWith("/") || value.includes("://")) {
    throw new Error(`${field} must be a project-relative path`);
  }
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`${field} contains an unsafe path segment`);
  }
  return segments.map(encodePathSegment).join("/");
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replace(/%2F/gi, "");
}

function assertIdentifier(value: string, field: string): void {
  if (!IDENTIFIER_PATTERN.test(value)) throw new Error(`${field} is not a safe identifier`);
}

function layerDomId(layerId: string): string {
  return `layer-${shortHash(layerId)}`;
}

function shortHash(value: string): string {
  return sha256Hex(value).slice(0, 16);
}

function finite(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? (value as number) : fallback;
}

function finitePositive(value: number | undefined): number | null {
  return Number.isFinite(value) && (value as number) > 0 ? (value as number) : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function clampGain(value: number): number {
  return clamp(value, 0, 4);
}

function formatSeconds(milliseconds: number): string {
  return formatNumber(milliseconds / 1000);
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replaceAll("`", "&#96;");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

/** Small, dependency-free SHA-256 so this shared package stays browser-safe. */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const high = Math.floor(bitLength / 0x1_0000_0000);
  const low = bitLength >>> 0;
  view.setUint32(paddedLength - 8, high, false);
  view.setUint32(paddedLength - 4, low, false);

  const constants = SHA256_CONSTANTS;
  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const x = words[index - 15] as number;
      const y = words[index - 2] as number;
      const sigma0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3);
      const sigma1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10);
      words[index] = ((words[index - 16] as number) + sigma0 + (words[index - 7] as number) + sigma1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let index = 0; index < 64; index += 1) {
      const sum1 = rotateRight(e as number, 6) ^ rotateRight(e as number, 11) ^ rotateRight(e as number, 25);
      const choice = ((e as number) & (f as number)) ^ (~(e as number) & (g as number));
      const temp1 = ((h as number) + sum1 + choice + (constants[index] as number) + (words[index] as number)) >>> 0;
      const sum0 = rotateRight(a as number, 2) ^ rotateRight(a as number, 13) ^ rotateRight(a as number, 22);
      const majority = ((a as number) & (b as number)) ^ ((a as number) & (c as number)) ^ ((b as number) & (c as number));
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = ((d as number) + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = ((hash[0] as number) + (a as number)) >>> 0;
    hash[1] = ((hash[1] as number) + (b as number)) >>> 0;
    hash[2] = ((hash[2] as number) + (c as number)) >>> 0;
    hash[3] = ((hash[3] as number) + (d as number)) >>> 0;
    hash[4] = ((hash[4] as number) + (e as number)) >>> 0;
    hash[5] = ((hash[5] as number) + (f as number)) >>> 0;
    hash[6] = ((hash[6] as number) + (g as number)) >>> 0;
    hash[7] = ((hash[7] as number) + (h as number)) >>> 0;
  }
  return [...hash].map((value) => value.toString(16).padStart(8, "0")).join("");
}

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

const SHA256_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
