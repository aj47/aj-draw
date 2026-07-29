import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ["@eac/model", "@eac/runtime"] })],
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/main/index.ts"),
          "render-utility": resolve("src/main/render/render-utility.ts")
        }
      }
    },
    resolve: {
      alias: {
        "@eac/model": resolve("packages/model/src/index.ts"),
        "@eac/runtime": resolve("packages/runtime/src/index.ts")
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs"
        }
      }
    },
    resolve: {
      alias: {
        "@eac/model": resolve("packages/model/src/index.ts")
      }
    }
  },
  renderer: {
    publicDir: resolve("node_modules/@excalidraw/excalidraw/dist/prod"),
    resolve: {
      alias: {
        "@": resolve("src/renderer/src"),
        "@eac/model": resolve("packages/model/src/index.ts"),
        "@eac/runtime": resolve("packages/runtime/src/index.ts")
      }
    },
    plugins: [react()]
  }
});
