/** The TLS setting of an environment: storage, rules with the credential, and what it changes for agents. */
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionTargetKey, sameTarget, type ConnectionTarget } from '@shared/engines';
import type { Credential, Environment, EnvironmentInput, MysqlEnvironment, MysqlTls } from '@shared/model';
import { connectParamsFor, type CredentialSources } from '@main/auth/credentials';
import { CatalogStore, changedForAgents } from '@main/store/catalog';
import { Seal } from '@main/store/seal';
import { FakeVault } from '@main/store/vault';
import { testPem } from '../support/hostile-mysql';

const ca = testPem('ca.pem').trim();
const keys = (bits: number) =>
  generateKeyPairSync('rsa', { modulusLength: bits, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const good = keys(2048);
const publicKey = good.publicKey.trim();

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'cais-tls-'))));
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
  const password = await store.saveCredential({ name: 'root', kind: 'password', username: 'root' }, 'pw');
  const iam = await store.saveCredential({ name: 'iam', kind: 'gcloud-iam', account: 'ana@exemplo.com', dbUsername: 'ana' });
  const input = (credential: Credential, tls?: MysqlTls, name = 'dev'): EnvironmentInput => ({
    projectId: project.id, name, engine: 'mysql', host: 'h', port: 3306, credentialId: credential.id, production: false,
    ...(tls ? { tls } : {}),
  });
  return { store, password, iam, input };
}

const tlsOf = (env: Environment | undefined) => (env as MysqlEnvironment).tls;
const catalogFile = () => join(dir, 'catalog.json');

describe('stored setting', () => {
  it('an environment saved before the setting opens trusted, and one notice lists them all', async () => {
    const { store, password, input } = await seeded();
    await store.saveEnvironment(input(password));
    await store.saveEnvironment(input(password, undefined, 'hml'));
    await store.saveEnvironment(input(password, { mode: 'verify', checkName: true }, 'done'));
    const next = await open();
    const { tlsReview, notices, blockedEnvironments } = await next.snapshot();
    expect(blockedEnvironments).toEqual([]);
    expect(notices).toEqual([]);
    expect(tlsReview).toContain('api · dev, api · hml.');
    expect(tlsReview).not.toContain('done');
  });

  it.each([
    ['an unknown mode', { mode: 'preferred' }],
    ['off without a key', { mode: 'off' }],
    ['no name check without a CA', { mode: 'verify', checkName: false }],
    ['an empty CA', { mode: 'verify', ca: '', checkName: false }],
    ['not an object', 'off'],
    ['a CA that is not a certificate', { mode: 'verify', ca: 'garbage', checkName: true }],
    ['off with a key that is not one', { mode: 'off', serverPublicKey: 'garbage' }],
  ])('%s written by hand counts as absent: nothing set aside, never off', async (_name, value) => {
    const { store, password, input } = await seeded();
    await store.saveEnvironment(input(password, { mode: 'verify', ca, checkName: true }));
    const file = JSON.parse(readFileSync(catalogFile(), 'utf8'));
    file.environments[0].tls = value;
    file.environments[0].sqlModeOff = ['STRICT_ALL_TABLES'];
    writeFileSync(catalogFile(), JSON.stringify(file));
    const next = await open();
    const env = next.environments()[0] as MysqlEnvironment;
    expect(env.tls).toBeUndefined();
    expect(env.sqlModeOff).toBeUndefined();
    expect(readdirSync(dir).filter((f) => f.startsWith('catalog'))).toEqual(['catalog.json']);
    // the edit broke the signature: it waits for the person, like any other
    expect((await next.snapshot()).blockedEnvironments).toEqual([env.id]);
  });
});

describe('validation on save', () => {
  it('stores PEM trimmed with LF, and keeps sqlModeOff only when not empty', async () => {
    const { store, password, input } = await seeded();
    const env = await store.saveEnvironment(input(password, { mode: 'verify', ca: `\r\n${ca.replace(/\n/g, '\r\n')}\r\n\0\r\n`, checkName: false }));
    expect(tlsOf(env)).toEqual({ mode: 'verify', ca, checkName: false });
    const off = await store.saveEnvironment({ ...input(password, { mode: 'off', serverPublicKey: `${publicKey}\n` }, 'off'), sqlModeOff: [] } as EnvironmentInput);
    expect(tlsOf(off)).toEqual({ mode: 'off', serverPublicKey: publicKey });
    expect(off).not.toHaveProperty('sqlModeOff');
  });

  it.each<[string, MysqlTls]>([
    ['a CA that is not PEM', { mode: 'verify', ca: 'nonsense', checkName: true }],
    ['text around the certificate', { mode: 'verify', ca: `subject=x\n${ca}`, checkName: true }],
    ['a broken certificate', { mode: 'verify', ca: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----', checkName: true }],
    ['a private key beside the CA', { mode: 'verify', ca: `${ca}\n${good.privateKey}`, checkName: true }],
    ['a CA over 64 KB', { mode: 'verify', ca: Array(80).fill(ca).join('\n'), checkName: true }],
    ['no name check without a CA', { mode: 'verify', checkName: false }],
    ['a private key as the server key', { mode: 'off', serverPublicKey: good.privateKey }],
    ['a certificate as the server key', { mode: 'off', serverPublicKey: ca }],
    ['a 1024-bit key', { mode: 'off', serverPublicKey: keys(1024).publicKey }],
    ['an empty key', { mode: 'off', serverPublicKey: ' ' }],
    ['automatic mode with a password', { mode: 'cloudsql', project: 'my-project-1', instance: 'main' }],
  ])('refuses %s', async (_name, tls) => {
    const { store, password, input } = await seeded();
    await expect(store.saveEnvironment(input(password, tls))).rejects.toThrow();
    expect(store.environments()).toEqual([]);
  });

  it('with Google IAM: off and verify without a CA are refused; the automatic mode wants real names', async () => {
    const { store, iam, input } = await seeded();
    await expect(store.saveEnvironment(input(iam, { mode: 'off', serverPublicKey: publicKey }))).rejects.toThrow(/TLS/);
    await expect(store.saveEnvironment(input(iam, { mode: 'verify', checkName: true }))).rejects.toThrow(/CA/);
    await expect(store.saveEnvironment(input(iam, { mode: 'cloudsql', project: 'x', instance: 'main' }))).rejects.toThrow();
    const env = await store.saveEnvironment(input(iam, { mode: 'cloudsql', project: 'my-project-1', instance: 'main' }));
    expect(tlsOf(env)).toMatchObject({ instance: 'main' });
  });

  it('a change of credential kind that would leave an invalid pair is refused and changes nothing', async () => {
    const { store, password, iam, input } = await seeded();
    await store.saveEnvironment(input(password, { mode: 'off', serverPublicKey: publicKey }, 'plain'));
    await store.saveEnvironment(input(iam, { mode: 'cloudsql', project: 'my-project-1', instance: 'main' }, 'auto'));
    await expect(
      store.saveCredential({ id: password.id, name: 'root', kind: 'gcloud-iam', account: 'a@x.com', dbUsername: 'a' }),
    ).rejects.toThrow('api · plain');
    await expect(store.saveCredential({ id: iam.id, name: 'iam', kind: 'password', username: 'u' }, 'pw')).rejects.toThrow('api · auto');
    expect(store.getCredential(password.id)!.kind).toBe('password');
    expect(store.getPassword(password.id)).toBe('pw');
    expect(store.getCredential(iam.id)!.kind).toBe('gcloud-iam');
  });
});

describe('connection parameters', () => {
  const asked: string[] = [];
  const sources: CredentialSources = {
    getPassword: () => 'pw',
    getToken: async () => {
      asked.push('token');
      return 'TOKEN';
    },
  };
  const iam: Credential = { id: 'i', name: 'i', kind: 'gcloud-iam', account: 'a@x.com', dbUsername: 'a' };
  const password: Credential = { id: 'p', name: 'p', kind: 'password', username: 'u' };
  const params = (credential: Credential, tls?: MysqlTls) =>
    connectParamsFor({ engine: 'mysql', host: 'h', port: 1, credentialId: 'x', ...(tls ? { tls } : {}) }, undefined, {
      getCredential: () => credential,
      sources,
      origin: 'person',
    });

  it('a password environment without the setting is verified against the public roots', async () => {
    expect(await params(password)).toMatchObject({ tls: { mode: 'verify', checkName: true } });
  });

  it.each<[string, MysqlTls | undefined]>([
    ['no setting', undefined],
    ['off', { mode: 'off', serverPublicKey: publicKey }],
    ['no CA', { mode: 'verify', checkName: true }],
    ['the automatic mode, with nothing to fetch the CA with', { mode: 'cloudsql', project: 'my-project-1', instance: 'main' }],
  ])('IAM with %s asks gcloud for no token', async (_name, tls) => {
    asked.length = 0;
    await expect(params(iam, tls)).rejects.toMatchObject({ code: 'tls-setup' });
    expect(asked).toEqual([]);
  });

  it('IAM with a pasted CA connects', async () => {
    expect(await params(iam, { mode: 'verify', ca, checkName: true })).toMatchObject({ password: 'TOKEN', authPlugin: 'mysql_clear_password', tls: { ca } });
  });
});

describe('connection target', () => {
  const base: ConnectionTarget = { host: 'h', port: 3306, credentialId: 'c', tls: { mode: 'verify', ca, checkName: true } };

  it.each<[string, Partial<ConnectionTarget>]>([
    ['host', { host: 'other' }],
    ['port', { port: 3307 }],
    ['credential', { credentialId: 'd' }],
    ['no TLS setting', { tls: undefined }],
    ['the CA', { tls: { mode: 'verify', ca: testPem('other-ca.pem'), checkName: true } }],
    ['the name check', { tls: { mode: 'verify', ca, checkName: false } }],
    ['the mode', { tls: { mode: 'off', serverPublicKey: publicKey } }],
    ['the instance', { tls: { mode: 'cloudsql', project: 'my-project-1', instance: 'main' } }],
    ['sqlModeOff', { sqlModeOff: ['ONLY_FULL_GROUP_BY'] }],
  ])('a change of %s ends grants and pending requests', (_name, change) => {
    const changed = { ...base, ...change } as ConnectionTarget;
    expect(sameTarget(base, changed)).toBe(false);
    const env = (target: ConnectionTarget) => ({ name: 'dev', projectId: 'p', production: false, ...target }) as Environment;
    expect(changedForAgents(env(base), env(changed))).toBe(true);
  });

  it('every field of the automatic mode and the key counts; line endings and an empty list do not', () => {
    const auto = (project: string, instance: string): ConnectionTarget => ({ ...base, tls: { mode: 'cloudsql', project, instance } });
    expect(sameTarget(auto('a-project', 'main'), auto('b-project', 'main'))).toBe(false);
    expect(sameTarget(auto('a-project', 'main'), auto('a-project', 'other'))).toBe(false);
    const key = (serverPublicKey: string): ConnectionTarget => ({ ...base, tls: { mode: 'off', serverPublicKey } });
    expect(sameTarget(key(publicKey), key(keys(2048).publicKey))).toBe(false);
    expect(connectionTargetKey({ ...base, tls: { mode: 'verify', ca: `${ca.replace(/\n/g, '\r\n')}\n`, checkName: true }, sqlModeOff: [] })).toBe(
      connectionTargetKey(base),
    );
  });
});

describe('the list of environments to review', () => {
  it('follows the catalog, and goes away with the last one', async () => {
    const { store, password, input } = await seeded();
    const dev = await store.saveEnvironment(input(password));
    const hml = await store.saveEnvironment(input(password, undefined, 'hml'));
    await store.saveEnvironment({ ...input(password, { mode: 'verify', checkName: true }), id: dev.id });
    expect((await store.snapshot()).tlsReview).toContain(': api · hml.');
    await store.deleteEnvironment(hml.id);
    expect((await store.snapshot()).tlsReview).toBeUndefined();
  });
});

describe('what the form is told', () => {
  const automatic = (project: string, instance: string): MysqlTls => ({ mode: 'cloudsql', project, instance });

  it.each([
    ['', '', 'Informe o projeto do Google Cloud e o nome da instância.'],
    ['my-project', '', 'Informe o projeto do Google Cloud e o nome da instância.'],
    ['my-project', 'my-project:region-1:orders', 'Use só o nome da instância, sem o projeto e a região'],
    ['My Project', 'orders', 'O projeto do Google Cloud não é um id válido'],
  ])('project "%s" and instance "%s"', async (project, instance, message) => {
    const { store, iam, input } = await seeded();
    await expect(store.saveEnvironment(input(iam, automatic(project, instance)))).rejects.toThrow(message);
  });

  it('through IPC, a PEM over the limit and a full connection name get their own messages', async () => {
    vi.resetModules();
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<{ ok: boolean; value?: { ok: boolean; error?: string }; error?: { message: string } }>>();
    vi.doMock('electron', () => ({
      ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<never>) => handlers.set(channel, fn) },
    }));
    const { registerIpc } = await import('@main/ipc');
    const { CHANNELS } = await import('@shared/ipc');
    const { store, password, iam, input } = await seeded();
    registerIpc({ store, isMainWindow: () => true } as never);
    const call = (channel: string, value: unknown) => handlers.get(channel)!({ sender: {} }, value);
    const huge: MysqlTls = { mode: 'verify', ca: 'x'.repeat(70_000), checkName: true };
    expect((await call(CHANNELS.catalogSaveEnvironment, input(password, huge))).error?.message).toBe('O texto PEM passa de 64 KB.');
    expect((await call(CHANNELS.connectionTest, input(password, huge))).value?.error).toBe('O texto PEM passa de 64 KB.');
    const full = `${'p'.repeat(30)}:region-name-1:${'i'.repeat(90)}`;
    expect((await call(CHANNELS.catalogSaveEnvironment, input(iam, automatic('my-project', full)))).error?.message).toContain('Use só o nome da instância');
  });
});

describe('a save that cannot be written', () => {
  it('leaves what was there, in memory too', async () => {
    const { store, password, input } = await seeded();
    const env = await store.saveEnvironment(input(password, { mode: 'verify', ca, checkName: true }));
    const before = await store.snapshot();
    chmodSync(dir, 0o500);
    try {
      await expect(store.saveEnvironment({ ...input(password, { mode: 'verify', checkName: true }), id: env.id, host: 'other' } as EnvironmentInput)).rejects.toThrow();
      await expect(store.saveEnvironment(input(password, undefined, 'new'))).rejects.toThrow();
      await expect(store.deleteEnvironment(env.id)).rejects.toThrow();
      await expect(store.saveProject({ name: 'web' })).rejects.toThrow();
      await expect(store.renameProject(env.projectId, 'renamed')).rejects.toThrow();
      await expect(store.saveCredential({ ...password, kind: 'password', username: 'other' }, 'new-password')).rejects.toThrow();
      expect(await store.snapshot()).toEqual(before);
      expect(store.getPassword(password.id)).toBe('pw');
    } finally {
      chmodSync(dir, 0o700);
    }
    expect((await open()).environments()).toEqual(before.environments);
  });
});
