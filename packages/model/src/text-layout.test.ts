import { describe, expect, it } from "vitest";
import { ExcalidrawElementSchema, type ExcalidrawElement } from "./schemas.js";
import { analyzeTextElementLayout } from "./text-layout.js";

const textElement = (overrides: Partial<ExcalidrawElement> = {}): ExcalidrawElement =>
  ExcalidrawElementSchema.parse({
    id: "text_1",
    type: "text",
    x: 0,
    y: 0,
    width: 420,
    height: 84,
    angle: 0,
    text: "Build the scene around one idea.\nKeep supporting detail concise.\nLeave enough room for the cursor.",
    originalText: "Build the scene around one idea.\nKeep supporting detail concise.\nLeave enough room for the cursor.",
    fontSize: 20,
    lineHeight: 1.25,
    textAlign: "left",
    verticalAlign: "top",
    autoResize: false,
    ...overrides,
  });

describe("agent text layout analysis", () => {
  it("accepts explicitly wrapped, left-aligned paragraph text with sizing slack", () => {
    expect(analyzeTextElementLayout(textElement())).toEqual([]);
  });

  it("requires text and originalText to match", () => {
    expect(analyzeTextElementLayout(textElement({ originalText: "stale" }))).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "TEXT_FIELDS_MISMATCH" })]),
    );
  });

  it("rejects long fixed-width lines without explicit wrapping", () => {
    const text = "This fixed-width sentence deliberately exceeds the safe paragraph line length.";
    const issues = analyzeTextElementLayout(textElement({
      text,
      originalText: text,
      width: 700,
      height: 30,
    }));
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "TEXT_WRAP_REQUIRED" }),
      expect.objectContaining({ code: "TEXT_LINE_TOO_LONG" }),
    ]));
  });

  it("rejects centered paragraphs and insufficient vertical space", () => {
    const issues = analyzeTextElementLayout(textElement({ textAlign: "center", height: 60 }));
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "TEXT_ALIGNMENT" }),
      expect.objectContaining({ code: "TEXT_HEIGHT_OVERFLOW" }),
    ]));
  });

  it("rejects likely horizontal clipping even within the character budget", () => {
    const text = "WWWWWWWWWWWWWWWWWWWWWWWWWWWW";
    expect(analyzeTextElementLayout(textElement({
      text,
      originalText: text,
      width: 220,
      height: 30,
      textAlign: "center",
    }))).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "TEXT_WIDTH_OVERFLOW" }),
    ]));
  });
});
