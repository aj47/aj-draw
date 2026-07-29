import type { CompositionV1, LayerV1 } from "@eac/model";

type AnyRecord = Record<string, unknown>;

export const compositionDurationMs = (composition: CompositionV1): number => {
  const record = composition as unknown as AnyRecord;
  return Number(record.durationMs ?? (Number(record.duration ?? 5) * 1000));
};

export const compositionFps = (composition: CompositionV1): 24 | 30 | 60 =>
  Number((composition as unknown as AnyRecord).fps ?? 30) as 24 | 30 | 60;

export const compositionSize = (composition: CompositionV1) => {
  const record = composition as unknown as AnyRecord;
  const size = (record.size ?? {}) as AnyRecord;
  return {
    width: Number(record.width ?? size.width ?? 1920),
    height: Number(record.height ?? size.height ?? 1080)
  };
};

export const compositionLayers = (composition: CompositionV1): LayerV1[] => {
  const layers = (composition as unknown as AnyRecord).layers;
  return Array.isArray(layers) ? (layers as LayerV1[]) : [];
};

export const layerName = (layer: LayerV1, index: number): string => {
  const record = layer as unknown as AnyRecord;
  return String(record.name ?? record.type ?? record.kind ?? `Layer ${index + 1}`);
};

export const layerTiming = (layer: LayerV1) => {
  const record = layer as unknown as AnyRecord;
  const time = (record.time ?? {}) as AnyRecord;
  return {
    startMs: Number(record.startMs ?? time.startMs ?? Number(time.start ?? 0) * 1000),
    durationMs: Number(
      record.durationMs ?? time.durationMs ?? Number(time.duration ?? 5) * 1000
    )
  };
};

export const withLayerTiming = (layer: LayerV1, startMs: number, durationMs: number): LayerV1 => {
  const record = layer as unknown as AnyRecord;
  if (record.time && typeof record.time === "object") {
    const time = record.time as AnyRecord;
    if ("start" in time || "duration" in time) {
      return {
        ...record,
        time: { ...time, start: startMs / 1000, duration: durationMs / 1000 }
      } as unknown as LayerV1;
    }
    return {
      ...record,
      time: { ...time, startMs, durationMs }
    } as unknown as LayerV1;
  }
  return { ...record, startMs, durationMs } as unknown as LayerV1;
};

export const withLayers = (composition: CompositionV1, layers: LayerV1[]): CompositionV1 =>
  ({ ...(composition as unknown as AnyRecord), layers } as unknown as CompositionV1);
