import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import {
  app,
  BrowserWindow,
  ipcMain,
  protocol,
  session,
  shell,
} from "electron";
import { AppController } from "./integration/app-controller.js";
import {
  CloseReadyPayloadSchema,
  PrepareClosePayloadSchema,
} from "./integration/contracts.js";
import { LocalLog } from "./local-log.js";
import { CliServer } from "./cli/index.js";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "eac-app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      bypassCSP: false,
      allowServiceWorkers: false,
      codeCache: true,
    },
  },
  {
    scheme: "eac-asset",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      bypassCSP: false,
      allowServiceWorkers: false,
    },
  },
  {
    scheme: "eac-preview",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: false,
      bypassCSP: false,
      allowServiceWorkers: false,
    },
  },
]);

let mainWindow: BrowserWindow | null = null;
let controller: AppController | null = null;
let protocolHandlersRegistered = false;
let quitRequested = false;
const rendererRoot = resolve(__dirname, "../renderer");
const localLog = new LocalLog(join(app.getPath("userData"), "logs"));
const rendererCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: eac-asset:; font-src 'self' data:; media-src 'self' blob: eac-asset:; frame-src eac-preview:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function isTrustedMicrophoneRequester(webContents: Electron.WebContents | null): boolean {
  return Boolean(webContents && isTrustedRendererUrl(webContents.getURL()));
}

const rendererContentTypes: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

async function rendererResponse(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.protocol !== "eac-app:" || url.hostname !== "app") {
      return new Response("Not found", { status: 404 });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405 });
    }
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.includes("\0")) return new Response("Not found", { status: 404 });
    const filePath = resolve(rendererRoot, `.${pathname}`);
    if (filePath !== rendererRoot && !filePath.startsWith(`${rendererRoot}${sep}`)) {
      return new Response("Not found", { status: 404 });
    }
    const body = request.method === "HEAD" ? null : new Uint8Array(await readFile(filePath));
    return new Response(body, {
      headers: {
        "Cache-Control": pathname === "/index.html" ? "no-store" : "public, max-age=31536000, immutable",
        "Content-Type": rendererContentTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
        ...(pathname === "/index.html" ? { "Content-Security-Policy": rendererCsp } : {}),
      },
    });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}

function isTrustedRendererUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "eac-app:") return url.hostname === "app" && url.pathname === "/index.html";
    const developmentUrl = process.env.ELECTRON_RENDERER_URL;
    return Boolean(developmentUrl && url.origin === new URL(developmentUrl).origin);
  } catch {
    return false;
  }
}

async function createWindow(): Promise<void> {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    title: "Excalidraw Agent Canvas",
    backgroundColor: "#17191d",
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      spellcheck: true,
    },
  });
  mainWindow = window;
  const windowController = new AppController(window, app.getPath("userData"));
  controller = windowController;
  await windowController.initialize();
  const cliServer = new CliServer(app.getPath("userData"), (request) => windowController.handleCliRequest(request));
  await cliServer.start();

  if (!protocolHandlersRegistered) {
    await protocol.handle("eac-app", (request) => rendererResponse(request as unknown as Request));
    await protocol.handle("eac-asset", (request) => {
      const active = controller;
      return active
        ? active.assetResponse(request as unknown as Request)
        : Promise.resolve(new Response("Unavailable", { status: 503 }));
    });
    await protocol.handle("eac-preview", (request) => {
      const active = controller;
      return active
        ? active.previewResponse(request as unknown as Request)
        : new Response("Unavailable", { status: 503 });
    });
    protocolHandlersRegistered = true;
  }
  windowController.registerIpc();

  let rendererReady = false;
  let closeApproved = false;
  let closeRequestId: string | null = null;
  let shutdownPromise: Promise<void> | null = null;
  const closeReadyChannel = "system:close-ready";
  const shutdownController = (): Promise<void> => {
    shutdownPromise ??= cliServer.stop().catch((error) => {
      console.error("Failed to stop the local CLI server cleanly", error);
    }).then(() => windowController.shutdown()).catch((error) => {
      console.error("Failed to shut down application services cleanly", error);
    });
    return shutdownPromise;
  };
  const closeAfterShutdown = async (): Promise<void> => {
    await shutdownController();
    closeApproved = true;
    if (window.isDestroyed()) return;
    setImmediate(() => {
      if (!window.isDestroyed()) window.close();
      if (quitRequested) app.quit();
    });
  };

  ipcMain.removeHandler(closeReadyChannel);
  ipcMain.handle(closeReadyChannel, async (event, payload) => {
    if (
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      !isTrustedRendererUrl(event.senderFrame.url)
    ) throw new Error("Rejected close acknowledgement from an untrusted frame");
    const acknowledgement = CloseReadyPayloadSchema.parse(payload);
    if (!closeRequestId || acknowledgement.requestId !== closeRequestId) {
      throw new Error("Rejected an unexpected close acknowledgement");
    }
    closeRequestId = null;
    if (!acknowledgement.ok) {
      // A failed save aborts app quit as well as this window close. The error
      // remains visible in the renderer and a later close attempt can retry.
      quitRequested = false;
      return { accepted: false };
    }
    await closeAfterShutdown();
    return { accepted: true };
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
        void shell.openExternal(parsed.toString());
      }
    } catch {
      // Malformed and non-HTTPS popup attempts are denied.
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedRendererUrl(url)) event.preventDefault();
  });
  window.webContents.on("will-frame-navigate", (details) => {
    if (details.isMainFrame) {
      if (!isTrustedRendererUrl(details.url)) details.preventDefault();
      return;
    }
    try {
      const url = new URL(details.url);
      if (url.protocol !== "eac-preview:" || url.hostname !== "artifact") details.preventDefault();
    } catch {
      details.preventDefault();
    }
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (!isTrustedRendererUrl(url)) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("did-finish-load", () => {
    rendererReady = true;
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    rendererReady = false;
    console.error("Renderer exited", details.reason, details.exitCode);
    if (closeRequestId) {
      closeRequestId = null;
      void closeAfterShutdown();
    }
  });
  window.on("close", (event) => {
    if (closeApproved) return;
    event.preventDefault();
    if (closeRequestId) return;
    if (!rendererReady || window.webContents.isDestroyed()) {
      void closeAfterShutdown();
      return;
    }
    const request = PrepareClosePayloadSchema.parse({ requestId: randomUUID() });
    closeRequestId = request.requestId;
    window.webContents.send("system:prepare-close", request);
  });
  window.on("closed", () => {
    ipcMain.removeHandler(closeReadyChannel);
    mainWindow = null;
    if (controller === windowController) {
      controller = null;
    }
    void shutdownController();
  });
  window.once("ready-to-show", () => window.show());

  if (process.env.ELECTRON_RENDERER_URL) {
    await window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    await window.loadURL("eac-app://app/index.html");
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

app.on("second-instance", () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

if (hasSingleInstanceLock) app.whenReady().then(async () => {
  await localLog.initialize();
  localLog.installConsoleMirror();
  await localLog.write("info", `Starting ${app.getName()} ${app.getVersion()} on ${process.platform}-${process.arch}`);
  session.defaultSession.setPermissionCheckHandler((webContents, permission, _origin, details) =>
    permission === "media" &&
    details.mediaType === "audio" &&
    isTrustedMicrophoneRequester(webContents));
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
    callback(
      permission === "media" &&
      Boolean(mediaTypes?.includes("audio")) &&
      !mediaTypes?.includes("video") &&
      isTrustedMicrophoneRequester(webContents),
    );
  });
  session.defaultSession.setDevicePermissionHandler(() => false);
  await createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
}).catch((error) => {
  console.error("Failed to start Excalidraw Agent Canvas", error);
  app.quit();
});

app.on("before-quit", () => {
  // Keep project IPC alive until each renderer has acknowledged its final
  // autosave. Service shutdown is sequenced by the window close handshake.
  quitRequested = true;
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
