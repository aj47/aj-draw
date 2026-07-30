import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";

const workspaceRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const execFileAsync = promisify(execFile);

type RunningApp = {
  app: ElectronApplication;
  page: Page;
  temporaryRoot: string;
  rendererErrors: string[];
};

async function launchIsolatedApp(width: number, height: number): Promise<RunningApp> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "eac-e2e-"));
  const isolatedHome = join(temporaryRoot, "home");
  const userData = join(temporaryRoot, "user-data");
  await Promise.all([
    mkdir(isolatedHome, { recursive: true }),
    mkdir(userData, { recursive: true }),
  ]);

  const environment = {
    ...process.env,
    HOME: isolatedHome,
    XDG_CONFIG_HOME: join(temporaryRoot, "xdg-config"),
    XDG_CACHE_HOME: join(temporaryRoot, "xdg-cache"),
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
  };
  delete environment.ELECTRON_RUN_AS_NODE;
  delete environment.CODEX_HOME;
  delete environment.OPENAI_API_KEY;

  let app: ElectronApplication | undefined;
  try {
    app = await electron.launch({
      args: [workspaceRoot, `--user-data-dir=${userData}`],
      cwd: workspaceRoot,
      env: environment,
    });
    const page = await app.firstWindow();
    const rendererErrors: string[] = [];
    page.on("pageerror", (error) => rendererErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") rendererErrors.push(message.text());
    });
    page.on("crash", () => rendererErrors.push("Renderer process crashed"));

    await app.evaluate(({ BrowserWindow }, size) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) throw new Error("The application did not create its main window");
      window.setSize(size.width, size.height);
      window.center();
    }, { width, height });
    await page.waitForLoadState("domcontentloaded");

    return { app, page, temporaryRoot, rendererErrors };
  } catch (error) {
    await app?.close().catch(() => undefined);
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw error;
  }
}

async function closeIsolatedApp(running: RunningApp | undefined): Promise<void> {
  if (!running) return;
  await running.app.close().catch(() => undefined);
  await rm(running.temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function createProject(page: Page, name: string): Promise<void> {
  await expect(page.getByRole("heading", { name: "Agent Canvas" })).toBeVisible();
  await expect(page.getByText("Your projects will appear here after the first save.")).toBeVisible();
  await page.getByLabel("Project name").fill(name);
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("region", { name: "Infinite canvas" })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator(".excalidraw")).toBeVisible();
}

async function drawSelectedRectangle(page: Page): Promise<void> {
  const canvas = page.getByRole("region", { name: "Infinite canvas" });
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("Could not measure the canvas");

  await page.keyboard.press("r");
  await page.mouse.move(bounds.x + 250, bounds.y + 160);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 410, bounds.y + 265, { steps: 8 });
  await page.mouse.up();
}

async function readOnlyProjectSnapshot(running: RunningApp): Promise<Record<string, any>> {
  const projectsRoot = join(
    running.temporaryRoot,
    "home",
    "Library",
    "Application Support",
    "Excalidraw Agent Canvas",
    "Projects",
  );
  const projectIds = (await readdir(projectsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name);
  if (projectIds.length !== 1 || !projectIds[0]) {
    throw new Error(`Expected one test project, found ${projectIds.length}`);
  }
  const projectRoot = join(projectsRoot, projectIds[0]);
  const head = (await readFile(join(projectRoot, "HEAD"), "utf8")).trim();
  return JSON.parse(await readFile(join(projectRoot, "history", `${head}.json`), "utf8"));
}

async function runCli(running: RunningApp, ...args: string[]): Promise<any> {
  const result = await execFileAsync(process.execPath, [join(workspaceRoot, "bin", "aj-draw.mjs"), ...args], {
    cwd: workspaceRoot,
    env: {
      ...process.env,
      EAC_CLI_CONNECTION: join(running.temporaryRoot, "user-data", "cli", "connection.json"),
    },
  });
  return JSON.parse(result.stdout);
}

for (const size of [
  { width: 1100, height: 700 },
  { width: 1440, height: 900 },
  { width: 2560, height: 1440 },
]) {
  test.describe(`${size.width}x${size.height} desktop shell`, () => {
    let running: RunningApp | undefined;

    test.afterEach(async () => {
      await closeIsolatedApp(running);
      running = undefined;
    });

    test("creates a local project, resets one-turn scope, and opens a clean composition preview", async () => {
      running = await launchIsolatedApp(size.width, size.height);
      const { app, page, rendererErrors } = running;

      await createProject(page, `Acceptance ${size.width}`);

      await page.getByRole("button", { name: "Present canvas" }).click();
      const presentation = page.locator(".workspace.is-presenting");
      await expect(presentation).toBeVisible();
      await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]?.isFullScreen() ?? false,
      )).toBe(true);
      await expect(page.locator(".excalidraw .layer-ui__wrapper")).toBeHidden();
      await expect(page.getByLabel("Ask the canvas agent")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Open Image Studio" })).toHaveCount(0);
      const [presentationBounds, presentationViewport] = await Promise.all([
        page.getByRole("region", { name: "Infinite canvas" }).boundingBox(),
        page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })),
      ]);
      expect(presentationBounds).not.toBeNull();
      expect(presentationBounds!.x).toBeCloseTo(0, 0);
      expect(presentationBounds!.y).toBeCloseTo(0, 0);
      expect(presentationBounds!.width).toBeCloseTo(presentationViewport.width, 0);
      expect(presentationBounds!.height).toBeCloseTo(presentationViewport.height, 0);
      await page.keyboard.press("Escape");
      await expect(page.locator(".workspace.is-presenting")).toHaveCount(0);
      await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]?.isFullScreen() ?? false,
      )).toBe(false);
      await expect(page.getByRole("button", { name: "Present canvas" })).toBeVisible();

      const scope = page.getByRole("button", { name: "Agent scope: Selection" });
      await expect(scope).toBeVisible();
      await expect(page.getByText("No selection · creation is limited to the visible viewport")).toBeVisible();
      await scope.click();
      await expect(page.getByRole("button", { name: "Agent scope: Full canvas" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // Exercise the real preload subscription without making a network/authenticated turn.
      // A completed turn must reset the single-use Full canvas scope to Selection.
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.webContents.send("agent:event", { type: "completed" });
      });
      await expect(page.getByRole("button", { name: "Agent scope: Selection" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );

      await expect
        .poll(async () => page.getByLabel("Ask the canvas agent").getAttribute("placeholder"), {
          timeout: 35_000,
        })
        .toContain("Connect Codex");
      await expect(page.getByRole("alert")).toHaveCount(0);

      await drawSelectedRectangle(page);
      await page.getByRole("button", { name: "Animate" }).click();

      const dialog = page.getByRole("dialog", { name: "Create a composition" });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel("Stage")).toHaveValue("1920x1080");
      await expect(dialog.getByLabel("Frame rate")).toHaveValue("30");
      await expect(dialog.getByLabel("Duration")).toHaveValue("5");
      await dialog.getByRole("button", { name: "Open timeline" }).click();

      await expect(page.getByRole("region", { name: "Composition timeline" })).toBeVisible();
      await expect(page.getByRole("complementary", { name: "Composition preview" })).toBeVisible();
      await expect(page.getByText("30 fps · snap to frame · 5.0s")).toBeVisible();

      await page.getByRole("button", { name: "Clean preview", exact: true }).click();
      const cleanPreview = page.locator(".preview-stage.is-clean");
      await expect(cleanPreview).toBeVisible();
      await expect(page.getByRole("button", { name: "Back to editor" })).toBeVisible();
      await expect(page.getByText("Compiling local preview…")).toBeHidden({ timeout: 10_000 });
      const [previewBounds, viewport] = await Promise.all([
        cleanPreview.boundingBox(),
        page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })),
      ]);
      expect(previewBounds).not.toBeNull();
      expect(previewBounds!.x).toBeCloseTo(0, 0);
      expect(previewBounds!.y).toBeCloseTo(0, 0);
      expect(previewBounds!.width).toBeCloseTo(viewport.width, 0);
      expect(previewBounds!.height).toBeCloseTo(viewport.height, 0);

      await page.getByRole("button", { name: "Back to editor" }).click();
      await expect(page.locator(".preview-stage.is-clean")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Clean preview", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Clean preview", exact: true }).click();
      await page.keyboard.press("Escape");
      await expect(page.locator(".preview-stage.is-clean")).toHaveCount(0);
      expect(rendererErrors).toEqual([]);
    });
  });
}

test.describe("autosave teardown safety", () => {
  let running: RunningApp | undefined;

  test.afterEach(async () => {
    await closeIsolatedApp(running);
    running = undefined;
  });

  test("flushes a pending keyboard edit before the project switch and window close", async () => {
    running = await launchIsolatedApp(1440, 900);
    const { app, page, rendererErrors } = running;
    const projectName = "Flush safety";
    await createProject(page, projectName);
    await drawSelectedRectangle(page);

    await expect.poll(async () => {
      try {
        return (await readOnlyProjectSnapshot(running!)).elements.length;
      } catch {
        return 0;
      }
    }).toBe(1);
    const firstSavedX = Number((await readOnlyProjectSnapshot(running)).elements[0]?.x);

    await page.keyboard.press("ArrowRight");
    await page.getByTestId("main-menu-trigger").click();
    await page.getByText("Project library", { exact: true }).click();
    await expect(page.getByRole("heading", { name: "Agent Canvas" })).toBeVisible();
    const switchedX = Number((await readOnlyProjectSnapshot(running)).elements[0]?.x);
    expect(switchedX).toBeGreaterThan(firstSavedX);

    await page.getByRole("button", { name: new RegExp(projectName) }).click();
    await expect(page.getByRole("region", { name: "Infinite canvas" })).toBeVisible();
    await expect(page.getByText("No selection · creation is limited to the visible viewport")).toBeVisible();
    const canvasBounds = await page.getByRole("region", { name: "Infinite canvas" }).boundingBox();
    if (!canvasBounds) throw new Error("Could not measure the reopened canvas");
    await page.keyboard.press("1");
    await page.mouse.move(canvasBounds.x + 200, canvasBounds.y + 120);
    await page.mouse.down();
    await page.mouse.move(canvasBounds.x + 520, canvasBounds.y + 350, { steps: 4 });
    await page.mouse.up();
    await expect(page.getByText("1 selected element")).toBeVisible();
    const beforeCloseX = Number((await readOnlyProjectSnapshot(running)).elements[0]?.x);
    await page.keyboard.press("ArrowRight");

    const rendererClosed = page.waitForEvent("close");
    await app.evaluate(({ BrowserWindow }) => {
      setTimeout(() => BrowserWindow.getAllWindows()[0]?.close(), 0);
    });
    await rendererClosed;

    const closedX = Number((await readOnlyProjectSnapshot(running)).elements[0]?.x);
    expect(closedX).toBeGreaterThan(beforeCloseX);
    expect(rendererErrors).toEqual([]);
  });
});

test.describe("Codex CLI bridge", () => {
  let running: RunningApp | undefined;

  test.afterEach(async () => {
    await closeIsolatedApp(running);
    running = undefined;
  });

  test("reads live scope, stages a reviewed operation, accepts it, and controls presentation", async () => {
    running = await launchIsolatedApp(1440, 900);
    const { app, page, rendererErrors, temporaryRoot } = running;
    await createProject(page, "CLI canvas").catch((error) => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nRenderer errors: ${rendererErrors.join(" | ")}`);
    });

    await expect.poll(async () => {
      try {
        return (await runCli(running!, "status")).activeProject?.projectId ?? null;
      } catch {
        return null;
      }
    }).not.toBeNull();

    const context = await runCli(running, "context").catch((error) => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nRenderer errors: ${rendererErrors.join(" | ")}`);
    });
    expect(context.scope).toBe("selection");
    expect(context.selectionIds).toEqual([]);
    expect(context.elements).toEqual([]);
    const proposalPath = join(temporaryRoot, "proposal.json");
    await writeFile(proposalPath, JSON.stringify({
      summary: "Add a CLI-controlled highlight card",
      operations: [{
        schemaVersion: 1,
        kind: "element.create",
        element: {
          id: "cli-highlight-card",
          type: "rectangle",
          x: context.viewport.x + 100,
          y: context.viewport.y + 100,
          width: 320,
          height: 180,
          angle: 0,
          strokeColor: "#20242a",
          backgroundColor: "#fff4d6",
          fillStyle: "solid",
          strokeWidth: 2,
          strokeStyle: "solid",
          roughness: 1,
          opacity: 100,
          groupIds: [],
          frameId: null,
          roundness: { type: 3 },
          seed: 142857,
          version: 1,
          versionNonce: 314159,
          index: "a0",
          isDeleted: false,
          boundElements: null,
          updated: 0,
          link: null,
          locked: false,
        },
      }],
    }), "utf8");

    const staged = await runCli(
      running,
      "proposal", "stage",
      "--base-version", context.project.versionId,
      "--file", proposalPath,
    );
    expect(staged.summary).toContain("CLI-controlled");
    await expect(page.getByRole("complementary", { name: "Staged agent changes" })).toBeVisible();
    await expect(page.getByText("Add a CLI-controlled highlight card")).toBeVisible();

    const rejectedDirectCommit = await page.evaluate(async ({ projectId, versionId }) => {
      try {
        await window.eac.projects.commit({
          projectId,
          baseVersionId: versionId,
          cause: "direct-edit",
          scene: { elements: [], appState: { viewBackgroundColor: "#ffffff" }, files: {} }
        });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }, { projectId: context.project.id, versionId: context.project.versionId });
    expect(rejectedDirectCommit).toMatch(/Accept or reject the staged proposal/u);

    // Reopening the same project must reconcile the renderer with the
    // main-owned proposal instead of silently losing the review controls.
    await runCli(running, "projects", "open", context.project.id);
    await expect(page.getByRole("complementary", { name: "Staged agent changes" })).toBeVisible();

    // The amber ghost must remain outside immutable history even after the
    // normal autosave idle boundary and a pointer-up event.
    await page.waitForTimeout(1_000);
    const canvasBounds = await page.getByRole("region", { name: "Infinite canvas" }).boundingBox();
    if (!canvasBounds) throw new Error("Could not measure the staged canvas");
    await page.mouse.click(canvasBounds.x + 40, canvasBounds.y + 40);
    await page.waitForTimeout(250);
    const stagedSnapshot = await readOnlyProjectSnapshot(running);
    expect(stagedSnapshot.versionId).toBe(context.project.versionId);
    expect(stagedSnapshot.elements).toHaveLength(0);
    expect((await runCli(running, "proposal", "show")).id).toBe(staged.id);

    const accepted = await runCli(running, "proposal", "accept");
    expect(accepted.accepted).toBe(true);
    await expect(page.getByRole("complementary", { name: "Staged agent changes" })).toHaveCount(0);
    await expect.poll(async () => (await readOnlyProjectSnapshot(running!)).elements.length).toBe(1);

    await runCli(running, "presentation", "on");
    await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.isFullScreen() ?? false,
    )).toBe(true);
    await expect(page.locator(".workspace.is-presenting")).toBeVisible();
    await runCli(running, "presentation", "off");
    await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.isFullScreen() ?? false,
    )).toBe(false);
    expect(rendererErrors).toEqual([]);
  });

  test("creates a Unicode-named project and imports a managed local asset", async () => {
    running = await launchIsolatedApp(1440, 900);
    const { page, rendererErrors, temporaryRoot } = running;
    const name = "Token Saver House — Storyboard 你好";

    const created = await runCli(running, "projects", "create", name);
    expect(created.name).toBe(name);
    await expect(page.getByRole("region", { name: "Infinite canvas" })).toBeVisible();
    expect((await runCli(running, "projects", "list"))[0]?.name).toBe(name);

    const imagePath = join(temporaryRoot, "storyboard-reference.png");
    await writeFile(imagePath, Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ));
    const imported = await runCli(running, "assets", "import", imagePath);
    expect(imported.projectId).toBe(created.projectId);
    expect(imported.elementsAdded).toBe(1);
    expect(imported.importedAssets).toEqual([
      expect.objectContaining({
        originalFilename: "storyboard-reference.png",
        mimeType: "image/png",
      }),
    ]);
    expect(imported.importedElements).toEqual([
      expect.objectContaining({
        type: "image",
        assetId: imported.importedAssets[0].id,
        fileId: imported.importedAssets[0].id,
      }),
    ]);

    const importedAgain = await runCli(running, "assets", "import", imagePath);
    expect(importedAgain.elementsAdded).toBe(1);
    expect(importedAgain.importedAssets).toEqual([
      expect.objectContaining({ id: imported.importedAssets[0].id }),
    ]);
    expect(importedAgain.importedElements).toEqual([
      expect.objectContaining({
        type: "image",
        assetId: imported.importedAssets[0].id,
      }),
    ]);

    await expect.poll(async () => (await readOnlyProjectSnapshot(running!)).elements.length).toBe(2);
    expect(Object.values((await readOnlyProjectSnapshot(running)).assets)).toEqual([
      expect.objectContaining({ originalFilename: "storyboard-reference.png" }),
    ]);
    expect(rendererErrors).toEqual([]);
  });

  test("requires text proposals to be reviewed at 100% zoom", async () => {
    running = await launchIsolatedApp(1440, 900);
    const { page, rendererErrors, temporaryRoot } = running;
    await createProject(page, "Text review gate");

    await page.getByRole("button", { name: "Zoom out" }).click();
    await page.getByRole("button", { name: "Zoom out" }).click();
    const context = await runCli(running, "context", "--scope", "full-canvas");
    const text = "Explain the benchmark result.\nShow why the smaller context wins.";
    const proposalPath = join(temporaryRoot, "text-proposal.json");
    await writeFile(proposalPath, JSON.stringify({
      summary: "Add a safely wrapped explanation",
      operations: [{
        schemaVersion: 1,
        kind: "element.create",
        element: {
          id: "cli-reviewed-text",
          type: "text",
          x: context.viewport.x + 100,
          y: context.viewport.y + 100,
          width: 390,
          height: 58,
          angle: 0,
          strokeColor: "#20242a",
          backgroundColor: "transparent",
          fillStyle: "solid",
          strokeWidth: 1,
          strokeStyle: "solid",
          roughness: 0,
          opacity: 100,
          groupIds: [],
          frameId: null,
          text,
          originalText: text,
          fontSize: 20,
          fontFamily: 5,
          textAlign: "left",
          verticalAlign: "top",
          lineHeight: 1.25,
          baseline: 20,
          containerId: null,
          autoResize: false,
          seed: 8675309,
          version: 1,
          versionNonce: 24680,
          index: "a0",
          isDeleted: false,
          boundElements: null,
          updated: 0,
          link: null,
          locked: false,
        },
      }],
    }), "utf8");

    await runCli(
      running,
      "proposal", "stage",
      "--scope", "full-canvas",
      "--base-version", context.project.versionId,
      "--file", proposalPath,
    );
    await expect(page.getByText("Inspect every line at 100%")).toBeVisible();
    const accept = page.getByRole("button", { name: "Accept all" });
    await expect(accept).toBeDisabled();
    await page.getByRole("button", { name: "Set 100%" }).click();
    await expect(accept).toBeEnabled();
    await page.getByRole("button", { name: "Reject" }).click();
    await expect(page.getByRole("complementary", { name: "Staged agent changes" })).toHaveCount(0);
    expect((await readOnlyProjectSnapshot(running)).elements).toHaveLength(0);
    expect(rendererErrors).toEqual([]);
  });
});

test.describe("studio sidebar", () => {
  let running: RunningApp | undefined;

  test.afterEach(async () => {
    await closeIsolatedApp(running);
    running = undefined;
  });

  test("opens without a renderer failure", async () => {
    running = await launchIsolatedApp(1440, 900);
    const { page, rendererErrors } = running;
    await createProject(page, "Studio smoke");

    await page.getByTitle("Open Image Studio").click();
    await page.waitForTimeout(250);

    expect(rendererErrors).toEqual([]);
    await expect(page.getByText("IMAGE STUDIO")).toBeVisible();
    await expect(page.getByRole("button", { name: "Web", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Web", exact: true }).click();
    await expect(page.getByPlaceholder("Search Google Images")).toBeVisible();
    await expect(page.getByText("Web images may be copyrighted. Verify usage rights before publishing.")).toBeVisible();
    await page.getByRole("button", { name: /Provider settings/ }).click();
    await expect(page.getByLabel("Bright Data API key")).toBeVisible();

    const studioLayout = await page.locator(".studio-sidebar").evaluate((sidebar) => {
      const tabs = Array.from(sidebar.querySelectorAll<HTMLElement>("[role='tab']"));
      const sources = Array.from(sidebar.querySelectorAll<HTMLElement>(".source-toggle button"));
      const tabBounds = tabs.map((tab) => tab.getBoundingClientRect());
      const sourceBounds = sources.map((source) => source.getBoundingClientRect());
      const tabList = sidebar.querySelector<HTMLElement>("[role='tablist']");
      const tabListStyle = tabList ? getComputedStyle(tabList) : null;
      return {
        width: sidebar.getBoundingClientRect().width,
        configuredWidth: getComputedStyle(sidebar).getPropertyValue("--right-sidebar-width").trim(),
        tabListWidth: tabList?.getBoundingClientRect().width ?? 0,
        tabListStyle: tabListStyle ? {
          width: tabListStyle.width,
          flex: tabListStyle.flex,
          display: tabListStyle.display,
          gridTemplateColumns: tabListStyle.gridTemplateColumns,
        } : null,
        tabBounds: tabBounds.map(({ left, right, width }) => ({ left, right, width })),
        tabsDoNotOverlap: tabBounds.every((bounds, index) => (
          index === 0 || bounds.left >= tabBounds[index - 1]!.right
        )),
        sourcesDoNotOverlap: sourceBounds.every((bounds, index) => (
          index === 0 || bounds.left >= sourceBounds[index - 1]!.right
        )),
      };
    });

    expect(studioLayout).toMatchObject({
      configuredWidth: "360px",
    });
    expect(studioLayout.tabsDoNotOverlap, JSON.stringify(studioLayout)).toBe(true);
    expect(studioLayout.sourcesDoNotOverlap, JSON.stringify(studioLayout)).toBe(true);
    expect(studioLayout.width).toBeGreaterThanOrEqual(340);
  });
});
