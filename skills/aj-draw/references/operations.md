# AJ Draw typed operations

Every operation includes `"schemaVersion": 1`. The app validates IDs, project version, captured scope, viewport bounds, composition access, and operation invariants before showing an amber ghost preview.

## Existing elements

```json
{
  "summary": "Align and emphasize the selected label",
  "operations": [
    {
      "schemaVersion": 1,
      "kind": "element.update",
      "elementId": "element-id-from-context",
      "changes": { "x": 240, "y": 180, "opacity": 100, "strokeColor": "#20242a" }
    },
    {
      "schemaVersion": 1,
      "kind": "text.replace",
      "elementId": "text-element-id-from-context",
      "text": "A clearer explanation"
    }
  ]
}
```

Allowed update fields: `x`, `y`, `width`, `height`, `angle`, `opacity`, `strokeColor`, `backgroundColor`, `fillStyle`, `strokeWidth`, `strokeStyle`, `roughness`, `locked`, `link`, `fontSize`, `fontFamily`, `textAlign`, and `verticalAlign`.

Other element operations:

```json
{ "schemaVersion": 1, "kind": "element.delete", "elementId": "id" }
{ "schemaVersion": 1, "kind": "element.group", "elementIds": ["id-1", "id-2"], "groupId": "new-group-id" }
{ "schemaVersion": 1, "kind": "element.reorder", "elementIds": ["image-id"], "placement": "front" }
{ "schemaVersion": 1, "kind": "element.reorder", "elementIds": ["caption-id"], "placement": "after", "referenceElementId": "image-id" }
```

Reorder placement is `front`, `back`, `before`, or `after`. `before` and `after` require a captured `referenceElementId`; `front` and `back` do not accept one. Multi-element moves preserve their existing relative order.

## Create elements

Use unique stable IDs. New elements must lie inside the captured viewport when Selection scope has no selected elements. Include normal Excalidraw defaults so the renderer can edit the result safely.

```json
{
  "schemaVersion": 1,
  "kind": "element.create",
  "element": {
    "id": "cli-rect-1",
    "type": "rectangle",
    "x": 260,
    "y": 180,
    "width": 360,
    "height": 180,
    "angle": 0,
    "strokeColor": "#20242a",
    "backgroundColor": "#fff4d6",
    "fillStyle": "solid",
    "strokeWidth": 2,
    "strokeStyle": "solid",
    "roughness": 1,
    "opacity": 100,
    "groupIds": [],
    "frameId": null,
    "roundness": { "type": 3 },
    "seed": 142857,
    "version": 1,
    "versionNonce": 314159,
    "isDeleted": false,
    "boundElements": null,
    "updated": 0,
    "link": null,
    "locked": false
  }
}
```

Text creation additionally needs `text`, `originalText`, `fontSize`, `fontFamily`, `textAlign`, `verticalAlign`, `lineHeight`, `baseline`, `containerId`, and `autoResize`. Follow the separately routed text-layout guide whenever an operation touches text. Prefer `aj-draw prompt` for complex Excalidraw creation because the in-app agent already knows these conventions.

## Assets

```json
{ "schemaVersion": 1, "kind": "asset.replace", "elementId": "image-element-id", "assetId": "existing-asset-id" }
```

Direct CLI proposals can only reference immutable assets already returned by context. Use `aj-draw prompt` for provider search or image generation so the app can securely stage new asset bytes.

## Compositions

```json
{
  "schemaVersion": 1,
  "kind": "composition.update",
  "compositionId": "captured-composition-id",
  "changes": { "name": "Launch explainer", "durationMs": 8000, "fps": 30 }
}
```

Layer operations are `layer.upsert` with a complete canonical `layer` object and `layer.delete` with `compositionId` plus `layerId`. Copy an existing layer from context before changing it. Use `aj-draw prompt` to create a composition or author animation timing unless every required canonical field is already known.
