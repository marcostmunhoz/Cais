// How CodeMirror reads each engine's SQL. Kept apart from the components so a test can use the same specs.
import { MySQL, SQLDialect } from '@codemirror/lang-sql';

/**
 * The highlighter reads 'x\'' with backslash escapes on, the server default; the stock MySQL spec has them off. Only
 * Read-only and agent sessions remove NO_BACKSLASH_ESCAPES, so on a server that defaults to it the colours of an
 * Auto-commit or Transaction tab may disagree with the server.
 */
export const MYSQL_AS_SERVER = SQLDialect.define({ ...MySQL.spec, backslashEscapes: true });
/**
 * GoogleSQL as the highlighter can read it: backslash escapes, `#` and `--` comments (no space needed after the
 * dashes), backtick names, double-quoted strings, `b'…'` as bytes and `@name` / `@@name` / `?` parameters.
 * It does not read triple-quoted strings, nested-comment rules or backslashes inside backticks the way the
 * server does, so `agentCodeProblem` refuses those in agent SQL.
 */
export const GOOGLESQL = SQLDialect.define({
  backslashEscapes: true,
  hashComments: true,
  spaceAfterDashes: false,
  doubleQuotedStrings: true,
  treatBitsAsBytes: true,
  identifierQuotes: '`',
  operatorChars: '*+-%<>!=&|^~/',
  specialVar: '@?',
});
export const CODEMIRROR_DIALECTS = { MySQL: MYSQL_AS_SERVER, GoogleSQL: GOOGLESQL };
