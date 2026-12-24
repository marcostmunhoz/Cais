/**
 * How sql_mode is read and written back. MySQL 5.7 has combination modes that 8.0 refuses, and the suite has no 5.7
 * server, so the session is exercised against a connection that only records what it is sent.
 */
import type mysql from 'mysql2';
import { describe, expect, it } from 'vitest';
import { MysqlSession } from '@main/drivers/mysql/session';
import { parseSqlMode, withoutLexingModes } from '@main/drivers/mysql/sql-mode';

/** A connection whose server has `sqlMode`; `sent` is every statement it received. */
function server(sqlMode: string) {
  const sent: string[] = [];
  const conn = {
    config: { charsetNumber: 45 },
    on: () => undefined,
    query: (options: { sql: string }, done: (error: null, rows: unknown[], fields: unknown[]) => void) => {
      sent.push(options.sql);
      done(null, options.sql === 'SELECT @@SESSION.sql_mode' ? [[sqlMode]] : [], []);
    },
  };
  const session = new MysqlSession(
    conn as unknown as mysql.Connection,
    { engine: 'mysql', host: 'h', port: 1, user: 'u', tls: { mode: 'verify', checkName: true } },
    '5.7.44',
    1,
    sqlMode,
  );
  return { session, sent };
}

describe('parseSqlMode', () => {
  it('keeps names with digits, upper case, and drops anything that is not a name', () => {
    expect(parseSqlMode(" db2, MYSQL40 ,,x'y,STRICT_ALL_TABLES")).toEqual(['DB2', 'MYSQL40', 'STRICT_ALL_TABLES']);
    expect(parseSqlMode('')).toEqual([]);
  });
});

describe('the pinned sql_mode', () => {
  it.each(['ANSI', 'ORACLE', 'MSSQL', 'POSTGRESQL', 'MAXDB', 'DB2'])('drops the %s combination, which would turn ANSI_QUOTES on again', (name) => {
    expect(withoutLexingModes(`PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,${name},MYSQL40`)).toBe('PIPES_AS_CONCAT,IGNORE_SPACE,MYSQL40');
  });
});

describe('leaving Read-only on a 5.7 server with a combination mode', () => {
  it('pins without it and gives the person mode back, names with digits included', async () => {
    const { session, sent } = server('REAL_AS_FLOAT,PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,DB2,MYSQL40');
    await session.applyMode('read-only');
    expect(sent.at(-1)).toContain("SESSION sql_mode = 'REAL_AS_FLOAT,PIPES_AS_CONCAT,IGNORE_SPACE,MYSQL40'");
    await session.applyMode('autocommit');
    expect(sent.at(-1)).toContain("SESSION sql_mode = 'REAL_AS_FLOAT,PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,DB2,MYSQL40'");
  });
});
