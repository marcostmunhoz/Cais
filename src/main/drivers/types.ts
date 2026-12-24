import type { Engine, MysqlTls, SessionMode, SqlModeFlag } from '@shared/model';
import type { SchemaTree, StatementError, StatementResult } from '@shared/results';
import type { MessageRef } from '@shared/i18n';

/** The automatic certificate mode once its CA is in hand. */
export interface CloudSqlConnectTls {
  mode: 'cloudsql';
  /** The instance's CA, PEM. */
  ca: string;
  /** Names the certificate may be for, tried in order; empty: the CA alone identifies the instance. */
  names: readonly string[];
  /** Asks Google Cloud again: the new setting when the CA, its mode or the names changed, otherwise undefined. */
  refresh(): Promise<CloudSqlConnectTls | undefined>;
}

/** The TLS setting as the driver takes it. */
export type MysqlConnectTls = Exclude<MysqlTls, { mode: 'cloudsql' }> | CloudSqlConnectTls;

export interface MysqlConnectParams {
  /** Absent in older callers and tests: MySQL is the default. */
  engine?: 'mysql';
  host: string;
  port: number;
  database?: string;
  user: string;
  password?: string; // password or IAM token
  authPlugin?: 'mysql_clear_password'; // IAM
  tls: MysqlConnectTls;
  /** Fresh parameters for a side connection opened later (KILL QUERY): an IAM token from open time may have expired. */
  refresh?: () => Promise<ConnectParams>;
  /** sql_mode flags the environment turns off; applied when a session opens. */
  sqlModeOff?: readonly SqlModeFlag[];
}

export interface BigqueryConnectParams {
  engine: 'bigquery';
  /** The Google Cloud project where jobs run and are billed. */
  project: string;
  /** OAuth access token from gcloud. Never logged, never leaves main. */
  accessToken: string;
  /** A new access token (the server refused the one in hand, or a side request is opened later). */
  refresh?: () => Promise<string>;
  /** Most bytes one statement may bill; absent: no limit. */
  maxBytesBilled?: number;
  /** Dataset for unqualified table names. */
  defaultDataset?: string;
  /** Who asked: the label `cais: person|agent` on every job, which splits the billing. */
  origin: 'person' | 'agent';
}

/** What a driver needs to connect, by engine. */
export type ConnectParams = MysqlConnectParams | BigqueryConnectParams;

/** The same parameters with another default database (MySQL) or dataset (BigQuery). */
export function withDatabase(params: ConnectParams, database: string | undefined): ConnectParams {
  if (params.engine === 'bigquery') return { ...params, ...(database ? { defaultDataset: database } : {}) };
  return { ...params, ...(database ? { database } : {}) };
}

export interface DbSessionError {
  /** In the app locale (the person's). */
  message: string;
  /** The same message as a reference, when it is one of Cais's own: agents get it rendered in AGENT_LOCALE. */
  ref?: MessageRef;
  hint?: string;
  detail?: string;
  code?: string;
  errno?: number;
  sqlState?: string;
  fatal?: boolean;
  /** `message` quotes the server's own text (which can hold row values). */
  serverText?: boolean;
}

export interface Driver {
  engine: Engine;
  /** `introspect` reads the columns of one database only when asked for it (`scope.database`), not all at once. */
  lazyColumns?: boolean;
  open(params: ConnectParams): Promise<DbSession>;
  /**
   * Own short connection. Without a scope: databases and tables. With `{ database }`: also the columns of that
   * database, for engines that read them on demand. MySQL ignores the scope and returns everything.
   */
  introspect(params: ConnectParams, scope?: { database?: string }): Promise<SchemaTree>;
  test(params: ConnectParams): Promise<{ serverVersion: string }>;
}

/** What `execute` takes. MySQL reads `maxRows` and `stopAtCap`; the other fields are for engines that bill or cache reads. */
export interface ExecuteOptions {
  maxRows: number;
  stopAtCap?: boolean;
  /** Upper bound of bytes the engine may bill for this statement. */
  maxBytesBilled?: number;
  /**
   * Refuse to run (code `bytes_over_approved`, nothing billed) when the dry run of this very run estimates more than
   * this: the estimate someone approved has grown since. Agents' reads only.
   */
  estimateCeiling?: number;
  /**
   * Refuse to run (code `routine_not_approved`) when the dry run of this very run reports any routine: nobody saw one
   * when the request was decided. Agents' reads only; also the net for a dry run that failed earlier.
   */
  refuseRoutines?: boolean;
  /** Read more rows of the result already computed by the previous run of the same statement, without running it again. */
  refetch?: boolean;
}

/** What `prepare` learned about a statement without running it. */
export interface PrepareResult {
  /** The kind of statement as the server reads it (for a second look at read-only). */
  serverKind?: string;
  bytesEstimated?: number;
  /** Routines the server lists for the statement (views: unconfirmed live), each as "datasetId.routineId": never with the project. */
  routines?: string[];
  error?: StatementError;
  /** With `error`: the server faulted the text of the statement itself (syntax, unknown name), not the way to reach it (auth, network, quota). */
  errorInStatement?: boolean;
}

export interface DbSession {
  readonly serverVersion: string;
  /** `strict` (agent sessions): utf8mb4, sql_mode and autocommit are re-asserted before every statement in any mode. */
  applyMode(mode: SessionMode, opts?: { strict?: boolean }): Promise<void>;
  /**
   * `stopAtCap: false`: past maxRows the remaining rows are read and dropped instead of killing the query
   * (a procedure must not be cut between its SELECT and its writes).
   */
  execute(sql: string, opts: ExecuteOptions): Promise<StatementResult>;
  /** Switches the session's current database and answers like a statement (`sql` is what the trail records). */
  useDatabase(name: string): Promise<StatementResult>;
  /**
   * Asks the server what it makes of a statement without running it. Optional: engines with no such step leave it out.
   * `signal` ends the request early (a newer one replaced it).
   */
  prepare?(sql: string, opts?: { signal?: AbortSignal }): Promise<PrepareResult>;
  /**
   * Whether a transaction is open on the server right now, or undefined when it cannot tell. Optional: an engine
   * without it leaves the SessionManager with the state it had.
   */
  transactionProbe?(): Promise<boolean | undefined>;
  cancel(): Promise<void>; // KILL QUERY <threadId> through a control connection
  commit(): Promise<void>;
  rollback(): Promise<void>;
  /** After `rollback()`: the server said part of it could not be undone (non-transactional tables). */
  readonly lastRollbackIncomplete?: boolean;
  /** Server-side limits for sessions opened for agents. */
  applyLimits?(limits: { maxExecutionMs?: number; lockWaitSeconds?: number }): Promise<void>;
  currentDatabase(): Promise<string | null>;
  onFatalError(cb: (err: DbSessionError) => void): void;
  close(): Promise<void>;
  /**
   * Clears what a previous user of the connection left in the session (user variables, named locks, character
   * set, prepared statements, temporary tables) and applies the mode and limits again.
   */
  reset?(): Promise<void>;
  /** Drops the socket now, without waiting for the server: whatever is running ends for the client at once. */
  destroy?(): void;
  /** False once the connection is known to be gone (nothing sent from now on reaches the server). */
  isAlive?(): boolean;
}

/** Thrown by drivers for connection-level failures, already translated for the user. */
export class DriverError extends Error {
  constructor(
    message: string,
    public readonly info: DbSessionError,
  ) {
    super(message);
    this.name = 'DriverError';
  }

  /** `info.ref`: the message as a reference, for answers to agents (`renderRef(err.ref, AGENT_LOCALE)`). */
  get ref(): MessageRef | undefined {
    return this.info.ref;
  }
}
