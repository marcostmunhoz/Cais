/** Far above a MySQL error (512 bytes): only a server that is not behaving like one gets cut. */
export const MAX_SERVER_TEXT = 4096;

/**
 * Text a server (or whoever answers for it) sent, bounded before any pattern or interface sees it. The cut is at a
 * blank, so a host, e-mail, project or instance name is never split into a half that redaction would not recognise.
 */
export function capServerText(text: string): string {
  if (text.length <= MAX_SERVER_TEXT) return text;
  const head = text.slice(0, MAX_SERVER_TEXT);
  let end = head.length - 1;
  while (end > 0 && !/\s/.test(head[end]!)) end--;
  // a quoted login name may hold blanks: what is left of one (a quote that opens and never closes) goes too
  return `${head.slice(0, end).replace(/(?<![^\s(])'[^']{0,300}$/, '').trimEnd()}…`;
}
