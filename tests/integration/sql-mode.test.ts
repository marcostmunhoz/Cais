/** sql_mode of the app's sessions against a real MySQL 8.4. */
import { afterEach, describe, expect, it } from 'vitest';
import { mysqlDriver } from '@main/drivers/mysql';
import type { DbSession, MysqlConnectParams } from '@main/drivers/types';
import { params, rootConnection } from '../support/fixture';

const open: DbSession[] = [];
afterEach(async () => {
  for (const session of open.splice(0)) await session.close();
});

async function session(over: Partial<MysqlConnectParams> = {}): Promise<DbSession> {
  const s = await mysqlDriver.open(params(over));
  open.push(s);
  return s;
}

const value = async (s: DbSession, sql: string): Promise<string> => {
  const result = await s.execute(sql, { maxRows: 1 });
  expect(result.error, sql).toBeUndefined();
  return String(result.rows![0]![0]);
};

describe('COM_RESET_CONNECTION, between two requests of an agent', () => {
  it.each(['read-only', 'autocommit'] as const)('keeps the sql_mode of the first request (%s)', async (mode) => {
    const s = await session();
    await s.applyMode(mode, { strict: true });
    const first = await value(s, 'SELECT @@SESSION.sql_mode');
    // the client flag of the handshake, which the server drops on reset
    expect(first.split(',')).toContain('IGNORE_SPACE');
    expect(await value(s, 'SELECT COUNT (*)')).toBe('1');
    await s.reset!();
    expect(await value(s, 'SELECT @@SESSION.sql_mode')).toBe(first);
    expect(await value(s, 'SELECT COUNT (*)')).toBe('1');
  });

  it('keeps what init_connect set', async () => {
    const root = await rootConnection();
    try {
      await root.query(`SET GLOBAL init_connect = "SET SESSION sql_mode = CONCAT(@@sql_mode, ',PAD_CHAR_TO_FULL_LENGTH')"`);
      const s = await session();
      await s.applyMode('autocommit', { strict: true });
      await s.reset!();
      expect((await value(s, 'SELECT @@SESSION.sql_mode')).split(',')).toContain('PAD_CHAR_TO_FULL_LENGTH');
    } finally {
      await root.query("SET GLOBAL init_connect = ''");
      await root.end();
    }
  });
});
