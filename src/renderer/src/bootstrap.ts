declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH: string;
  }
}

// Excalidraw reads this global while its module initializes. Keep it local so
// fonts/locales work offline and the renderer CSP never needs a remote origin.
window.EXCALIDRAW_ASSET_PATH = new URL("./", window.location.href).toString();

void import("./main");

export {};
