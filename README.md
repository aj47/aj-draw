# Excalidraw Agent Canvas

A local-first Apple Silicon Electron studio that combines Excalidraw, scoped Codex editing, managed media, composition timelines, deterministic HyperFrames previews, and MP4 export.

## Requirements

- Apple Silicon Mac
- Node.js 22 or newer and pnpm 9
- `/opt/homebrew/bin/ffmpeg` and `/opt/homebrew/bin/ffprobe`
- A ChatGPT/Codex sign-in for agent features
- AJ's `transcribe-anything` installation with its Parakeet environment prepared for Hands-Free Agent mode
- Optional Brandfetch client ID and Pexels API key for asset search

Override the media-tool locations with `EAC_FFMPEG_PATH` and `EAC_FFPROBE_PATH`. The application checks both paths at startup. Canvas editing, existing project history, and previews remain available when network-backed features are unavailable.

Hands-Free Agent mode resolves `~/.local/bin/transcribe-anything` by default and reuses its local Parakeet environment. Override the launcher with `EAC_TRANSCRIBE_ANYTHING_PATH` or the prepared Parakeet Python interpreter with `EAC_PARAKEET_PYTHON_PATH`.

MP4 export also uses the Chrome headless shell pinned by HyperFrames' Puppeteer dependency. Packaging stages that exact browser revision into the app, so an installed system browser and a populated Puppeteer cache are not required at runtime. `PRODUCER_HEADLESS_SHELL_PATH` is supported as an explicit development or packaging override.

## Run locally

```sh
pnpm install
pnpm dev
```

The dev and preview scripts stage the same pinned headless shell used by packaged builds before starting Electron.

Production verification and an unsigned arm64 app bundle:

```sh
pnpm test
pnpm test:e2e
pnpm package:mac
```

`pnpm package:mac` first runs `pnpm prepare:browser`, then writes `dist/mac-arm64/Excalidraw Agent Canvas.app`. The staged browser lives under the ignored `.runtime/` directory. Use `pnpm run pack` only as a compatibility alias; bare `pnpm pack` is pnpm's unrelated package-tarball command.

To exercise the finished bundle with an isolated home directory, empty Puppeteer cache, a real utility-process render, and ffprobe validation:

```sh
EAC_PACKAGED_SMOKE=1 pnpm exec playwright test tests/e2e/packaged-render.spec.ts --workers=1
```

## Local data and security

Projects are immutable snapshots under:

```text
~/Library/Application Support/Excalidraw Agent Canvas/Projects/<project-id>/
```

The renderer is sandboxed and served from the private `eac-app://` origin. Project assets and composition previews use separate read-only origins. IPC accepts schema-validated messages from the main renderer frame only. Provider credentials are encrypted with Electron `safeStorage`; Codex app-server owns ChatGPT authentication, and no API-key fallback is used.

Bounded, rotated diagnostics are written under the app's local `logs/` directory without serializing request bodies, credentials, canvas prompts, or project snapshots. Reveal them from Studio → Activity.

## Pinned runtime

- Electron `43.2.0`
- React `19.2.8`
- Excalidraw `0.18.1`
- Codex `0.145.0`
- HyperFrames `0.7.78`

The small Excalidraw package patch in `patches/` disables its CDN font fallback whenever a host asset path is configured, keeping the production canvas fully offline.
