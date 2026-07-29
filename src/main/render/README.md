# Local render subsystem

`RenderService` is intended to be constructed inside Electron's dedicated
utility process. The main process sends it already-authorized project IDs and
resolved output destinations; renderer IPC must never expose the filesystem
callbacks accepted by `StartRenderRequest`.

The default backend uses the public `createRenderJob` / `executeRenderJob` API
from the pinned `@hyperframes/producer@0.7.78`. It renders the immutable
compiler artifact to a same-directory `*.partial-<job-id>.mp4`, propagates an
`AbortSignal` into HyperFrames, validates H.264, yuv420p, optional AAC,
dimensions, duration, non-zero size, and fast-start metadata, and then publishes
with one atomic rename.

HyperFrames reads binary overrides from `HYPERFRAMES_FFMPEG_PATH` and
`HYPERFRAMES_FFPROBE_PATH`; the backend scopes and restores those variables.
Defaults are `/opt/homebrew/bin/ffmpeg` and `/opt/homebrew/bin/ffprobe`, and both
can be configured in `RenderServiceOptions`.

If a future pinned producer removes its JavaScript API, callers may pass an
explicit path to an already-installed `hyperframes` executable through
`HyperframesProducerBackend({ cliPath })`. The fallback never runs `npx`, never
downloads a package, and fails closed when no executable was configured.

Run the real producer smoke test explicitly with:

```sh
EAC_HYPERFRAMES_SMOKE=1 pnpm exec vitest run \
  src/main/render/hyperframes-smoke.integration.test.ts
```
