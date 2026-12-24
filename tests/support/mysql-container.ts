import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';

export interface TestMysql {
  name: string;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  rootPassword: string;
  /** The CA the server generated for itself (its certificate names no host). */
  ca: string;
  /** The server's RSA public key, for logins without TLS. */
  publicKey: string;
  stop(): void;
}

const IMAGE = 'mysql:8.4';
const PREFIX = 'cais-test-';
/** Label with the pid of the run that started the container, so a run only removes what a dead run left behind. */
const OWNER_LABEL = 'cais.test.owner';

const docker = (...args: string[]): string =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** True when the labelled owner is a process that no longer exists. An unreadable label is left alone. */
export function ownerGone(owner: string): boolean {
  const pid = Number(owner);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM means the process exists and belongs to someone else
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Removes leftovers from crashed runs: cais-test-* containers whose owning process is gone. Containers of a run in
 * progress (another worktree, or integration beside e2e) and containers without the owner label are not touched.
 */
export function removeLeftovers(): void {
  const list = docker(
    'ps', '-a', '--filter', `name=${PREFIX}`, '--filter', `label=${OWNER_LABEL}`,
    '--format', `{{.ID}} {{.Label "${OWNER_LABEL}"}}`,
  );
  for (const line of list.split('\n')) {
    const [id, owner] = line.split(' ');
    if (!id || !ownerGone(owner ?? '')) continue;
    try {
      docker('rm', '-f', id);
    } catch {
      // another run is removing it
    }
  }
}

/**
 * How the tests' own connections reach the container: verified TLS against its CA. A login without TLS would depend
 * on whether the server's auth cache already holds the password.
 */
export function verifiedTls(db: { ca: string }): { ssl: { ca: string; rejectUnauthorized: true } } {
  return { ssl: { ca: db.ca, rejectUnauthorized: true } };
}

async function waitReady(name: string, port: number, user: string, password: string, database: string): Promise<{ ca: string; publicKey: string }> {
  const deadline = Date.now() + 120_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      // the server ends its own PEM files with a NUL byte
      const read = (file: string): string => docker('exec', name, 'cat', `/var/lib/mysql/${file}`).replaceAll('\0', '').trim();
      const ca = read('ca.pem');
      const conn = await mysql.createConnection({ host: '127.0.0.1', port, user, password, database, connectTimeout: 2000, ...verifiedTls({ ca }) });
      await conn.query('SELECT 1');
      await conn.end();
      return { ca, publicKey: read('public_key.pem') };
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`MySQL test container did not become ready: ${String(lastError)}`);
}

/** Starts a throwaway mysql:8.4 on a random host port (never 3306). */
export async function startMysql(): Promise<TestMysql> {
  removeLeftovers();
  const name = `${PREFIX}${randomBytes(4).toString('hex')}`;
  const password = randomBytes(9).toString('hex');
  const rootPassword = randomBytes(9).toString('hex');
  const user = 'cais';
  const database = 'cais_test';
  docker(
    'run', '-d', '--name', name,
    '--label', `${OWNER_LABEL}=${process.pid}`,
    '-e', `MYSQL_ROOT_PASSWORD=${rootPassword}`,
    '-e', `MYSQL_USER=${user}`, '-e', `MYSQL_PASSWORD=${password}`, '-e', `MYSQL_DATABASE=${database}`,
    '-p', '127.0.0.1::3306',
    '--tmpfs', '/var/lib/mysql',
    IMAGE,
  );
  const stop = (): void => {
    try {
      docker('rm', '-f', name);
    } catch {
      // already gone
    }
  };
  try {
    const mapping = docker('port', name, '3306/tcp').split('\n')[0]!;
    const port = Number(mapping.slice(mapping.lastIndexOf(':') + 1));
    if (!port || port === 3306) throw new Error(`Unexpected published port: ${mapping}`);
    const pem = await waitReady(name, port, user, password, database);
    return { name, host: '127.0.0.1', port, user, password, database, rootPassword, ...pem, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
