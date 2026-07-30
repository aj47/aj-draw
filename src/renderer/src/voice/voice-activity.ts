export type VoiceActivityEvent = "none" | "speech-started" | "utterance-ended";

export type VoiceActivityOptions = {
  speechThreshold?: number;
  silenceMs?: number;
  minimumSpeechMs?: number;
  maximumUtteranceMs?: number;
};

export class VoiceActivitySegmenter {
  private readonly speechThreshold: number;
  private readonly silenceMs: number;
  private readonly minimumSpeechMs: number;
  private readonly maximumUtteranceMs: number;
  private speechStartedAt: number | null = null;
  private lastSpeechAt: number | null = null;
  private lastSampleAt: number | null = null;
  private voicedMs = 0;

  constructor(options: VoiceActivityOptions = {}) {
    this.speechThreshold = options.speechThreshold ?? 0.025;
    this.silenceMs = options.silenceMs ?? 900;
    this.minimumSpeechMs = options.minimumSpeechMs ?? 250;
    this.maximumUtteranceMs = options.maximumUtteranceMs ?? 30_000;
  }

  get hasSpeech(): boolean {
    return this.speechStartedAt !== null;
  }

  push(rms: number, nowMs: number): VoiceActivityEvent {
    const previousAt = this.lastSampleAt ?? nowMs;
    const elapsed = Math.max(0, nowMs - previousAt);
    this.lastSampleAt = nowMs;
    const speech = Number.isFinite(rms) && rms >= this.speechThreshold;
    if (this.speechStartedAt === null) {
      if (!speech) return "none";
      this.speechStartedAt = nowMs;
      this.lastSpeechAt = nowMs;
      this.voicedMs = elapsed;
      return "speech-started";
    }
    if (speech) {
      this.lastSpeechAt = nowMs;
      this.voicedMs += elapsed;
    }
    if (nowMs - this.speechStartedAt >= this.maximumUtteranceMs) {
      this.reset(nowMs);
      return "utterance-ended";
    }
    if (
      this.lastSpeechAt !== null &&
      this.voicedMs >= this.minimumSpeechMs &&
      nowMs - this.lastSpeechAt >= this.silenceMs
    ) {
      this.reset(nowMs);
      return "utterance-ended";
    }
    return "none";
  }

  reset(nowMs: number | null = null): void {
    this.speechStartedAt = null;
    this.lastSpeechAt = null;
    this.lastSampleAt = nowMs;
    this.voicedMs = 0;
  }
}

export function rmsOf(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

export function mergeAndResample(
  chunks: readonly Float32Array[],
  sourceRate: number,
  targetRate = 16_000,
): ArrayBuffer {
  const sourceLength = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (sourceLength === 0) return new ArrayBuffer(0);
  const source = new Float32Array(sourceLength);
  let offset = 0;
  for (const chunk of chunks) {
    source.set(chunk, offset);
    offset += chunk.length;
  }
  if (sourceRate === targetRate) return source.buffer;
  const ratio = sourceRate / targetRate;
  const outputLength = Math.max(1, Math.floor(source.length / ratio));
  const output = new Float32Array(outputLength);
  for (let outputIndex = 0; outputIndex < outputLength; outputIndex += 1) {
    const start = Math.floor(outputIndex * ratio);
    const end = Math.max(start + 1, Math.min(source.length, Math.floor((outputIndex + 1) * ratio)));
    let sum = 0;
    for (let sourceIndex = start; sourceIndex < end; sourceIndex += 1) sum += source[sourceIndex] ?? 0;
    output[outputIndex] = sum / (end - start);
  }
  return output.buffer;
}
