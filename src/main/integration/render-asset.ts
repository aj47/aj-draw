const RENDER_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
};

/**
 * HyperFrames serves a materialized project through HTTP. Keep a trusted
 * extension on each copied asset so Chromium receives the correct media MIME
 * type (SVG in particular is not safely sniffed from an extensionless URL).
 */
export function createRenderAssetSource(
  assetId: string,
  mimeType: string,
): { src: string; mimeType: string } {
  const extension = RENDER_EXTENSION_BY_MIME[mimeType.toLowerCase()];
  if (!extension) throw new Error(`Unsupported render asset MIME type: ${mimeType}`);
  return {
    src: `assets/${encodeURIComponent(assetId)}.${extension}`,
    mimeType,
  };
}
