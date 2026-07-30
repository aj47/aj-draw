# Review and agent lifecycle

Use this guide to inspect or resolve existing work, not to author operations.

```bash
aj-draw status
aj-draw proposal show
aj-draw proposal accept
aj-draw proposal reject
aj-draw agent cancel
```

- `proposal show` returns the one staged proposal for the active project.
- Acceptance creates one persisted project version and one app undo step.
- Rejection restores the unchanged saved scene and discards staged assets.
- Cancellation stops a running turn; it does not accept partial work.

Never accept merely to finish a task. Accept only when the user explicitly asks to apply or accept the staged change.
