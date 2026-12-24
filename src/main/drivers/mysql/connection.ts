import net from 'node:net';
import tls from 'node:tls';
import mysql from 'mysql2';
import type { CloudSqlConnectTls, ConnectParams, MysqlConnectParams } from '../types';

/** The driver is picked by engine; parameters of another engine never get here. */
export function mysqlParams(params: ConnectParams): MysqlConnectParams {
  if (params.engine === 'bigquery') throw new Error('MySQL driver received BigQuery parameters');
  return params;
}

/** A login method Cais will not answer. */
export class AuthRefused extends Error {
  constructor() {
    super('login method refused');
  }
}

/**
 * An error sent in clear before any certificate was checked: by the server, or by anyone on the way to it. Only its
 * number is kept.
 */
export class RefusedBeforeTls extends Error {
  constructor(readonly errno: number) {
    super('refused before TLS');
  }
}

/** `certificateName`: the name the certificate must be for (automatic mode); the socket still goes to `params.host`. */
export function buildConnectionOptions(params: MysqlConnectParams, certificateName?: string): mysql.ConnectionOptions {
  // mysql2 takes the TLS server name and the checked identity from `host`
  const identity = certificateName ?? params.host;
  const options: mysql.ConnectionOptions = {
    host: identity,
    port: params.port,
    user: params.user,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    jsonStrings: true,
    multipleStatements: false,
    charset: 'utf8mb4',
    connectTimeout: 10000,
    rowsAsArray: true,
    // a silent drop (VPN) must surface as an error instead of a hang
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    ...(params.database ? { database: params.database } : {}),
  };
  if (params.tls.mode === 'off') {
    // the IAM token is only ever sent inside a verified channel
    if (params.authPlugin) throw new AuthRefused();
    // The password stays out of mysql2's reach: it would answer the greeting with a native-password hash of it
    // before any plugin of ours runs.
    options.authPlugins = plainAuthPlugins(params.password ?? '', params.tls.serverPublicKey);
    return options;
  }
  const { ca } = params.tls;
  const checkName = params.tls.mode === 'cloudsql' ? certificateName !== undefined : params.tls.checkName;
  if (params.password !== undefined) options.password = params.password;
  // a new object every time: mysql2 keys its TLS session cache on it, so nothing is resumed across settings
  options.ssl = {
    ca: ca ?? publicRoots(),
    rejectUnauthorized: true,
    verifyIdentity: checkName,
    minVersion: 'TLSv1.2',
  } as mysql.SslOptions;
  options.stream = () => dial(params.host, params.port, identity);
  if (params.authPlugin === 'mysql_clear_password') {
    const token = params.password ?? '';
    options.authPlugins = {
      mysql_clear_password: () => () => Buffer.from(token + '\0'),
    };
  }
  return options;
}

/**
 * The socket under TLS. mysql2 gives Node no server name for an IP address, and Node then checks the certificate
 * against "localhost"; `_host` is what Node reads instead (tests/unit/mysql-tls.test.ts fails if that changes).
 * mysql2 leaves the socket options to whoever passes a stream.
 */
function dial(host: string, port: number, identity: string): net.Socket {
  const socket = net.connect(port, host);
  (socket as unknown as { _host: string })._host = identity;
  socket.setNoDelay(true);
  socket.once('connect', () => socket.setKeepAlive(true, 10000));
  return socket;
}

let roots: string[] | undefined;

/** Node's bundled authorities plus the system's: Node alone does not read the system store by default. */
function publicRoots(): string[] {
  const read = (tls as unknown as { getCACertificates?(type: 'system'): string[] }).getCACertificates;
  return (roots ??= [...new Set([...tls.rootCertificates, ...(read?.('system') ?? [])])]);
}

/**
 * Without TLS: caching_sha2_password with the pinned server key, and nothing else. Every built-in plugin of mysql2
 * is replaced, so a server (or whoever sits in the middle) cannot switch to one that sends something weaker.
 */
function plainAuthPlugins(password: string, serverPublicKey: string): NonNullable<mysql.ConnectionOptions['authPlugins']> {
  const sha2 = mysql.authPlugins.caching_sha2_password({ serverPublicKey });
  const refuse = () => () => {
    throw new AuthRefused();
  };
  return {
    // the built-in plugin reads the password from the connection, where it is not
    caching_sha2_password: ({ command }) => sha2({ connection: { config: { password } } as never, command }),
    mysql_native_password: refuse,
    sha256_password: refuse,
    mysql_clear_password: refuse,
  };
}

/** Why a certificate was refused, when that is what ended the connection (mysql2 replaces Node's own code). */
export function certificateProblem(error: unknown): 'name' | 'invalid' | undefined {
  const raw = (error ?? {}) as { code?: string; reason?: string; cert?: unknown; syscall?: string; library?: string; message?: string };
  if (raw.code !== 'HANDSHAKE_SSL_ERROR') return undefined;
  if (raw.reason && raw.cert) return 'name';
  // a socket or protocol error says nothing about the certificate
  if (raw.syscall || raw.library || /socket disconnected/i.test(raw.message ?? '')) return undefined;
  return 'invalid';
}

function open(options: mysql.ConnectionOptions): Promise<mysql.Connection> {
  return new Promise((resolve, reject) => {
    const conn = mysql.createConnection(options);
    // mysql2 says when the handshake is done only to itself; nothing has arrived yet, so this is in time
    let secured = false;
    const upgradable = conn as unknown as { startTLS(done: (error?: Error) => void): void };
    const startTLS = upgradable.startTLS;
    upgradable.startTLS = (done) =>
      startTLS.call(conn, (error) => {
        secured = !error;
        done(error);
      });
    // with TLS asked for, a server's own words count only once its certificate was accepted
    const fail = (error: Error & { errno?: number; sqlMessage?: string }): void =>
      reject(options.ssl && !secured && error.sqlMessage !== undefined ? new RefusedBeforeTls(error.errno ?? 0) : error);
    conn.once('error', fail);
    conn.connect((error) => {
      conn.removeListener('error', fail);
      if (error) {
        conn.destroy();
        fail(error);
        return;
      }
      resolve(conn);
    });
  });
}

/** How many of the instance's names are tried, each with a full verification. */
const MAX_NAMES_TRIED = 4;

/** The next name is tried only when the certificate is for another one; nothing is sent on a mismatch. */
async function openByName(params: MysqlConnectParams, tlsSetting: CloudSqlConnectTls): Promise<mysql.Connection> {
  const [first, ...others] = tlsSetting.names.slice(0, MAX_NAMES_TRIED);
  let attempt = open(buildConnectionOptions(params, first));
  for (const name of others) {
    attempt = attempt.catch((error: unknown) => {
      if (certificateProblem(error) !== 'name') throw error;
      return open(buildConnectionOptions(params, name));
    });
  }
  return attempt;
}

export async function connect(params: MysqlConnectParams): Promise<mysql.Connection> {
  if (params.tls.mode !== 'cloudsql') return open(buildConnectionOptions(params));
  try {
    return await openByName(params, params.tls);
  } catch (error) {
    if (!certificateProblem(error)) throw error;
    // the instance's CA may have been rotated: ask again, and retry once only if the answer changed. When asking
    // fails, the refused certificate is what gets reported.
    const fresh = await params.tls.refresh().catch(() => undefined);
    if (!fresh) throw error;
    return openByName({ ...params, tls: fresh }, fresh);
  }
}

export function query(conn: mysql.Connection, sql: string): Promise<{ rows: unknown[]; fields: mysql.FieldPacket[] }> {
  return new Promise((resolve, reject) => {
    conn.query({ sql, rowsAsArray: true }, (error, result, fields) => {
      if (error) reject(error);
      else resolve({ rows: Array.isArray(result) ? (result as unknown[]) : [], fields: (fields ?? []) as mysql.FieldPacket[] });
    });
  });
}

export function closeQuietly(conn: mysql.Connection): Promise<void> {
  return new Promise((resolve) => {
    try {
      conn.end(() => resolve());
    } catch {
      conn.destroy();
      resolve();
    }
  });
}
