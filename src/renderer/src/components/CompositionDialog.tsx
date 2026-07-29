import { Film, X } from "lucide-react";
import { useState } from "react";

export type CompositionSetup = {
  name: string;
  width: number;
  height: number;
  fps: 24 | 30 | 60;
  durationMs: number;
};

export function CompositionDialog({
  open,
  selectionCount,
  onClose,
  onCreate
}: {
  open: boolean;
  selectionCount: number;
  onClose: () => void;
  onCreate: (setup: CompositionSetup) => Promise<void>;
}) {
  const [name, setName] = useState("New composition");
  const [preset, setPreset] = useState("1920x1080");
  const [fps, setFps] = useState<24 | 30 | 60>(30);
  const [duration, setDuration] = useState(5);
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="modal-sheet composition-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="composition-dialog-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <p className="eyebrow">SNAPSHOT {selectionCount} SOURCE LAYER{selectionCount === 1 ? "" : "S"}</p>
            <h2 id="composition-dialog-title">Create a composition</h2>
          </div>
          <button className="icon-button" type="button" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <label>
          Name
          <input value={name} onChange={(event) => setName(event.target.value)} autoFocus />
        </label>
        <div className="form-grid three">
          <label>
            Stage
            <select value={preset} onChange={(event) => setPreset(event.target.value)}>
              <option value="1920x1080">16:9 · 1920 × 1080</option>
              <option value="1080x1920">9:16 · 1080 × 1920</option>
              <option value="1080x1080">1:1 · 1080 × 1080</option>
            </select>
          </label>
          <label>
            Frame rate
            <select value={fps} onChange={(event) => setFps(Number(event.target.value) as 24 | 30 | 60)}>
              <option value={24}>24 fps</option>
              <option value={30}>30 fps</option>
              <option value={60}>60 fps</option>
            </select>
          </label>
          <label>
            Duration
            <div className="input-with-unit">
              <input
                type="number"
                min={0.5}
                max={600}
                step={0.5}
                value={duration}
                onChange={(event) => setDuration(Number(event.target.value))}
              />
              <span>sec</span>
            </div>
          </label>
        </div>
        <p className="dialog-note">
          Source content and geometry are copied now. Later canvas edits update only when you choose
          Refresh from canvas.
        </p>
        <footer>
          <button className="secondary-button" type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary-button"
            type="button"
            disabled={busy || !name.trim() || duration <= 0}
            onClick={async () => {
              const [width, height] = preset.split("x").map(Number) as [number, number];
              setBusy(true);
              try {
                await onCreate({ name: name.trim(), width, height, fps, durationMs: duration * 1000 });
              } finally {
                setBusy(false);
              }
            }}
          >
            <Film size={16} /> {busy ? "Creating…" : "Open timeline"}
          </button>
        </footer>
      </section>
    </div>
  );
}
