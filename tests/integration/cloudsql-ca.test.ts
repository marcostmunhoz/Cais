/**
 * The automatic certificate against a real server, the Admin API being a local fake: the person's session, KILL QUERY,
 * a rotated CA and the agents' path. The IAM login token is faked by the container's password.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentBroker } from '@main/agents/broker';
import { AgentSessions } from '@main/agents/sessions';
import { CloudSqlCaProvider } from '@main/auth/cloudsql-ca';
import { connectParamsFor } from '@main/auth/credentials';
import { mysqlDriver } from '@main/drivers/mysql';
import { getDialect } from '@shared/dialects/registry';
import type { Credential, MysqlEnvironment } from '@shared/model';
import { FakeClock, projects } from '../support/agent-fakes';
import { fixture } from '../support/fixture';
import { connectSettings, FakeSqlAdmin } from '../support/sqladmin-fake';
import { testPem } from '../support/hostile-mysql';

const fake = new FakeSqlAdmin();
const ACCOUNT = 'secret-person@example.com';
const PROJECT = 'a-secret-project';
const INSTANCE = 'secret-instance';
const credential: Credential = { id: 'secret-credential', name: 'iam', kind: 'gcloud-iam', account: ACCOUNT, dbUsername: 'cais' };
let dir: string;
let cas: CloudSqlCaProvider;
let tokens: string[];

const environment = (): MysqlEnvironment => {
  const f = fixture();
  return {
    id: 'e-sql', projectId: 'p-api', name: 'sql', engine: 'mysql', host: f.host, port: f.port, defaultDatabase: f.database,
    credentialId: credential.id, production: false, tls: { mode: 'cloudsql', project: PROJECT, instance: INSTANCE },
  };
};
const resolve = (env: MysqlEnvironment, origin: 'person' | 'agent' = 'person') =>
  connectParamsFor(env, env.defaultDatabase, {
    getCredential: () => credential,
    sources: {
      cloudSqlCas: cas,
      getPassword: () => undefined,
      getToken: async () => {
        tokens.push(fixture().password);
        return fixture().password;
      },
    },
    origin,
  });

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cais-ca-'));
  tokens = [];
  fake.requests = [];
  fake.answer = () => connectSettings(fixture().ca);
  cas = new CloudSqlCaProvider({
    dir,
    seal: { mac: (text) => Buffer.from(text).toString('base64') },
    baseUrl: fake.url,
    fetch: (url, init) => fetch(url, init),
    getAccessToken: async () => 'secret-access-token',
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('a person', () => {
  it('tests, opens, runs and cancels: KILL QUERY verifies its own connection with the same CA', async () => {
    const env = environment();
    expect((await mysqlDriver.test(await resolve(env))).serverVersion).toMatch(/^8\./);
    const session = await mysqlDriver.open(await resolve(env));
    try {
      const pending = session.execute('SELECT SLEEP(10)', { maxRows: 1 });
      await new Promise((r) => setTimeout(r, 300));
      await session.cancel();
      expect((await pending).error?.code).toBe('CANCELLED');
    } finally {
      await session.close();
    }
    expect(fake.requests).toHaveLength(1);
  });

  it('a kept CA that no longer verifies is fetched again, and the connection goes through', async () => {
    fake.answer = () => connectSettings(testPem('other-ca.pem'));
    await cas.get({ project: PROJECT, instance: INSTANCE, account: ACCOUNT });
    fake.answer = () => connectSettings(fixture().ca);
    await mysqlDriver.test(await resolve(environment()));
    expect(fake.requests).toHaveLength(2);
  });
});

describe('an agent', () => {
  let sessions: AgentSessions;
  let broker: AgentBroker;
  let audit: unknown[];
  let env: MysqlEnvironment;

  beforeEach(() => {
    env = environment();
    audit = [];
    const clock = new FakeClock();
    sessions = new AgentSessions({
      getDriver: () => mysqlDriver,
      resolveConnectParams: (e) => resolve(e as MysqlEnvironment, 'agent'),
      scheduler: clock,
    });
    let seq = 0;
    broker = new AgentBroker({
      now: () => clock.now, scheduler: clock, newId: () => `req_${++seq}`,
      catalog: { projects: () => projects, environments: () => [env] },
      scripts: { list: () => [], get: () => undefined, save: async () => { throw new Error('unused'); } },
      executor: sessions, audit: { append: (e) => void audit.push(e) },
      getDialect, onChange: () => undefined, onNewPending: () => undefined, onScriptsChanged: () => undefined,
    });
    broker.setEnabled(true);
  });
  afterEach(() => sessions.closeAll());

  const secrets = (): string[] => [
    PROJECT, INSTANCE, ACCOUNT, 'secret-access-token', 'secret-credential', fixture().password, `${fixture().host}:${fixture().port}`, 'BEGIN CERTIFICATE',
  ];
  const clean = (answer: unknown): void => {
    const text = JSON.stringify(answer, (_k, v) => (v instanceof Error ? { ...v, message: v.message } : v));
    for (const secret of secrets()) expect(text).not.toContain(secret);
  };
  const failure = (promise: Promise<unknown>): Promise<unknown> => promise.then((value) => value, (error) => error);

  it('reads through the verified channel and sees nothing of the instance', async () => {
    const answer = (await broker.query({ env: 'api/sql', sql: 'SELECT 1 AS n' })) as { status: string };
    expect(JSON.stringify(answer)).toContain('"n"');
    clean([answer, broker.envs(), await broker.schema({ env: 'api/sql' })]);
  });

  it.each([
    ['a refused Admin API call', () => ({ status: 403 }), 'refused to hand over'],
    ['an unknown instance', () => ({ status: 404 }), 'no such project or instance'],
    ['a CA that does not verify the server', () => connectSettings(testPem('other-ca.pem')), 'does not verify'],
  ] as const)('%s: the reason in English, without project, instance, address or tokens', async (_name, answer, text) => {
    fake.answer = answer;
    const result = await failure(broker.query({ env: 'api/sql', sql: 'SELECT 1' }));
    expect(JSON.stringify(result, (_k, v) => (v instanceof Error ? v.message : v))).toContain(text);
    clean([result, audit]);
    if (text !== 'does not verify') expect(tokens).toEqual([]);
  });
});
