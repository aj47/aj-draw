---
name: aj-draw
description: Control the running AJ Draw / Excalidraw Agent Canvas desktop app from a Codex CLI agent. Use when asked to inspect, create, arrange, style, animate, present, or otherwise manipulate AJ's open canvas or compositions through the aj-draw CLI.
---

# AJ Draw CLI

Use `aj-draw` to work with the running desktop app. The CLI talks to a user-only local socket and returns JSON. Start AJ Draw before calling it.

## Choose the workflow

- Prefer `aj-draw prompt ...` for creative, multi-step, image-search, image-generation, or animation requests. This reuses AJ Draw's existing agent and stages one amber proposal.
- Use `aj-draw context` plus `aj-draw proposal stage` for precise edits you can express as typed operations.
- Use `aj-draw presentation on` only when the user asks to present or hide the UI.

## Inspect before acting

```bash
aj-draw status
aj-draw projects list
aj-draw context
```

`context` defaults to Selection scope. With no selection it reveals no existing elements; creation is limited to the returned viewport. Use `--scope full-canvas` only when the user authorizes whole-canvas access for that request.

To target another managed project, pass `--project <project-id>`. Use `aj-draw projects open <project-id>` only when the user wants that project shown in the app.

## Send an ordinary agent request

```bash
aj-draw prompt "Turn the selected boxes into a clear three-step flow"
aj-draw prompt --scope full-canvas "Restyle this into a concise launch explainer and animate it"
```

The command waits for the turn by default and returns the staged proposal. Use `--no-wait` only for a deliberately asynchronous task; inspect it later with `aj-draw status` and `aj-draw proposal show`. Cancel a running turn with `aj-draw agent cancel`.

## Stage precise operations

1. Read fresh context and retain `project.versionId`.
2. Create a JSON object with `summary` and `operations`.
3. Stage it against that exact version and the same scope.
4. Leave it staged for AJ to review unless AJ explicitly asks you to accept/apply it.

```bash
aj-draw context --scope full-canvas > /tmp/aj-draw-context.json
aj-draw proposal stage \
  --scope full-canvas \
  --base-version '<version-id-from-context>' \
  --file /tmp/aj-draw-proposal.json
aj-draw proposal show
```

For operation shapes and creation defaults, read [references/operations.md](references/operations.md).

## Resolve and present

```bash
aj-draw proposal accept
aj-draw proposal reject
aj-draw compositions list --scope full-canvas
aj-draw presentation on
aj-draw presentation off
```

Accepting creates one persisted version and one app undo step. Rejection restores the unchanged saved scene. Never accept a staged proposal without explicit user authorization.

## Guardrails

- Never edit project JSON or managed assets directly.
- Never reuse a stale version ID; fetch context again after a conflict.
- Never broaden Selection to Full canvas without the user's authorization.
- Stage at most one proposal. Resolve it before starting another turn.
- Use element IDs and composition IDs exactly as returned by context.
- If the CLI says AJ Draw is unreachable, ask the user to start or restart the app; do not search for credential or project files.
