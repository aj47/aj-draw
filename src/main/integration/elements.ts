import { randomInt, randomUUID } from "node:crypto";
import type { AssetRecord, ExcalidrawElement } from "@eac/model";

const base = (type: string, x: number, y: number, width: number, height: number): ExcalidrawElement => ({
  id: randomUUID(),
  type,
  x,
  y,
  width,
  height,
  angle: 0,
  strokeColor: "#1f2329",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeWidth: 1,
  strokeStyle: "solid",
  roughness: 0,
  opacity: 100,
  groupIds: [],
  frameId: null,
  roundness: null,
  seed: randomInt(1, 2_147_483_647),
  version: 1,
  versionNonce: randomInt(1, 2_147_483_647),
  isDeleted: false,
  boundElements: null,
  updated: Date.now(),
  link: null,
  locked: false,
});

export function createAssetElements(
  asset: AssetRecord,
  offset = 0,
  poster?: AssetRecord,
): ExcalidrawElement[] {
  const x = 80 + (offset % 5) * 34;
  const y = 80 + (offset % 5) * 34;
  if (asset.mimeType.startsWith("image/")) {
    const naturalWidth = asset.width ?? 640;
    const naturalHeight = asset.height ?? 420;
    const scale = Math.min(1, 440 / naturalWidth, 320 / naturalHeight);
    return [{
      ...base("image", x, y, Math.max(40, naturalWidth * scale), Math.max(40, naturalHeight * scale)),
      strokeColor: "transparent",
      fileId: asset.id,
      status: "saved",
      scale: [1, 1],
      crop: null,
      customData: { assetId: asset.id, mediaKind: "image" },
    }];
  }

  const mediaKind = asset.mimeType.startsWith("video/") ? "video" : "audio";
  const groupId = randomUUID();
  const cardWidth = 420;
  const cardHeight = mediaKind === "video" ? 238 : 104;
  if (mediaKind === "video" && poster) {
    const posterWidth = poster.width ?? 1280;
    const posterHeight = poster.height ?? 720;
    const displayHeight = Math.max(160, Math.min(cardHeight, cardWidth * (posterHeight / posterWidth)));
    const imageElement = {
      ...base("image", x, y, cardWidth, displayHeight),
      strokeColor: "transparent",
      fileId: poster.id,
      status: "saved",
      scale: [1, 1],
      crop: null,
      groupIds: [groupId],
      customData: {
        assetId: asset.id,
        posterAssetId: poster.id,
        mediaKind,
      },
    };
    const label = `VIDEO  ${asset.originalFilename}`;
    const textElement = {
      ...base("text", x + 16, y + displayHeight - 38, Math.min(cardWidth - 32, label.length * 9), 24),
      strokeColor: "#ffffff",
      backgroundColor: "#17191d",
      groupIds: [groupId],
      fontSize: 17,
      fontFamily: 2,
      text: label,
      originalText: label,
      textAlign: "left",
      verticalAlign: "top",
      containerId: null,
      lineHeight: 1.25,
      autoResize: true,
      customData: { mediaKind, mediaAssetId: asset.id },
    };
    return [imageElement, textElement];
  }
  const card = {
    ...base("rectangle", x, y, cardWidth, cardHeight),
    backgroundColor: "#20242a",
    strokeColor: "#4a515b",
    groupIds: [groupId],
    roundness: { type: 3 },
    customData: { assetId: asset.id, mediaKind },
  };
  const label = `${mediaKind === "video" ? "VIDEO" : "AUDIO"}  ${asset.originalFilename}`;
  const textElement = {
    ...base("text", x + 20, y + cardHeight - 46, Math.min(cardWidth - 40, label.length * 9), 24),
    strokeColor: "#f4f1e9",
    groupIds: [groupId],
    fontSize: 18,
    fontFamily: 2,
    text: label,
    originalText: label,
    textAlign: "left",
    verticalAlign: "top",
    containerId: null,
    lineHeight: 1.25,
    autoResize: true,
    customData: { mediaKind, mediaAssetId: asset.id },
  };
  return [card, textElement];
}

export function sourceElementName(element: ExcalidrawElement): string {
  const text = typeof element.text === "string" ? element.text.trim() : "";
  return text ? text.slice(0, 80) : `${element.type} layer`;
}
