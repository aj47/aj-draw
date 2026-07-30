# Excalidraw Agent Canvas

## Product requirements document

## 1. Summary

Create a local-first, single-user visual workspace by forking Excalidraw. The product combines an infinite canvas, AI-assisted image creation and asset discovery, and browser-native animation editing. The goal is to let a user build visual ideas, presentations, thumbnails, and short animations without leaving the canvas.

The experience should feel like one personal creative tool rather than separate drawing, image, and video applications.

## 2. Product goals

- Make visual creation fast through direct manipulation and an AI agent.
- Keep all project state local on the user's Mac in a versioned JSON format.
- Let the user import, search, generate, arrange, and revise visual assets on one canvas.
- Support live animation preview in the browser without requiring a video render during iteration.
- Render MP4 only for completed animation outputs.

## 3. Target user and scope

### Target user

One primary user working locally on a Mac.

### Explicitly out of scope for version one

- Real-time collaboration and multi-user conflict resolution.
- Cloud sync and share links.
- Image export for the entire infinite canvas.
- A fully featured professional motion-graphics editor.

## 4. Core canvas

The application forks Excalidraw and retains its familiar infinite-canvas interaction model. Projects contain ordinary Excalidraw elements plus product-specific metadata for assets, agent operations, animation compositions, and local history.

### Project model

- Multiple projects are supported.
- Each project is stored locally as a JSON configuration plus local asset references.
- Projects autosave after every accepted agent change and after direct user edits.
- A version history lets the user inspect and restore earlier versions.

## 5. Agent interaction

A floating agent control is available inside the canvas.

### Default scope

- The agent operates on the current selection by default.
- The user must explicitly choose to let it use the full canvas.

### Agent capabilities

The agent can:

- Create, remove, move, group, and style canvas elements.
- Generate and rewrite text.
- Generate new images.
- Use selected images as references for image generation.
- Search for logos and stock photos.
- Replace an image while preserving its canvas placement and dimensions.
- Create and modify animation compositions.

### Review flow

- Agent work is staged as a grouped preview.
- The user can accept or reject the proposed changes before they modify the canvas.
- Accepted changes become an autosaved project version.

### Hands-Free Agent

- A toggle beside the agent prompt listens for spoken instructions through the local Transcribe Anything Parakeet runtime.
- A short pause finalizes each utterance; the transcript appears in the existing prompt with a brief edit/cancel grace period before submission.
- Voice and typed prompts use the same captured selection, one-turn full-canvas scope, agent tools, proposal review, undo, and history path.
- Listening pauses while the agent is working or a proposal awaits review, then resumes automatically while the toggle remains enabled.
- Microphone audio is temporary and local. AJ Draw does not record presentations or retain voice audio.

### Codex CLI control

- A local `aj-draw` command lets Codex CLI agents inspect the active selection or explicitly authorized full canvas, send prompts through the existing canvas agent, stage typed operations, resolve proposals, list compositions, and control presentation mode.
- The running app exposes a versioned user-only local socket with a per-run token; CLI agents never receive raw filesystem, Electron IPC, credentials, or direct project-file access.
- CLI-authored changes use the same amber proposal review, scope enforcement, stale-version protection, undo, and immutable history path as in-app prompts.
- A bundled and locally installed `aj-draw` skill teaches Codex agents the commands, operation contracts, and review guardrails.

## 6. Asset system and Image Studio

Image Studio is a canvas-native workflow, not a separate product.

### Asset inputs

- Generate images from text prompts using the user's image-generation capability.
- Generate images from text plus one or more selected image references.
- Search official logos with Brandfetch.
- Search stock photos with Pexels.
- Drag in local images, video, and audio.
- Paste images and screenshots directly from the clipboard.

### Asset behavior

- Imported, generated, pasted, and searched images become ordinary selectable, movable, resizable Excalidraw image elements.
- The user can insert a generated image, create variations, or replace an existing image in place.
- Local video and audio files are available to animation compositions.

## 7. Animation compositions

Animations are compositions made from selected canvas elements and imported media. They are not exports of the whole canvas.

### Composition requirements

- Create an animation from a selected group or an individual asset.
- Let the agent create or revise an animation from a natural-language prompt.
- Support manual edits through a timeline with layers and draggable timing blocks.
- Support basic controls for timing, ordering, position, scale, opacity, and transitions.
- Support basic trim and synchronization for imported video and audio.
- Allow a composition to include generated images, logos, stock photos, canvas text, video, and audio.

### Runtime architecture

Use a shared composition model with runtime adapters:

- HyperFrames is the preferred HTML/CSS/JavaScript runtime.
- Remotion is an optional fallback or richer runtime for React-based compositions.
- The user should not need to understand which runtime is active.

The shared model should capture assets, layout, layers, timing, transforms, animation instructions, and prompt history.

## 8. Preview and export

### Live preview

- Compositions play in a live, browser-native preview while being edited.
- Preview includes play/pause, scrubbing, and timeline editing.
- Iteration must not require an MP4 render.

### Clean preview mode

- Canvas presentation mode hides all Excalidraw and application chrome, makes the canvas read-only, and expands it to the full screen until Escape is pressed.
- A dedicated control hides the canvas editor, agent controls, and timeline.
- Clean preview plays the composition as a presentation or screen-recording surface.
- It should support a sequence of compositions in the future without changing the core model.

### Export

- Render completed animation compositions to MP4.
- The entire infinite canvas is not exported as an image or video in version one.

## 9. Safety, reliability, and performance

- Agent-authored HTML runs in a sandboxed preview with controlled asset access.
- The agent must not receive unrestricted script or network execution inside a composition.
- Image generation and video rendering expose clear job status, cancellation, and failure states.
- Rendering is reserved for export; preview should remain responsive and local.
- Generated and imported asset references must remain stable across project versions.

## 10. Success criteria

A user can:

1. Start or open a local project.
2. Paste or drag assets onto an Excalidraw canvas.
3. Ask the agent to add, generate, replace, and rearrange visual elements.
4. Review and accept a grouped AI change.
5. Select elements, create an animation composition, and refine it with prompts or a timeline.
6. Enter a clean preview for screen recording.
7. Render a finished composition to MP4.
8. Restore an earlier autosaved project version.
9. Ask a Codex CLI agent to inspect and manipulate the running app through the documented local CLI.

## 11. Decisions already made

| Area | Decision |
| --- | --- |
| User model | Single-player |
| Storage | Local-first on Mac |
| Persistence | Versioned JSON projects with autosave |
| Agent scope | Selection by default; full canvas only by explicit choice |
| Agent edits | Grouped preview, then accept or reject |
| Asset search | Brandfetch for logos; Pexels for stock photos |
| Asset inputs | Generate, reference images, drag/drop, and clipboard paste |
| Animation editing | Prompt-driven plus manual timeline controls |
| Preview | Live browser preview; no render required during iteration |
| Export | MP4 for animation compositions only |
| Collaboration | Deferred |
