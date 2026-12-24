// The text of @@sql_mode, pure: how it is read and which flags are taken out of it.

/** The names of a sql_mode list, upper case. Digits count (DB2, MYSQL40). Anything else is dropped. */
export function parseSqlMode(value: string): string[] {
  return value
    .split(',')
    .map((name) => name.trim().toUpperCase())
    .filter((name) => /^[A-Z0-9_]+$/.test(name));
}

/**
 * Flags that change how the server splits strings and quotes, and the combinations that turn ANSI_QUOTES on
 * again when written back (ANSI; on 5.7 also ORACLE, MSSQL, POSTGRESQL, MAXDB and DB2).
 */
const LEXING_MODES = new Set(['NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES', 'ANSI', 'ORACLE', 'MSSQL', 'POSTGRESQL', 'MAXDB', 'DB2']);

/** The mode without the flags the classifier assumes are off. The other members of a combination stay: the server lists them. */
export function withoutLexingModes(current: string): string {
  return parseSqlMode(current)
    .filter((name) => !LEXING_MODES.has(name))
    .join(',');
}
