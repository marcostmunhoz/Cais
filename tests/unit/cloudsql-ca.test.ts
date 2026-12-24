/** The automatic certificate: the Admin API (a local fake), the signed cache, and what a MySQL server receives. */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CloudSqlCaProvider, needsNameCheck, type CloudSqlCaDeps } from '@main/auth/cloudsql-ca';
import { connectParamsFor } from '@main/auth/credentials';
import { closeQuietly, connect } from '@main/drivers/mysql/connection';
import { errorContext, mapMysqlError } from '@main/drivers/mysql/errors';
import type { MysqlConnectParams } from '@main/drivers/types';
import type { LogEvent } from '@main/log';
import type { Credential } from '@shared/model';
import { hostileMysql, testPem, type HostileOptions, type HostileServer } from '../support/hostile-mysql';
import { connectSettings, FakeSqlAdmin } from '../support/sqladmin-fake';

const TOKEN = 'made-up-iam-token';
const PROJECT = 'a-secret-project';
const INSTANCE = 'main-instance';
const request = { project: PROJECT, instance: INSTANCE, account: 'ana@example.com' };
const ca = testPem('ca.pem').trim();
const otherCa = testPem('other-ca.pem').trim();
const rotatedCa = testPem('rotated-ca.pem').trim();

const fake = new FakeSqlAdmin();
let dir: string;
let logged: LogEvent[];
let tokens: boolean[];
let server: HostileServer | undefined;

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cais-ca-'));
  logged = [];
  tokens = [];
  fake.requests = [];
  fake.answer = () => connectSettings(ca);
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

// a stand-in for the seal's HMAC, with the same shape
const sealed = { mac: (text: string) => Buffer.from(text).toString('base64') };
const provider = (overrides: Partial<CloudSqlCaDeps> = {}) =>
  new CloudSqlCaProvider({
    dir,
    seal: sealed,
    baseUrl: fake.url,
    fetch: (url, init) => fetch(url, init),
    getAccessToken: async (_account, _sa, opts) => {
      tokens.push(!!opts?.force);
      return opts?.force ? 'fresh-token' : 'access-token';
    },
    log: (event) => logged.push(event),
    ...overrides,
  });
const cacheFile = () => join(dir, 'cloudsql-ca.json');
const refusal = async (promise: Promise<unknown>): Promise<string> => {
  const error = (await promise.then(
    () => undefined,
    (e) => e,
  )) as Error & { code?: string };
  expect(error.code).toBe('cloudsql-ca');
  for (const secret of [PROJECT, INSTANCE, 'access-token', 'ana@']) expect(error.message).not.toContain(secret);
  return error.message;
};

describe('the Admin API call', () => {
  it('asks connectSettings for the instance with the account token, and keeps the answer signed', async () => {
    fake.answer = () =>
      connectSettings(ca, { serverCaMode: 'GOOGLE_MANAGED_CAS_CA', dnsName: 'legacy.example.sql.goog.', dnsNames: [{ name: 'one.example.sql.goog.' }, { name: '10.0.0.1' }, {}] });
    const found = await provider().get(request);
    expect(found).toEqual({ ca, mode: 'GOOGLE_MANAGED_CAS_CA', names: ['one.example.sql.goog', 'legacy.example.sql.goog'] });
    expect(fake.requests).toEqual([{ path: `/v1/projects/${PROJECT}/instances/${INSTANCE}/connectSettings`, authorization: 'Bearer access-token' }]);
    expect(statSync(cacheFile()).mode & 0o777).toBe(0o600);
    // another run of the app reads it back without asking
    expect(await provider().get(request)).toEqual(found);
    expect(fake.requests).toHaveLength(1);
  });

  it('encodes a domain-scoped project', async () => {
    await provider().get({ ...request, project: 'example.com:my-project' });
    expect(fake.requests[0]!.path).toContain('/projects/example.com%3Amy-project/');
  });

  it('asks once for concurrent connections', async () => {
    const p = provider();
    await Promise.all([p.get(request), p.get(request), p.refetch(request)]);
    expect(fake.requests).toHaveLength(1);
  });

  it('a 401 asks for a new token once', async () => {
    fake.answer = (r) => (r.authorization === 'Bearer fresh-token' ? connectSettings(ca) : { status: 401 });
    expect((await provider().get(request)).ca).toBe(ca);
    expect(tokens).toEqual([false, true]);
  });

  it.each([
    [401, 'unauthenticated', 'não aceitou o token'],
    [403, 'forbidden', 'se recusou'],
    [404, 'not-found', 'não encontrou esse projeto ou instância'],
    [500, 'http', 'certificado de servidor utilizável'],
  ])('HTTP %i has its own message, offers pasting the CA and logs only a reason', async (status, reason, text) => {
    fake.answer = () => ({ status });
    const message = await refusal(provider().get(request));
    expect(message).toContain(text);
    expect(message).toContain('CA do servidor');
    expect(logged).toEqual([{ kind: 'cloudsql-ca-failed', reason, ms: expect.any(Number) }]);
    expect(existsSync(cacheFile())).toBe(false);
  });

  it.each([
    ['not JSON', { raw: 'oops' }, 'invalid-response'],
    ['no certificate', { body: { kind: 'sql#connectSettings' } }, 'invalid-response'],
    ['a certificate that does not parse', connectSettings('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'), 'invalid-response'],
    ['a private key beside the certificate', connectSettings(`${ca}\n${testPem('ip-127.key')}`), 'invalid-response'],
    ['a strange mode', connectSettings(ca, { serverCaMode: 'x y' }), 'invalid-response'],
    ['a shared CA without names', connectSettings(ca, { serverCaMode: 'CUSTOMER_MANAGED_CAS_CA' }), 'no-names'],
    ['an unknown mode without names', connectSettings(ca, { serverCaMode: 'SOMETHING_NEW' }), 'no-names'],
    ['an oversized answer', { raw: JSON.stringify({ serverCaCert: { cert: ca }, padding: 'x'.repeat(300_000) }) }, 'body-too-large'],
    ['a redirect', { status: 302, headers: { Location: 'http://127.0.0.1:1/elsewhere' } }, 'network'],
  ] as const)('refuses %s', async (_name, answer, reason) => {
    fake.answer = () => answer;
    await refusal(provider().get(request));
    expect(logged).toEqual([{ kind: 'cloudsql-ca-failed', reason, ms: expect.any(Number) }]);
  });

  it('gives up after its time limit, and when nothing answers', async () => {
    fake.answer = () => 'hang';
    expect(await refusal(provider({ timeoutMs: 100 }).get(request))).toContain('Sem resposta');
    expect(await refusal(provider({ baseUrl: 'http://127.0.0.1:1' }).get(request))).toContain('Sem resposta');
    expect(logged.map((e) => (e as { reason: string }).reason)).toEqual(['timeout', 'network']);
  });

  it('names no certificate check for the one-CA-per-instance modes only', () => {
    expect(['', 'CA_MODE_UNSPECIFIED', 'GOOGLE_MANAGED_INTERNAL_CA'].map(needsNameCheck)).toEqual([false, false, false]);
    expect(['GOOGLE_MANAGED_CAS_CA', 'CUSTOMER_MANAGED_CAS_CA', 'SOMETHING_NEW'].map(needsNameCheck)).toEqual([true, true, true]);
  });
});

describe('the cache file', () => {
  const rewrite = (change: (entry: Record<string, unknown>) => void) => {
    const file = JSON.parse(readFileSync(cacheFile(), 'utf8'));
    change(file.entries[0]);
    writeFileSync(cacheFile(), JSON.stringify(file));
  };

  it.each([
    ['another CA', (e: Record<string, unknown>) => (e.ca = otherCa)],
    ['another mode', (e: Record<string, unknown>) => (e.mode = 'CA_MODE_UNSPECIFIED')],
    ['added names', (e: Record<string, unknown>) => (e.names = ['evil.example'])],
    ['moved to another instance', (e: Record<string, unknown>) => (e.instance = 'other-instance')],
    ['no signature', (e: Record<string, unknown>) => delete e.mac],
  ])('an entry with %s is fetched again, never trusted', async (_name, change) => {
    await provider().get(request);
    rewrite(change);
    const asked = _name === 'moved to another instance' ? { ...request, instance: 'other-instance' } : request;
    expect((await provider().get(asked)).ca).toBe(ca);
    expect(fake.requests).toHaveLength(2);
  });

  it('a corrupt file is not a startup error', async () => {
    writeFileSync(cacheFile(), '{');
    expect((await provider().get(request)).ca).toBe(ca);
    expect(JSON.parse(readFileSync(cacheFile(), 'utf8')).entries).toHaveLength(1);
  });

  it('without a vault nothing is written: the answer is only kept in memory', async () => {
    const p = provider({ seal: { mac: () => undefined } });
    await p.get(request);
    await p.get(request);
    expect(existsSync(cacheFile())).toBe(false);
    expect(fake.requests).toHaveLength(1);
  });
});

const iam: Credential = { id: 'c', name: 'iam', kind: 'gcloud-iam', account: 'ana@example.com', dbUsername: 'ana' };

async function params(cas: CloudSqlCaProvider, port: number, asked: string[] = []): Promise<MysqlConnectParams> {
  return (await connectParamsFor(
    { engine: 'mysql', host: '127.0.0.1', port, credentialId: 'c', tls: { mode: 'cloudsql', project: PROJECT, instance: INSTANCE } },
    undefined,
    {
      getCredential: () => iam,
      sources: {
        cloudSqlCas: cas,
        getPassword: () => undefined,
        getToken: async () => {
          asked.push('login');
          return TOKEN;
        },
      },
      origin: 'person',
    },
  )) as MysqlConnectParams;
}

/** One login against a hostile server: what it got and what the person reads. */
async function login(connection: MysqlConnectParams): Promise<string | undefined> {
  try {
    const conn = await connect(connection);
    void closeQuietly(conn);
    conn.destroy();
    return undefined;
  } catch (error) {
    return mapMysqlError(error, errorContext(connection)).message;
  } finally {
    await server!.settled();
  }
}

// the server reads `options` on every connection, so a test can change the certificate in between
const listen = async (options: HostileOptions) =>
  (server = await hostileMysql(Object.assign(options, { steps: options.steps ?? [{ switchTo: 'mysql_clear_password' }, { ok: true }] })));
/** Connection attempts that reached the TLS request. */
const attempts = () => server!.packets.filter((p) => !p.secure && p.data.length === 32).length;
const tokenSent = () => server!.packets.some((p) => p.data.includes(TOKEN));

describe('connecting with the fetched CA', () => {
  it('no login token is asked for when the CA cannot be fetched', async () => {
    fake.answer = () => ({ status: 403 });
    const asked: string[] = [];
    await refusal(params(provider(), 1, asked));
    expect(asked).toEqual([]);
  });

  it.each(['GOOGLE_MANAGED_INTERNAL_CA', 'CA_MODE_UNSPECIFIED', undefined])('mode %s: the CA alone, whatever names the certificate has', async (mode) => {
    fake.answer = () => connectSettings(ca, { serverCaMode: mode, dnsName: 'one.invalid.' });
    await listen({ cert: 'ip-other' });
    expect(await login(await params(provider(), server!.port))).toBeUndefined();
    expect(tokenSent()).toBe(true);
    expect(server!.packets.filter((p) => !p.secure).map((p) => p.data.length)).toEqual([32]);
  });

  it.each(['GOOGLE_MANAGED_CAS_CA', 'CUSTOMER_MANAGED_CAS_CA', 'SOMETHING_NEW'])('mode %s: tries the names until the certificate is for one, sending nothing before', async (mode) => {
    fake.answer = () => connectSettings(ca, { serverCaMode: mode, dnsNames: [{ name: 'first.invalid.' }, { name: 'localhost' }] });
    await listen({ cert: 'dns-localhost' });
    expect(await login(await params(provider(), server!.port))).toBeUndefined();
    expect(attempts()).toBe(2);
    expect(server!.packets.filter((p) => p.data.includes(TOKEN))).toHaveLength(1);
  });

  it('gives up after four names, asks again once and does not retry an unchanged answer', async () => {
    fake.answer = () => connectSettings(ca, { serverCaMode: 'GOOGLE_MANAGED_CAS_CA', dnsNames: ['a', 'b', 'c', 'd', 'localhost'].map((n) => ({ name: n === 'localhost' ? n : `${n}.invalid` })) });
    await listen({ cert: 'dns-localhost' });
    expect(await login(await params(provider(), server!.port))).toContain('não é desta instância');
    expect(attempts()).toBe(4);
    expect(fake.requests).toHaveLength(2);
    expect(tokenSent()).toBe(false);
  });

  it('an impostor certificate is refused after one refetch, with no retry and no token', async () => {
    await listen({ cert: 'rotated' });
    const message = await login(await params(provider(), server!.port));
    expect(message).toContain('interceptando');
    expect(fake.requests).toHaveLength(2);
    expect(attempts()).toBe(1);
    expect(tokenSent()).toBe(false);
  });

  it('a CA rotated between two connections: one refetch, one retry, then success, and the new one is kept', async () => {
    const options: HostileOptions = { cert: 'ip-127' };
    await listen(options);
    const cas = provider();
    expect(await login(await params(cas, server!.port))).toBeUndefined();
    options.cert = 'rotated';
    fake.answer = () => connectSettings(rotatedCa);
    const stale = await params(cas, server!.port);
    expect(await login(stale)).toBeUndefined();
    expect(fake.requests).toHaveLength(2);
    expect(attempts()).toBe(3);
    // parameters taken before the rotation (a KILL from an old session) recover the same way
    expect(await login(stale)).toBeUndefined();
    expect((await provider().get(request)).ca).toBe(rotatedCa);
  });

  it('a changed answer that still does not verify is refused after the one retry', async () => {
    fake.answer = () => connectSettings(fake.requests.length === 1 ? otherCa : ca);
    await listen({ cert: 'rotated' });
    expect(await login(await params(provider(), server!.port))).toContain('não confere');
    expect(fake.requests).toHaveLength(2);
    expect(attempts()).toBe(2);
  });

  it('when asking again fails, the certificate is what gets reported', async () => {
    await listen({ cert: 'rotated' });
    const connection = await params(provider(), server!.port);
    fake.answer = () => ({ status: 403 });
    expect(await login(connection)).toContain('não confere');
    expect(attempts()).toBe(1);
  });

  it('other failures never ask again', async () => {
    const connection = await params(provider(), 1);
    await expect(connect(connection)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    await listen({ cert: 'ip-127', steps: [{ error: 1045, message: 'Access denied' }] });
    expect(await login({ ...connection, port: server!.port })).toContain('Login IAM recusado');
    await server!.close();
    await listen({});
    expect(await login({ ...connection, port: server!.port })).toContain('não oferece TLS');
    expect(fake.requests).toHaveLength(1);
  });
});
