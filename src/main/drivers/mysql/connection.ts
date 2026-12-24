import net from 'node:net';
import tls from 'node:tls';
import mysql from 'mysql2';
import type { ConnectParams, MysqlConnectParams } from '../types';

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

export function buildConnectionOptions(params: MysqlConnectParams): mysql.ConnectionOptions {
  const options: mysql.ConnectionOptions = {
    host: params.host,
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
  const { ca, checkName } = params.tls;
  if (params.password !== undefined) options.password = params.password;
  // a new object every time: mysql2 keys its TLS session cache on it, so nothing is resumed across settings
  options.ssl = {
    ca: ca ?? publicRoots(),
    rejectUnauthorized: true,
    verifyIdentity: checkName,
    minVersion: 'TLSv1.2',
  } as mysql.SslOptions;
  options.stream = () => dial(params.host, params.port);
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
function dial(host: string, port: number): net.Socket {
  const socket = net.connect(port, host);
  (socket as unknown as { _host: string })._host = host;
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

export function connect(params: MysqlConnectParams): Promise<mysql.Connection> {
  return new Promise((resolve, reject) => {
    const conn = mysql.createConnection(buildConnectionOptions(params));
    conn.once('error', reject);
    conn.connect((error) => {
      conn.removeListener('error', reject);
      if (error) {
        conn.destroy();
        reject(error);
        return;
      }
      resolve(conn);
    });
  });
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
