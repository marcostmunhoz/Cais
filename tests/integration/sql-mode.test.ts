/** sql_mode of the app's sessions against a real MySQL 8.4. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { MysqlEnvironment } from '@shared/model';
import { makeRig } from '../support/agent-rig';
import { mysqlDriver } from '@main/drivers/mysql';
import type { DbSession, MysqlConnectParams } from '@main/drivers/types';
import { fixture, params, rootConnection } from '../support/fixture';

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

describe('an environment with ONLY_FULL_GROUP_BY turned off', () => {
  const off = { sqlModeOff: ['ONLY_FULL_GROUP_BY'] as const };
  // `note` is neither grouped nor aggregated: ERR 1055 by default
  const query = 'SELECT g, note, COUNT(*) FROM sqlmode_t GROUP BY g';
  let root: Awaited<ReturnType<typeof rootConnection>>;
  let global: string;

  beforeAll(async () => {
    root = await rootConnection();
    const [rows] = await root.query('SELECT @@GLOBAL.sql_mode AS m');
    global = (rows as { m: string }[])[0]!.m;
    await root.query('CREATE TABLE sqlmode_t (id INT PRIMARY KEY AUTO_INCREMENT, g INT, note VARCHAR(10))');
    await root.query("INSERT INTO sqlmode_t (g, note) VALUES (1, 'a'), (1, 'b')");
  });
  afterAll(async () => {
    await root.query('DROP TABLE IF EXISTS sqlmode_t');
    await root.end();
  });
  afterEach(async () => {
    await root.query('SET GLOBAL sql_mode = ?', [global]);
  });

  const run = async (s: DbSession, sql: string) => s.execute(sql, { maxRows: 10 });
  const mode = async (s: DbSession) => (await value(s, 'SELECT @@SESSION.sql_mode')).split(',');

  it('runs the query in every mode and after switching; without the option the server refuses it', async () => {
    const plain = await session();
    await plain.applyMode('autocommit');
    expect((await run(plain, query)).error?.errno).toBe(1055);
    const s = await session(off);
    for (const next of ['autocommit', 'read-only', 'transaction', 'read-only', 'autocommit'] as const) {
      await s.applyMode(next);
      expect((await run(s, query)).error, next).toBeUndefined();
    }
    // only that flag differs
    expect(await mode(s)).toEqual((await mode(plain)).filter((name) => name !== 'ONLY_FULL_GROUP_BY'));
  });

  it.each(['ANSI', 'TRADITIONAL'])('works with a server default of %s, keeping the rest of it', async (combination) => {
    await root.query(`SET GLOBAL sql_mode = 'ONLY_FULL_GROUP_BY,${combination}'`);
    const plain = await session();
    const s = await session(off);
    expect(await mode(s)).not.toContain('ONLY_FULL_GROUP_BY');
    const kept = (await mode(plain)).filter((name) => name !== 'ONLY_FULL_GROUP_BY' && name !== 'ANSI');
    expect(await mode(s)).toEqual(kept);
    expect((await run(s, query)).error).toBeUndefined();
  });

  it('needs no privilege, and a SET typed by the person holds until the next connection', async () => {
    const s = await session(off); // the test user has no global privilege
    await s.applyMode('autocommit');
    expect((await run(s, "SET SESSION sql_mode = 'ONLY_FULL_GROUP_BY'")).error).toBeUndefined();
    expect((await run(s, query)).error?.errno).toBe(1055);
    const again = await session(off);
    expect((await run(again, query)).error).toBeUndefined();
  });

  it('holds for agent reads on a reused connection and for agent writes', async () => {
    const f = fixture();
    const env: MysqlEnvironment = {
      id: 'e-dev', projectId: 'p-api', name: 'dev', engine: 'mysql', host: f.host, port: f.port, defaultDatabase: f.database,
      credentialId: 'c', production: false, agentLevel: 'free-reads-writes', sqlModeOff: ['ONLY_FULL_GROUP_BY'],
    };
    const rig = makeRig({ envs: [env], sqlModeOff: true });
    try {
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const res: any = await rig.broker.query({ env: 'api/dev', sql: `${query}; SELECT CONNECTION_ID()` } as any);
        expect(res.status).toBe('succeeded');
        ids.push(String(res.results[1].rows[0][0]));
      }
      expect(new Set(ids).size).toBe(1);
      const write: any = await rig.broker.query({
        env: 'api/dev', sql: `INSERT INTO sqlmode_t (g, note) SELECT g + 1, note FROM sqlmode_t WHERE g = 1 GROUP BY g`, write: true, reason: 'test',
      } as any);
      expect(write.status).toBe('committed');
    } finally {
      await rig.broker.shutdown();
      await rig.sessions.closeAll();
    }
  });
});
