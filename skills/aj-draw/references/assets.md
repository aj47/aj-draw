# Local asset imports

Use this guide to add local images, video, or audio to an AJ Draw project as managed assets and canvas elements.

## Command

```bash
aj-draw assets import <path> [<path> ...]
aj-draw assets import --project <project-id> <path> [<path> ...]
```

Relative paths are resolved from the CLI's current working directory. Quote paths containing spaces. The command accepts PNG, JPEG, WebP, GIF, MP4, MOV, WebM, MP3, WAV, M4A, and AAC files up to 100 MB each.

The result includes:

- `importedAssets`: managed asset IDs and metadata, including reused content-addressed assets.
- `importedElements`: IDs, placement, and asset references for every canvas element added by the import.
- `elementsAdded`: the number of added elements.
- `versionId`: the committed project version.

The import is a direct project edit, not a staged proposal. If the project already has a staged proposal, ask the user to accept or reject it before importing.

Use only returned asset and element IDs for follow-up operations. Do not inspect or edit the project's managed asset files directly.
