// Board and PR text reaches prompts and pane names. Control and invisible
// format characters (zero-width, bidi overrides, the ESC that starts a colour
// code) are dropped: a person reading the item cannot see them, but an agent can.

const HIDDEN = /[\p{Cc}\p{Cf}]/gu;

export function scrub(text: string): string {
  return text.replace(HIDDEN, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
}

/** Scrubbed, with every run of whitespace folded to one space: a title, a pane name. */
export function oneLine(text: string): string {
  return scrub(text).split(/\s+/).filter(Boolean).join(" ");
}
