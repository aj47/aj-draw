# Prompt the canvas agent

Use this route for creative or multi-step work, image search/generation, broad restyling, and animation authoring. It reuses AJ Draw's existing agent, tools, scope enforcement, and amber proposal review.

## Commands

```bash
aj-draw prompt "Turn the selected boxes into a clear three-step flow"
aj-draw prompt --scope full-canvas "Restyle this into a concise launch explainer and animate it"
aj-draw prompt --no-wait "Create the requested visual"
```

## Workflow

1. Confirm the intended scope.
2. Send one self-contained instruction.
3. Wait by default; the result includes the turn and staged proposal.
4. Leave the proposal for user review unless the user explicitly authorized acceptance.

Use `--no-wait` only when asynchronous execution is intentional. Then check `aj-draw status` or `aj-draw proposal show`. Use `aj-draw agent cancel` to stop a running turn.
