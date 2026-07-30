import { describe, expect, it } from "vitest";
import { mergeAndResample, rmsOf, VoiceActivitySegmenter } from "./voice-activity";

describe("VoiceActivitySegmenter", () => {
  it("ends an utterance only after enough speech and the silence boundary", () => {
    const segmenter = new VoiceActivitySegmenter({
      speechThreshold: 0.02,
      silenceMs: 900,
      minimumSpeechMs: 250,
    });
    expect(segmenter.push(0.001, 0)).toBe("none");
    expect(segmenter.push(0.08, 100)).toBe("speech-started");
    expect(segmenter.push(0.08, 400)).toBe("none");
    expect(segmenter.push(0.001, 1_299)).toBe("none");
    expect(segmenter.push(0.001, 1_300)).toBe("utterance-ended");
    expect(segmenter.hasSpeech).toBe(false);
  });

  it("does not submit a short noise spike as speech", () => {
    const segmenter = new VoiceActivitySegmenter({ silenceMs: 500, minimumSpeechMs: 250 });
    expect(segmenter.push(0.1, 0)).toBe("speech-started");
    expect(segmenter.push(0, 1_000)).toBe("none");
    expect(segmenter.hasSpeech).toBe(true);
  });

  it("caps a continuous instruction at the maximum duration", () => {
    const segmenter = new VoiceActivitySegmenter({ maximumUtteranceMs: 1_000 });
    expect(segmenter.push(0.1, 0)).toBe("speech-started");
    expect(segmenter.push(0.1, 999)).toBe("none");
    expect(segmenter.push(0.1, 1_000)).toBe("utterance-ended");
  });
});

describe("voice PCM helpers", () => {
  it("computes RMS and resamples captured chunks to 16 kHz", () => {
    expect(rmsOf(new Float32Array([1, -1, 1, -1]))).toBe(1);
    const result = new Float32Array(mergeAndResample([
      new Float32Array([1, 1, 0, 0]),
      new Float32Array([-1, -1, 0, 0]),
    ], 32_000, 16_000));
    expect([...result]).toEqual([1, 0, -1, 0]);
  });
});
