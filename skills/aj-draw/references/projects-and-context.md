# Projects and canvas context

Use this guide to identify the active project and capture only the canvas scope authorized by the user.

## Commands

```bash
aj-draw status
aj-draw projects list
aj-draw projects create "Storyboard name"
aj-draw projects open <project-id>
aj-draw assets import --project <project-id> /absolute/path/to/image.png /absolute/path/to/video.mp4
aj-draw context
aj-draw context --project <project-id>
aj-draw context --scope full-canvas
```

`context` defaults to Selection scope and returns the project/version, selected elements, visible viewport, in-scope assets, and authorized compositions.

## Workflow

1. Run `aj-draw status` to learn whether a project is active.
2. If needed, list projects and choose by exact ID.
3. Create a project only when the user asked for a new canvas; creation opens it in the app.
4. Use `assets import` for user-authorized local image, video, or audio paths. It copies them into managed project storage and creates normal canvas elements.
5. Open a project only when the user wants it shown in the app.
6. Capture Selection scope unless the user explicitly grants Full canvas for this request.
7. Retain `project.versionId` if a later typed proposal will be staged.

Do not infer hidden canvas contents from project names, composition names, or previous output.
