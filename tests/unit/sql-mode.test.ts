/**
 * The sql_mode flags of an environment (storage, connection parameters, trail), and how sql_mode is read and written back. MySQL 5.7 has combination modes that 8.0 refuses, and the suite has no 5.7
 * server, so the session is exercised against a connection that only records what it is sent.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type mysql from 'mysql2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentInput, MysqlEnvironment } from '@shared/model';
import { connectParamsFor } from '@main/auth/credentials';
import { MysqlSession } from '@main/drivers/mysql/session';
import { parseSqlMode, withoutFlags, withoutLexingModes } from '@main/drivers/mysql/sql-mode';
import { CatalogStore } from '@main/store/catalog';
import { Seal } from '@main/store/seal';
import { FakeVault } from '@main/store/vault';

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

describe('withoutFlags', () => {
  const off = ['ONLY_FULL_GROUP_BY'] as const;

  it('removes the flag and keeps the others in their order', () => {
    expect(withoutFlags('IGNORE_SPACE,ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,DB2', off)).toBe('IGNORE_SPACE,STRICT_TRANS_TABLES,DB2');
  });

  it('drops ANSI too, which would turn the flag on again', () => {
    expect(withoutFlags('REAL_AS_FLOAT,ANSI_QUOTES,ONLY_FULL_GROUP_BY,ANSI', off)).toBe('REAL_AS_FLOAT,ANSI_QUOTES');
  });

  it('sends nothing when the flag is not on, and may leave an empty mode', () => {
    expect(withoutFlags('STRICT_TRANS_TABLES,ANSI_QUOTES', off)).toBeNull();
    expect(withoutFlags('', off)).toBeNull();
    expect(withoutFlags('ONLY_FULL_GROUP_BY', [])).toBeNull();
    expect(withoutFlags('ONLY_FULL_GROUP_BY', off)).toBe('');
  });
});

describe('the setting of an environment', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'cais-sql-mode-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function open() {
    const vault = new FakeVault();
    const seal = new Seal(dir, vault);
    await seal.load();
    const store = new CatalogStore(dir, vault, seal);
    await store.load();
    return store;
  }

  async function seeded() {
    const store = await open();
    const project = await store.saveProject({ name: 'api' });
    const credential = await store.saveCredential({ name: 'root', kind: 'password', username: 'root' }, 'pw');
    const input = (name: string, over: Partial<EnvironmentInput> = {}) =>
      ({
        projectId: project.id, name, engine: 'mysql', host: 'h', port: 3306, tls: { mode: 'verify', checkName: true },
        credentialId: credential.id, production: false, ...over,
      }) as EnvironmentInput;
    return { store, project, credential, input };
  }

  const off: Partial<EnvironmentInput> = { sqlModeOff: ['ONLY_FULL_GROUP_BY', 'ONLY_FULL_GROUP_BY'] } as Partial<EnvironmentInput>;
  const file = () => join(dir, 'catalog.json');

  it('is stored once per flag, survives a reload and a project copy, and reaches the connection', async () => {
    const { store, project, input } = await seeded();
    await store.saveEnvironment(input('dev', off));
    const next = await open();
    const env = next.environments()[0] as MysqlEnvironment;
    expect(env.sqlModeOff).toEqual(['ONLY_FULL_GROUP_BY']);
    expect((await next.snapshot()).blockedEnvironments).toEqual([]);
    const { copies } = await next.duplicateProject(project.id, 'web');
    expect((copies[0]!.copy as MysqlEnvironment).sqlModeOff).toEqual(['ONLY_FULL_GROUP_BY']);
    const params = await connectParamsFor(env, undefined, {
      getCredential: (id) => next.getCredential(id),
      sources: { getPassword: () => 'pw', getToken: async () => 'T' },
      origin: 'agent',
    });
    expect(params).toMatchObject({ sqlModeOff: ['ONLY_FULL_GROUP_BY'] });
  });

  it('added by hand blocks that environment only', async () => {
    const { store, input } = await seeded();
    await store.saveEnvironment(input('dev'));
    await store.saveEnvironment(input('hml'));
    const data = JSON.parse(readFileSync(file(), 'utf8'));
    data.environments[0].sqlModeOff = ['ONLY_FULL_GROUP_BY'];
    writeFileSync(file(), JSON.stringify(data));
    const next = await open();
    expect((await next.snapshot()).blockedEnvironments).toEqual([data.environments[0].id]);
  });

  it('with a name this version does not know counts as absent, and the catalog is not set aside', async () => {
    const { store, input } = await seeded();
    await store.saveEnvironment(input('dev', off));
    const data = JSON.parse(readFileSync(file(), 'utf8'));
    data.environments[0].sqlModeOff = ['ONLY_FULL_GROUP_BY', 'ANSI_QUOTES'];
    writeFileSync(file(), JSON.stringify(data));
    const next = await open();
    expect((next.environments()[0] as MysqlEnvironment).sqlModeOff).toBeUndefined();
    expect(readdirSync(dir).filter((f) => f.startsWith('catalog'))).toEqual(['catalog.json']);
  });

  it('is not part of a BigQuery environment', async () => {
    const { store, project } = await seeded();
    const iam = await store.saveCredential({ name: 'iam', kind: 'gcloud-iam', account: 'ana@exemplo.com', dbUsername: 'ana' });
    const env = await store.saveEnvironment({
      projectId: project.id, name: 'bq', engine: 'bigquery', gcpProject: 'my-project-1', credentialId: iam.id, production: false, ...off,
    } as EnvironmentInput);
    expect(env).not.toHaveProperty('sqlModeOff');
  });

  it('a change of it is written to the trail and ends what agents had', async () => {
    vi.resetModules();
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<{ ok: boolean }>>();
    vi.doMock('electron', () => ({
      ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<{ ok: boolean }>) => handlers.set(channel, fn) },
    }));
    const { registerIpc } = await import('@main/ipc');
    const { CHANNELS } = await import('@shared/ipc');
    const { store, input } = await seeded();
    const env = await store.saveEnvironment(input('dev'));
    const lines: string[] = [];
    const changed: string[] = [];
    registerIpc({
      store,
      sessions: { environmentChanged: async () => undefined },
      agents: { broker: { environmentChanged: async (id: string) => void changed.push(id) } },
      recordConfig: (detail: string) => lines.push(detail),
      isMainWindow: () => true,
    } as never);
    const save = (over: Partial<EnvironmentInput>) =>
      handlers.get(CHANNELS.catalogSaveEnvironment)!({ sender: {} }, { ...input('dev', over), id: env.id });
    const one = { sqlModeOff: ['ONLY_FULL_GROUP_BY'] } as Partial<EnvironmentInput>;
    expect((await save(one)).ok).toBe(true);
    expect((await save({})).ok).toBe(true);
    expect((await save({ sqlModeOff: ['ANSI_QUOTES'] } as unknown as Partial<EnvironmentInput>)).ok).toBe(false);
    expect(lines).toEqual([
      'Ambiente alterado: desligado no sql_mode: nada → ONLY_FULL_GROUP_BY.',
      'Ambiente alterado: desligado no sql_mode: ONLY_FULL_GROUP_BY → nada.',
    ]);
    expect(changed).toEqual([env.id, env.id]);
  });
});
