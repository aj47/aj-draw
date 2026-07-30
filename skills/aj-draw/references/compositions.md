# Animation compositions

Use this guide for composition discovery and prompt-driven animation work.

```bash
aj-draw compositions list
aj-draw compositions list --scope full-canvas
aj-draw prompt "Animate the active composition with a short staggered entrance"
```

Selection scope reveals only an authorized active composition. Use Full canvas only with explicit user authorization.

Prefer `aj-draw prompt` for composition creation, layer authoring, transitions, and timing because the in-app agent knows the complete canonical layer contract. Use typed `composition.update`, `layer.upsert`, or `layer.delete` operations only when the user requests deterministic changes and all required fields are already available from context.

All composition changes remain staged until accepted.
