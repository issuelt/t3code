const COMMENT_START = "<!--";

/**
 * Whether an answer holds only HTML comments and white space, such as `<!-- quiet -->`, which an
 * agent sends when it has nothing to say because its harness refuses an empty message. Blank text
 * is not one. With `streaming`, a comment still arriving counts from its first character.
 */
export function isSilentAnswer(text: string, streaming = false): boolean {
  let rest = text.trimStart();
  if (rest === "") return false;
  while (rest !== "") {
    if (!rest.startsWith(COMMENT_START)) return streaming && COMMENT_START.startsWith(rest);
    // `<!-->` closes itself, so the closer is searched from just after `<!`.
    const close = /--!?>/.exec(rest.slice(2));
    // Once finished, an unclosed comment may hide words that were meant to show.
    if (close === null) return streaming;
    rest = rest.slice(2 + close.index + close[0].length).trimStart();
  }
  return true;
}
