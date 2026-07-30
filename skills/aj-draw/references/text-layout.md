# Canvas text layout

Load this guide only when creating, replacing, sizing, aligning, or reviewing text.

## Authoring rules

- Hard-wrap fixed-width text with explicit `\n`; never rely on renderer wrapping.
- Keep paragraph lines around 28–42 characters and never exceed 42.
- Set `text` and `originalText` to the exact same string, including newlines.
- Left-align paragraphs. Center only short one- or two-line labels.
- Set `autoResize: false` for deliberate fixed-width blocks.

Calculate a safe height before staging:

```text
contentHeight = lineCount × fontSize × lineHeight
heightSlack = max(4, fontSize × 0.2)
element.height >= ceil(contentHeight + heightSlack)
```

Allow horizontal slack too. If a line is close to the box width, wrap it earlier or widen the element. When using `text.replace`, add an `element.update` in the same proposal for `width`, `height`, and `textAlign` as needed.

## Review gate

After staging text:

1. Inspect the amber preview at 100% canvas zoom using the available app/computer view.
2. Check every line ending, paragraph edge, and text-container boundary.
3. Reject or revise if any glyph is clipped, a line overflows, or the hierarchy becomes unclear.

Do not claim visual verification when no app view is available. Automated validation blocks obvious overflow but does not replace the normal-zoom review.
