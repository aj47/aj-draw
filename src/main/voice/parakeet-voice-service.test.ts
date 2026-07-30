import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { encodeFloat32Wav, ParakeetVoiceService } from "./parakeet-voice-service";

describe("Parakeet voice WAV encoding", () => {
  it("writes bounded mono 16-bit PCM with a valid RIFF header", () => {
    const source = new Float32Array([-2, -0.5, 0, 0.5, 2]);
    const wav = encodeFloat32Wav(source.buffer, 16_000);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(source.length * 2);
    expect(wav.readInt16LE(44)).toBe(-32_768);
    expect(wav.readInt16LE(52)).toBe(32_767);
  });

  it("keeps one worker ready and completes a validated transcription request", async () => {
    const root = await mkdtemp(join(tmpdir(), "eac-parakeet-service-"));
    const workerPath = join(root, "fake-worker.mjs");
    await writeFile(workerPath, [
      'import { createInterface } from "node:readline";',
      'console.log(JSON.stringify({ type: "ready" }));',
      'const lines = createInterface({ input: process.stdin });',
      'for await (const line of lines) {',
      '  const request = JSON.parse(line);',
      '  const bytes = await import("node:fs/promises").then(({ readFile }) => readFile(request.wavPath));',
      '  console.log(JSON.stringify({ type: "result", id: request.id, text: `voice bytes ${bytes.length}` }));',
      '}',
    ].join("\n"));
    const service = new ParakeetVoiceService({
      appDataDirectory: root,
      parakeetPythonPath: process.execPath,
      workerScriptPath: workerPath,
    });
    try {
      await Promise.all([service.prepare(), service.prepare()]);
      const text = await service.transcribe(new Float32Array([0, 0.25, -0.25]).buffer, 16_000);
      expect(text).toBe("voice bytes 50");
      const leftovers = await readFile(workerPath, "utf8");
      expect(leftovers).toContain('type: "ready"');
    } finally {
      await service.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
});
