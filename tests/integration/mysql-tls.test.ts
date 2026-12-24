/** Both TLS modes against a real server, with its authentication cache cold. */
import { generateKeyPairSync } from 'node:crypto';
import type mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mysqlDriver } from '@main/drivers/mysql';
import type { MysqlConnectTls } from '@main/drivers/types';
import { fixture, params, rootConnection } from '../support/fixture';

let root: mysql.Connection;
/** Forgets every cached password: the next login needs full authentication. */
const coldCache = () => root.query('FLUSH PRIVILEGES');
const off = (serverPublicKey = fixture().publicKey): MysqlConnectTls => ({ mode: 'off', serverPublicKey });
const sslVersion = async (tls: MysqlConnectTls): Promise<string> => {
  const session = await mysqlDriver.open(params({ tls }));
  try {
    const result = await session.execute("SHOW SESSION STATUS LIKE 'Ssl_version'", { maxRows: 1 });
    return String(result.rows![0]![1]);
  } finally {
    await session.close();
  }
};

beforeAll(async () => {
  root = await rootConnection();
});
afterAll(async () => {
  await root?.end();
});

describe('verified TLS', () => {
  it('logs in over TLS with a cold cache', async () => {
    await coldCache();
    expect(await sslVersion(params().tls)).toMatch(/^TLSv1\.[23]$/);
  });

  it('refuses the container certificate by the public roots, and by name (it names no host)', async () => {
    for (const tls of [
      { mode: 'verify', checkName: true },
      { mode: 'verify', ca: fixture().ca, checkName: true },
    ] as const) {
      await expect(mysqlDriver.test(params({ tls }))).rejects.toMatchObject({ info: { code: 'HANDSHAKE_SSL_ERROR' } });
    }
  });
});

describe('TLS off', () => {
  it('logs in with a cold cache through the pinned key, without TLS', async () => {
    await coldCache();
    expect(await sslVersion(off())).toBe('');
  });

  it('a key that is not the server’s is refused, and the message names the key', async () => {
    await coldCache();
    const other = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    await expect(mysqlDriver.test(params({ tls: off(other.publicKey) }))).rejects.toThrow('chave pública atual');
  });

  it('cancels with a cold cache: KILL QUERY logs in on its own connection', async () => {
    const session = await mysqlDriver.open(params({ tls: off() }));
    try {
      await coldCache();
      const pending = session.execute('SELECT SLEEP(10)', { maxRows: 1 });
      await new Promise((r) => setTimeout(r, 300));
      await session.cancel();
      expect((await pending).error?.code).toBe('CANCELLED');
    } finally {
      await session.close();
    }
  });
});
