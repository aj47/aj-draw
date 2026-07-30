import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const execFileAsync = promisify(execFile);
const workspaceRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test.describe("Hands-Free Agent local Parakeet smoke", () => {
  test.skip(process.env.EAC_VOICE_SMOKE !== "1", "Set EAC_VOICE_SMOKE=1 for the local microphone/Parakeet smoke");

  test("segments fake microphone speech and places the transcript in the existing prompt", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "eac-voice-e2e-"));
    const isolatedHome = join(temporaryRoot, "home");
    const userData = join(temporaryRoot, "user-data");
    const aiffPath = join(temporaryRoot, "instruction.aiff");
    const wavPath = join(temporaryRoot, "instruction.wav");
    await Promise.all([mkdir(isolatedHome, { recursive: true }), mkdir(userData, { recursive: true })]);
    await execFileAsync("/usr/bin/say", ["-o", aiffPath, "create a red rectangle and place it in the center"]);
    await execFileAsync("/opt/homebrew/bin/ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", "-i", aiffPath,
      "-af", "apad=pad_dur=2", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath,
    ]);
    const environment = {
      ...process.env,
      HOME: isolatedHome,
      XDG_CONFIG_HOME: join(temporaryRoot, "xdg-config"),
      XDG_CACHE_HOME: join(temporaryRoot, "xdg-cache"),
      ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
      EAC_TRANSCRIBE_ANYTHING_PATH:
        process.env.EAC_TRANSCRIBE_ANYTHING_PATH ?? join(homedir(), ".local", "bin", "transcribe-anything"),
    };
    delete environment.ELECTRON_RUN_AS_NODE;
    let application: Awaited<ReturnType<typeof electron.launch>> | undefined;
    try {
      application = await electron.launch({
        args: [
          workspaceRoot,
          `--user-data-dir=${userData}`,
          "--use-fake-device-for-media-stream",
          "--use-fake-ui-for-media-stream",
          `--use-file-for-fake-audio-capture=${wavPath}%noloop`,
        ],
        cwd: workspaceRoot,
        env: environment,
      });
      const page = await application.firstWindow();
      const wavBase64 = (await readFile(wavPath)).toString("base64");
      await page.evaluate((encodedWav) => {
        navigator.mediaDevices.getUserMedia = async () => {
          const context = new AudioContext();
          const destination = context.createMediaStreamDestination();
          const bytes = Uint8Array.from(atob(encodedWav), (character) => character.charCodeAt(0));
          const buffer = await context.decodeAudioData(bytes.buffer);
          const source = context.createBufferSource();
          source.buffer = buffer;
          source.connect(destination);
          source.start(context.currentTime + 0.1);
          (window as unknown as { __voiceSmokeContext: AudioContext }).__voiceSmokeContext = context;
          return destination.stream;
        };
      }, wavBase64);
      await page.getByLabel("Project name").fill("Voice smoke");
      await page.getByRole("button", { name: "Create project" }).click();
      const toggle = page.getByRole("button", { name: "Turn on Hands-Free Agent" });
      await expect(toggle).toBeVisible();
      await toggle.click();
      await expect(page.getByText(/Preparing Parakeet|Connecting microphone|Listening for a voice instruction/)).toBeVisible({ timeout: 120_000 });
      await expect.poll(
        () => page.getByLabel("Ask the canvas agent").inputValue(),
        { timeout: 60_000, intervals: [100] },
      ).toMatch(/red rectangle/i);
      await page.getByRole("button", { name: "Turn off Hands-Free Agent" }).click();
      await expect(page.getByRole("button", { name: "Turn on Hands-Free Agent" })).toBeVisible();
    } finally {
      await application?.close().catch(() => undefined);
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});
