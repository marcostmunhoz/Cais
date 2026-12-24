import { m, ref, render, type MessageRef } from '@shared/i18n';
import type { DbSessionError, MysqlConnectParams } from '../types';
import { AuthRefused } from './connection';

export interface ErrorContext {
  iam: boolean;
  host: string;
  port: number;
  cancelled: boolean;
  /** The connection has no TLS. */
  plain?: boolean;
}

export function errorContext(params: MysqlConnectParams, cancelled = false): ErrorContext {
  return {
    iam: params.authPlugin === 'mysql_clear_password',
    host: params.host,
    port: params.port,
    cancelled,
    plain: params.tls.mode === 'off',
  };
}

const NETWORK_CODES = new Set(['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED']);
const UNKNOWN_HOST_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN']);
/** A server asking for a login method that is not available on this connection. */
const LOGIN_METHOD_CODES = new Set([
  'AUTH_SWITCH_PLUGIN_ERROR',
  'MYSQL_CLEAR_PASSWORD_NOT_ENABLED',
  'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED',
  'ER_NOT_SUPPORTED_AUTH_MODE',
  'ER_PLUGIN_IS_NOT_LOADED',
]);
const LOST_CODES = new Set(['ECONNRESET', 'EPIPE', 'PROTOCOL_CONNECTION_LOST']);

interface RawError {
  code?: string;
  errno?: number;
  sqlState?: string;
  sqlMessage?: string;
  message?: string;
  fatal?: boolean;
  syscall?: string;
  library?: string;
  /** Node's certificate name mismatch carries both. */
  reason?: string;
  cert?: unknown;
}

/** Which of the TLS failures mysql2 reports under one code (it replaces Node's own). */
function tlsFailure(raw: RawError): MessageRef {
  if (raw.reason && raw.cert) return ref('mainMisc.driver.certificateName');
  // a socket or protocol error says nothing about the certificate
  if (raw.syscall || raw.library || /socket disconnected/i.test(raw.message ?? '')) return ref('mainMisc.driver.tlsFailed');
  return ref('mainMisc.driver.certificateInvalid');
}

/**
 * Translates mysql2 errors into friendly messages in the app locale, keeping the original code and message
 * (the server's own text is never translated). A friendly message carries its `ref`, so agents get it in English.
 */
export function mapMysqlError(error: unknown, ctx: ErrorContext): DbSessionError {
  const raw = (error ?? {}) as RawError;
  const original = String(raw.sqlMessage ?? raw.message ?? m().mainMisc.driver.unknown);
  const base: DbSessionError = {
    message: original,
    ...(raw.code ? { code: raw.code } : {}),
    ...(typeof raw.errno === 'number' ? { errno: raw.errno } : {}),
    ...(raw.sqlState ? { sqlState: raw.sqlState } : {}),
    ...(raw.fatal ? { fatal: true } : {}),
  };
  const friendly = (reference: MessageRef, extra: Partial<DbSessionError> = {}): DbSessionError => ({
    ...base,
    message: render(reference),
    ref: reference,
    detail: original,
    ...extra,
  });

  if (raw.code && NETWORK_CODES.has(raw.code)) {
    return friendly(ref('mainMisc.driver.noResponse', { host: ctx.host, port: ctx.port }));
  }
  if (raw.code && UNKNOWN_HOST_CODES.has(raw.code)) return friendly(ref('mainMisc.driver.unknownHost', { host: ctx.host }));
  // connection security and login method: never the generic "connection lost", and never advice to turn TLS off
  if (raw.code === 'HANDSHAKE_NO_SSL_SUPPORT') return friendly(ref('mainMisc.driver.noTls'));
  if (raw.code === 'HANDSHAKE_INSECURE_DATA') return friendly(ref('mainMisc.driver.tlsInjected'));
  if (raw.code === 'HANDSHAKE_SSL_ERROR') return friendly(tlsFailure(raw));
  if (raw.errno === 3159) return friendly(ref('mainMisc.driver.tlsRequired'));
  if (error instanceof AuthRefused || (raw.code && LOGIN_METHOD_CODES.has(raw.code))) {
    return friendly(ctx.plain ? ref('mainMisc.driver.plainLoginOnly') : ref('mainMisc.driver.loginMethod'));
  }
  if (raw.errno === 1045) {
    if (ctx.plain) return friendly(ref('mainMisc.driver.plainPasswordRefused'));
    return friendly(ctx.iam ? ref('mainMisc.driver.iamRefused') : ref('mainMisc.driver.passwordRefused'));
  }
  if (raw.errno === 1792) return friendly(ref('mainMisc.driver.readOnly'));
  if (raw.errno === 1317 && ctx.cancelled) return friendly(ref('mainMisc.driver.cancelled'), { code: 'CANCELLED' });
  if (raw.fatal || (raw.code && LOST_CODES.has(raw.code))) {
    return friendly(ref('mainMisc.driver.lost'), { fatal: true });
  }
  return base;
}
