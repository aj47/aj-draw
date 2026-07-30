import type { ExcalidrawElement } from "./schemas.js";

export const PARAGRAPH_LINE_MIN_CHARACTERS = 28;
export const PARAGRAPH_LINE_MAX_CHARACTERS = 42;

export type TextLayoutIssueCode =
  | "TEXT_FIELDS_MISMATCH"
  | "TEXT_WRAP_REQUIRED"
  | "TEXT_LINE_TOO_LONG"
  | "TEXT_ALIGNMENT"
  | "TEXT_HEIGHT_OVERFLOW"
  | "TEXT_WIDTH_OVERFLOW"
  | "TEXT_METRICS_MISSING";

export type TextLayoutIssue = {
  code: TextLayoutIssueCode;
  message: string;
};

const characterCount = (value: string): number => [...value].length;

const approximateCharacterWidthEm = (character: string): number => {
  if (/\s/u.test(character)) return 0.33;
  if (/[ilI1|!.,:;'`]/u.test(character)) return 0.3;
  if (/[MW@#%&]/u.test(character)) return 0.9;
  if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(character)) {
    return 1;
  }
  if (/[A-Z0-9]/u.test(character)) return 0.64;
  return 0.56;
};

const approximateLineWidth = (line: string, fontSize: number): number =>
  [...line].reduce((width, character) => width + approximateCharacterWidthEm(character), 0) * fontSize;

/**
 * Conservative, deterministic checks for agent-authored Excalidraw text.
 * These catch obvious clipping before staging; normal-zoom visual review is
 * still required because actual font rendering is renderer-owned.
 */
export function analyzeTextElementLayout(element: ExcalidrawElement): TextLayoutIssue[] {
  if (element.type !== "text" || element.isDeleted) return [];
  const issues: TextLayoutIssue[] = [];
  const text = typeof element.text === "string" ? element.text : null;
  const originalText = typeof element.originalText === "string" ? element.originalText : null;
  if (text === null || originalText === null || text !== originalText) {
    issues.push({
      code: "TEXT_FIELDS_MISMATCH",
      message: "text and originalText must be present and identical",
    });
  }
  if (text === null) return issues;

  const fontSize = typeof element.fontSize === "number" && Number.isFinite(element.fontSize) && element.fontSize > 0
    ? element.fontSize
    : null;
  const lineHeight = typeof element.lineHeight === "number" && Number.isFinite(element.lineHeight) && element.lineHeight > 0
    ? element.lineHeight
    : null;
  if (!fontSize || !lineHeight) {
    issues.push({
      code: "TEXT_METRICS_MISSING",
      message: "text elements must include positive fontSize and lineHeight values",
    });
    return issues;
  }

  if (text.includes("\r")) {
    issues.push({
      code: "TEXT_WRAP_REQUIRED",
      message: "use explicit newline characters (\\n), not carriage returns",
    });
  }
  const lines = text.split("\n");
  const lineLengths = lines.map(characterCount);
  const longestLine = Math.max(0, ...lineLengths);
  const fixedWidth = element.autoResize === false || typeof element.containerId === "string";
  if (fixedWidth && characterCount(text) > PARAGRAPH_LINE_MAX_CHARACTERS && lines.length === 1) {
    issues.push({
      code: "TEXT_WRAP_REQUIRED",
      message: `fixed-width text longer than ${PARAGRAPH_LINE_MAX_CHARACTERS} characters must contain explicit \\n wrapping`,
    });
  }
  if (longestLine > PARAGRAPH_LINE_MAX_CHARACTERS) {
    issues.push({
      code: "TEXT_LINE_TOO_LONG",
      message: `text lines must stay at or below ${PARAGRAPH_LINE_MAX_CHARACTERS} characters (found ${longestLine})`,
    });
  }

  const paragraph = lines.length > 2 || characterCount(text) > PARAGRAPH_LINE_MAX_CHARACTERS;
  const alignment = typeof element.textAlign === "string" ? element.textAlign : "left";
  if (paragraph && alignment !== "left") {
    issues.push({
      code: "TEXT_ALIGNMENT",
      message: "paragraph text must be left-aligned; center alignment is reserved for short one- or two-line labels",
    });
  } else if (alignment === "center" && lines.length > 2) {
    issues.push({
      code: "TEXT_ALIGNMENT",
      message: "center alignment is limited to short one- or two-line labels",
    });
  }

  const heightSlack = Math.max(4, fontSize * 0.2);
  const requiredHeight = lines.length * fontSize * lineHeight + heightSlack;
  if (!Number.isFinite(element.height) || element.height + 0.5 < requiredHeight) {
    issues.push({
      code: "TEXT_HEIGHT_OVERFLOW",
      message: `text height ${element.height} is likely to clip; use at least ${Math.ceil(requiredHeight)} for ${lines.length} line(s)`,
    });
  }

  const widthSlack = Math.max(4, fontSize * 0.3);
  const requiredWidth = Math.max(0, ...lines.map((line) => approximateLineWidth(line, fontSize))) + widthSlack;
  if (!Number.isFinite(element.width) || element.width + 0.5 < requiredWidth) {
    issues.push({
      code: "TEXT_WIDTH_OVERFLOW",
      message: `text width ${element.width} is likely to clip; use at least ${Math.ceil(requiredWidth)} or wrap the line earlier`,
    });
  }

  return issues;
}
