import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { _electron as electron, expect, test } from "@playwright/test";

const executeFile = promisify(execFile);
const workspaceRoot = resolve(import.meta.dirname, "../..");
const packagedExecutable = join(
  workspaceRoot,
  "dist/mac-arm64/Excalidraw Agent Canvas.app/Contents/MacOS/Excalidraw Agent Canvas",
);
const packagedSmokeEnabled = process.env.EAC_PACKAGED_SMOKE === "1";

test.describe("packaged HyperFrames runtime", () => {
  test.skip(!packagedSmokeEnabled, "Set EAC_PACKAGED_SMOKE=1 after pnpm package:mac");

  test("exports MP4 with the bundled browser and an empty user cache", async () => {
    test.setTimeout(180_000);
    const temporaryRoot = await mkdtemp(join(tmpdir(), "eac-packaged-render-"));
    const isolatedHome = join(temporaryRoot, "home");
    const userData = join(temporaryRoot, "user-data");
    const emptyBrowserCache = join(temporaryRoot, "empty-browser-cache");
    const outputPath = join(temporaryRoot, "packaged-smoke.mp4");
    await Promise.all([
      mkdir(isolatedHome, { recursive: true }),
      mkdir(userData, { recursive: true }),
      mkdir(emptyBrowserCache, { recursive: true }),
    ]);

    const environment = {
      ...process.env,
      HOME: isolatedHome,
      XDG_CONFIG_HOME: join(temporaryRoot, "xdg-config"),
      XDG_CACHE_HOME: join(temporaryRoot, "xdg-cache"),
      PUPPETEER_CACHE_DIR: emptyBrowserCache,
      ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
    };
    delete environment.ELECTRON_RUN_AS_NODE;
    delete environment.PRODUCER_HEADLESS_SHELL_PATH;
    delete environment.PUPPETEER_EXECUTABLE_PATH;
    delete environment.CODEX_HOME;
    delete environment.OPENAI_API_KEY;

    const application = await electron.launch({
      executablePath: packagedExecutable,
      args: [`--user-data-dir=${userData}`],
      cwd: dirname(packagedExecutable),
      env: environment,
    });
    try {
      const page = await application.firstWindow();
      const rendererErrors: string[] = [];
      page.on("pageerror", (error) => rendererErrors.push(error.message));
      await page.waitForLoadState("domcontentloaded");

      await application.evaluate(({ dialog }, requestedOutputPath) => {
        const mutableDialog = dialog as unknown as {
          showSaveDialog: (...args: unknown[]) => Promise<{ canceled: boolean; filePath: string }>;
        };
        mutableDialog.showSaveDialog = async () => ({
          canceled: false,
          filePath: requestedOutputPath,
        });
      }, outputPath);

      const preflight = await page.evaluate(() => window.eac.system.preflight());
      expect(preflight).toMatchObject({
        platform: "darwin",
        arch: "arm64",
        ffmpeg: true,
        ffprobe: true,
        browser: true,
      });

      await expect(page.getByRole("heading", { name: "Agent Canvas" })).toBeVisible();
      await page.getByLabel("Project name").fill("Packaged Studio smoke");
      await page.getByRole("button", { name: "Create project" }).click();
      await expect(page.getByRole("region", { name: "Infinite canvas" })).toBeVisible();
      await page.getByTitle("Open Image Studio").click();
      await expect(page.getByText("IMAGE STUDIO")).toBeVisible();
      expect(rendererErrors).toEqual([]);

      const result = await page.evaluate(async () => {
        const sourceElement = {
          id: "packaged-smoke-shape",
          type: "rectangle",
          x: 10,
          y: 10,
          width: 100,
          height: 60,
          angle: 0,
          opacity: 100,
          isDeleted: false,
          groupIds: [],
          strokeColor: "#20242a",
          backgroundColor: "#f4b860",
          strokeWidth: 2,
          strokeStyle: "solid",
          roundness: null,
          version: 1,
          versionNonce: 1,
          seed: 1,
        };
        const created = await window.eac.projects.create("Packaged render smoke");
        const saved = await window.eac.projects.commit({
          projectId: created.snapshot.projectId,
          baseVersionId: created.snapshot.versionId,
          cause: "direct-edit",
          scene: {
            elements: [sourceElement],
            appState: { viewBackgroundColor: "#ffffff" },
            files: {},
          },
        });
        const withComposition = await window.eac.compositions.create({
          projectId: saved.snapshot.projectId,
          baseVersionId: saved.snapshot.versionId,
          name: "Packaged smoke",
          width: 320,
          height: 180,
          fps: 30,
          durationMs: 500,
          sourceElements: [sourceElement],
        });
        const compositionId = Object.keys(withComposition.snapshot.compositions)[0];
        if (!compositionId) throw new Error("Composition creation returned no composition");

        return await new Promise<Record<string, unknown>>((resolvePromise, reject) => {
          const timeout = window.setTimeout(() => {
            unsubscribe();
            reject(new Error("Packaged render did not finish within 120 seconds"));
          }, 120_000);
          const finish = (job: Record<string, unknown>) => {
            window.clearTimeout(timeout);
            unsubscribe();
            if (job.status === "succeeded") resolvePromise(job);
            else reject(new Error(String(job.error ?? `Render ended in ${String(job.status)}`)));
          };
          const unsubscribe = window.eac.renders.onUpdate((job) => {
            if (["succeeded", "failed", "cancelled"].includes(job.status)) finish(job);
          });
          void window.eac.renders.start({
            projectId: withComposition.snapshot.projectId,
            compositionId,
          }).then((job) => {
            if (["succeeded", "failed", "cancelled"].includes(job.status)) finish(job);
          }).catch((error) => {
            window.clearTimeout(timeout);
            unsubscribe();
            reject(error);
          });
        });
      });

      expect(result.status).toBe("succeeded");
      expect((await stat(outputPath)).size).toBeGreaterThan(0);
      const { stdout } = await executeFile("/opt/homebrew/bin/ffprobe", [
        "-v", "error",
        "-show_entries", "stream=codec_name,pix_fmt,width,height:format=duration",
        "-of", "json",
        outputPath,
      ]);
      const probe = JSON.parse(stdout) as {
        streams?: Array<{ codec_name?: string; pix_fmt?: string; width?: number; height?: number }>;
        format?: { duration?: string };
      };
      expect(probe.streams?.[0]).toMatchObject({
        codec_name: "h264",
        pix_fmt: "yuv420p",
        width: 320,
        height: 180,
      });
      expect(Number(probe.format?.duration)).toBeCloseTo(0.5, 1);

      const mp4Prefix = await readFile(outputPath);
      const moov = mp4Prefix.indexOf(Buffer.from("moov"));
      const mdat = mp4Prefix.indexOf(Buffer.from("mdat"));
      expect(moov).toBeGreaterThan(0);
      expect(mdat).toBeGreaterThan(0);
      expect(moov).toBeLessThan(mdat);
      expect(rendererErrors).toEqual([]);
    } finally {
      await application.close().catch(() => undefined);
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});
