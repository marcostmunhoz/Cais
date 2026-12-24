// What each engine can do, for both sides: the renderer needs it too and cannot see the driver. Pure TypeScript.

import { canonical } from './canonical';
import { SQL_MODE_FLAGS, type BigqueryEnvironment, type Credential, type Engine, type MysqlEnvironment, type MysqlTls, type SessionMode, type SqlModeFlag } from './model';

export interface EngineCapabilities {
  /**
   * The session modes the engine accepts, in the order the mode picker lists them. The picker lists only these; with a
   * single one there is nothing to pick and the session bar shows it as a fixed badge (`fixedModeOf`).
   */
  modes: readonly SessionMode[];
  /** The result grid may edit rows (UPDATE by primary key). */
  gridEdit: boolean;
  /** The schema tree lists names first and reads the columns of one database (dataset) when it is opened. */
  lazyColumns?: boolean;
  /** The engine answers a dry run (type and estimated bytes of a statement) before it runs. */
  dryRun?: boolean;
  /** The editor checks the syntax of a statement while it is typed, with a grammar of its own (no server involved). */
  syntaxCheck?: boolean;
  /** The sql_mode flags an environment may turn off for its sessions. Absent: the engine has no sql_mode. */
  sqlModeFlags?: readonly SqlModeFlag[];
}

const CAPABILITIES: Record<Engine, EngineCapabilities> = {
  mysql: { modes: ['read-only', 'transaction', 'autocommit'], gridEdit: true, lazyColumns: false, dryRun: false, syntaxCheck: true, sqlModeFlags: SQL_MODE_FLAGS },
  // BigQuery only reads in this version: no transactions, no auto-commit, no editing in the grid
  bigquery: { modes: ['read-only'], gridEdit: false, lazyColumns: true, dryRun: true, syntaxCheck: false },
};

export function capabilitiesOf(engine: Engine): EngineCapabilities {
  return CAPABILITIES[engine];
}

/** The only mode the engine accepts, when there is exactly one (nothing to choose: the session bar shows a badge); otherwise null. */
export function fixedModeOf(caps: EngineCapabilities): SessionMode | null {
  return caps.modes.length === 1 ? caps.modes[0]! : null;
}

/**
 * The mode a new tab opens in: read-only in production, Auto-commit elsewhere when the engine takes it,
 * otherwise the first mode the engine accepts.
 */
export function initialModeFor(caps: EngineCapabilities, production: boolean): SessionMode {
  const { modes } = caps;
  if (production && modes.includes('read-only')) return 'read-only';
  if (!production && modes.includes('autocommit')) return 'autocommit';
  return modes[0] ?? 'read-only';
}

/** What an environment needs to tell where it connects to (MySQL without `engine` is what older callers pass). */
export type ConnectionTarget =
  | (Pick<MysqlEnvironment, 'host' | 'port' | 'credentialId' | 'tls' | 'sqlModeOff'> & { engine?: 'mysql' })
  | Pick<BigqueryEnvironment, 'engine' | 'gcpProject' | 'maxBytesBilled' | 'credentialId'>;

/**
 * What identifies where an environment connects to. Two environments with the same key reach the same server
 * with the same credential. A new engine adds its own fields here, and every comparison follows.
 * BigQuery: the project jobs run in (and are billed to) and the byte limit, which bounds what a query may cost.
 */
export function connectionTargetKey(env: ConnectionTarget): string {
  if (env.engine === 'bigquery') return JSON.stringify(['bigquery', env.gcpProject, env.maxBytesBilled ?? null, env.credentialId]);
  return canonical({
    host: env.host,
    port: env.port,
    credentialId: env.credentialId,
    tls: env.tls ? normalizeTls(env.tls) : undefined,
    sqlModeOff: env.sqlModeOff?.length ? [...new Set(env.sqlModeOff)].sort() : undefined,
  });
}

/** PEM text as it is stored and compared: LF line endings, no surrounding blanks, no NUL (MySQL's own ca.pem ends with one). */
export function normalizePem(text: string): string {
  return text.replace(/\r\n?/g, '\n').replaceAll('\0', '').trim();
}

/** The setting with its fields in their stored form; an empty CA is no CA. */
export function normalizeTls(tls: MysqlTls): MysqlTls {
  if (tls.mode === 'cloudsql') return { mode: 'cloudsql', project: tls.project.trim(), instance: tls.instance.trim() };
  if (tls.mode === 'off') return { mode: 'off', serverPublicKey: normalizePem(tls.serverPublicKey) };
  const ca = normalizePem(tls.ca ?? '');
  return { mode: 'verify', ...(ca ? { ca } : {}), checkName: tls.checkName };
}

/** The setting that counts: an environment saved before it existed is verified against the public roots. */
export function mysqlTlsOf(env: { tls?: MysqlTls }): MysqlTls {
  return env.tls ?? { mode: 'verify', checkName: true };
}

/** Why a TLS setting cannot go with a kind of credential. */
export type TlsProblem = 'iam-unset' | 'iam-off' | 'iam-needs-ca' | 'password-cloudsql';

export function tlsProblem(tls: MysqlTls | undefined, kind: Credential['kind']): TlsProblem | undefined {
  if (kind === 'password') return tls?.mode === 'cloudsql' ? 'password-cloudsql' : undefined;
  // the IAM token goes in clear inside the channel: only a verified one, against a CA that was chosen
  if (!tls) return 'iam-unset';
  if (tls.mode === 'off') return 'iam-off';
  if (tls.mode === 'verify' && !tls.ca) return 'iam-needs-ca';
  return undefined;
}

/** A Cloud SQL instance name: lower-case letters, digits and hyphens, starting with a letter, up to 98 characters. */
export function isCloudSqlInstanceName(value: string): boolean {
  return /^[a-z](?:[a-z0-9-]{0,96}[a-z0-9])?$/.test(value);
}

export function sameTarget(a: ConnectionTarget, b: ConnectionTarget): boolean {
  return connectionTargetKey(a) === connectionTargetKey(b);
}

/**
 * A Google Cloud project id: 6 to 30 characters, lower-case letters, digits and hyphens, starting with a letter and
 * not ending in a hyphen; a domain-scoped project is written `example.com:my-project`.
 */
const GCP_PROJECT_ID = /^(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

export function isGcpProjectId(value: string): boolean {
  return value.length <= 100 && GCP_PROJECT_ID.test(value);
}

/** A BigQuery dataset id: letters, digits and underscore, up to 1024 characters. */
export function isBigqueryDatasetId(value: string): boolean {
  return /^[A-Za-z0-9_]{1,1024}$/.test(value);
}

export const GIB = 1024 ** 3;
/** The smallest byte limit an environment takes (BigQuery bills at least 10 MB per query; below 1 GiB the limit only gets in the way). */
export const MIN_MAX_BYTES_BILLED = GIB;
