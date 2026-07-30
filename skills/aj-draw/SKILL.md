---
name: aj-draw
description: Control the running AJ Draw / Excalidraw Agent Canvas app through its local CLI. Use when asked to inspect, create, arrange, style, animate, present, open, or otherwise manipulate AJ's canvas or compositions.
---

# AJ Draw

Use `aj-draw` to control the running desktop app. It returns JSON and stages changes for review.

## Start here

1. Run `aj-draw status`.
2. Choose the single feature guide matching the request.
3. Read only that guide; do not preload every reference.
4. Act through `aj-draw`. Never edit managed project files directly.

| User intent | Read only |
| --- | --- |
| Find, open, or inspect a project, selection, viewport, or full canvas | [references/projects-and-context.md](references/projects-and-context.md) |
| Import local images, video, or audio into a project | [references/assets.md](references/assets.md) |
| Ask the existing canvas agent to create, restyle, search, generate, or animate | [references/prompts.md](references/prompts.md) |
| Make deterministic element edits or stage typed operations | [references/operations.md](references/operations.md) |
| Create, replace, size, align, or verify canvas text | [references/text-layout.md](references/text-layout.md) |
| Inspect, accept, reject, or cancel agent work | [references/review.md](references/review.md); also load text layout when the proposal touches text |
| Inspect or modify animation compositions | [references/compositions.md](references/compositions.md) |
| Hide UI or enter/exit presentation mode | [references/presentation.md](references/presentation.md) |
| Recover from an unavailable app, stale version, busy agent, or failed command | [references/troubleshooting.md](references/troubleshooting.md) |

For a request spanning features, open only the guides required for the next action, then load another guide when the workflow reaches it.

## Universal rules

- Selection scope is the default. Use `--scope full-canvas` only when the user explicitly authorizes whole-canvas access for that request.
- With no selection, do not inspect or alter existing elements; creation is limited to the returned viewport.
- Stage at most one proposal. Do not accept it unless the user explicitly asks to apply or accept it.
- Re-read context after a stale-version conflict.
- Use only IDs returned by the CLI.
- Treat visible text clipping or overflow as a blocking failure; revise or reject the proposal.
- Never inspect AJ Draw credentials, internal storage, or raw project files.

## Availability

If `aj-draw status` says the app is unreachable, read only the troubleshooting guide. Do not search the filesystem for connection tokens.
