import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { assertFastStart, validateProbeDocument } from "./probe";

const expectation = {
  width: 1920,
  height: 1080,
  fps: 30,
  durationMs: 5_000,
  expectAudio: true,
};

describe("MP4 validation", () => {
  it("accepts H.264/yuv420p plus AAC with matching dimensions and duration", () => {
    expect(() => validateProbeDocument({
      streams: [
        { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1920, height: 1080, avg_frame_rate: "30/1" },
        { codec_type: "audio", codec_name: "aac" },
      ],
      format: { duration: "5.033" },
    }, expectation)).not.toThrow();
  });

  it("rejects a render with the wrong frame rate", () => {
    expect(() => validateProbeDocument({
      streams: [
        { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1920, height: 1080, avg_frame_rate: "24000/1001" },
        { codec_type: "audio", codec_name: "aac" },
      ],
      format: { duration: "5" },
    }, expectation)).toThrow(/frame rate/);
  });

  it("rejects wrong codecs, dimensions, audio, and duration", () => {
    expect(() => validateProbeDocument({
      streams: [{ codec_type: "video", codec_name: "hevc", pix_fmt: "yuv420p", width: 1920, height: 1080 }],
      format: { duration: 5 },
    }, expectation)).toThrow(/H\.264/);
    expect(() => validateProbeDocument({
      streams: [{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv444p", width: 1920, height: 1080 }],
      format: { duration: 5 },
    }, { ...expectation, expectAudio: false })).toThrow(/yuv420p/);
    expect(() => validateProbeDocument({
      streams: [{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1280, height: 720 }],
      format: { duration: 5 },
    }, { ...expectation, expectAudio: false })).toThrow(/dimensions/);
    expect(() => validateProbeDocument({
      streams: [{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1920, height: 1080 }],
      format: { duration: 7 },
    }, expectation)).toThrow(/audio/);
  });

  it("checks that the moov atom precedes media data", async () => {
    const directory = await mkdtemp(join(tmpdir(), "eac-faststart-test-"));
    try {
      const good = join(directory, "good.mp4");
      const bad = join(directory, "bad.mp4");
      const atom = (type: string): Buffer => {
        const value = Buffer.alloc(8);
        value.writeUInt32BE(8, 0);
        value.write(type, 4, 4, "ascii");
        return value;
      };
      await writeFile(good, Buffer.concat([atom("ftyp"), atom("moov"), atom("mdat")]));
      await writeFile(bad, Buffer.concat([atom("ftyp"), atom("mdat"), atom("moov")]));
      await expect(assertFastStart(good)).resolves.toBeUndefined();
      await expect(assertFastStart(bad)).rejects.toThrow(/not fast-start/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
