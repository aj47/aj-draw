import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";

const workspaceRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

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
    await rm(temporaryRoot, { recursive: true, force: true });
    throw error;
  }
}

async function closeIsolatedApp(running: RunningApp | undefined): Promise<void> {
  if (!running) return;
  await running.app.close().catch(() => undefined);
  await rm(running.temporaryRoot, { recursive: true, force: true });
}

async function createProject(page: Page, name: string): Promise<void> {
  await expect(page.getByRole("heading", { name: "Agent Canvas" })).toBeVisible();
  await expect(page.getByText("Your projects will appear here after the first save.")).toBeVisible();
  await page.getByLabel("Project name").fill(name);
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("region", { name: "Infinite canvas" })).toBeVisible();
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
      const [previewBounds, viewport] = await Promise.all([
        cleanPreview.boundingBox(),
        page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })),
      ]);
      expect(previewBounds).not.toBeNull();
      expect(previewBounds!.x).toBeCloseTo(0, 0);
      expect(previewBounds!.y).toBeCloseTo(0, 0);
      expect(previewBounds!.width).toBeCloseTo(viewport.width, 0);
      expect(previewBounds!.height).toBeCloseTo(viewport.height, 0);

      await page.keyboard.press("Escape");
      await expect(page.locator(".preview-stage.is-clean")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Clean preview", exact: true })).toBeVisible();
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
