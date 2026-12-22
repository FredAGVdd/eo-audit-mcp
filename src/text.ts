/**
 * Helpers for untrusted text: whitespace cleanup and the maximum lengths of text in the tool output.
 */

/** Replace each run of whitespace with one space, then trim. */
export function clean(text: string | undefined | null): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

/*
 * The maximum lengths of untrusted text in the tool output.
 */
/** Short text, for example a page title. This is the default for `cap`. */
export const CAP_TEXT = 300;
/** A URL in a message or a fix. */
export const CAP_URL = 300;
/** The text of one heading in the outline. */
export const CAP_HEADING = 200;
/** A value that a message quotes, for example the title in "Title present: …". */
export const CAP_QUOTE = 150;
/** The value of a meta tag, for example a description or an Open Graph value. */
export const CAP_META = 500;
/** A person name, for example the author of an article. */
export const CAP_NAME = 100;

/** Truncate untrusted text before it goes into the tool output. */
export function cap(s: string, max = CAP_TEXT): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Make text safe for one cell of a Markdown table. Escape backslashes first, then pipes, so that a
 * backslash in the text cannot cancel the escape of a pipe. Replace line breaks with a space.
 */
export function mdCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}
