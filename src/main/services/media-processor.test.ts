import { describe, expect, it } from "vitest";
import { probeMedia, type MediaToolRunner } from "./media-processor.js";

describe("media processor", () => {
  it("accepts an H.264/AAC MP4 without a proxy", async () => {
    const run: MediaToolRunner = async () => ({
      stdout: JSON.stringify({
        streams: [
          { codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac" },
        ],
        format: { duration: "5.25", format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
      }),
      stderr: "",
    });
    await expect(probeMedia("clip.mp4", "/ffprobe", "video", run)).resolves.toMatchObject({
      durationMs: 5250,
      width: 1920,
      height: 1080,
      requiresProxy: false,
    });
  });

  it("requires an AAC proxy for WAV audio", async () => {
    const run: MediaToolRunner = async () => ({
      stdout: JSON.stringify({
        streams: [{ codec_type: "audio", codec_name: "pcm_s16le" }],
        format: { duration: "2", format_name: "wav" },
      }),
      stderr: "",
    });
    await expect(probeMedia("voice.wav", "/ffprobe", "audio", run)).resolves.toMatchObject({
      durationMs: 2000,
      audioCodec: "pcm_s16le",
      requiresProxy: true,
    });
  });

  it("rejects files without the expected stream", async () => {
    const run: MediaToolRunner = async () => ({
      stdout: JSON.stringify({
        streams: [{ codec_type: "audio", codec_name: "aac" }],
        format: { duration: "1" },
      }),
      stderr: "",
    });
    await expect(probeMedia("fake.mp4", "/ffprobe", "video", run)).rejects.toThrow("no decodable video");
  });
});
