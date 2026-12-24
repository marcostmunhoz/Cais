import { promises as fs } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { canonical } from '@shared/canonical';
import { isCloudSqlInstanceName, isGcpProjectId, normalizePem } from '@shared/engines';
import { ref } from '@shared/i18n';
import { CaisError } from '../errors';
import { noLog, type CloudSqlCaFailureReason, type LogSink } from '../log';
import { writeFileAtomic } from '../store/atomic';
import { Seal } from '../store/seal';
import { isCertificateBundle, MAX_PEM_BYTES } from '../store/tls';

export const SQLADMIN_URL = 'https://sqladmin.googleapis.com';
export const CA_FETCH_TIMEOUT_MS = 10_000;
/** A connectSettings answer is a few KB; anything much larger is not what was asked for. */
export const CA_MAX_BODY_BYTES = 256 * 1024;
export const CA_CACHE_FILE = 'cloudsql-ca.json';
const MAX_NAMES = 16;

/** What the Admin API says about the instance's server certificate. */
export interface CloudSqlCa {
  /** PEM, one or more certificates. */
  ca: string;
  /** `serverCaMode` as returned; empty when the answer has none. */
  mode: string;
  /** DNS names of the instance, without the trailing dot. */
  names: string[];
}

export interface CloudSqlCaRequest {
  project: string;
  instance: string;
  account: string;
  serviceAccount?: string;
}

/** What a connection needs from the provider. */
export interface CloudSqlCas {
  /** The kept answer, or a first fetch. */
  get(request: CloudSqlCaRequest): Promise<CloudSqlCa>;
  /** Always asks the Admin API again (the certificate in hand did not verify). */
  refetch(request: CloudSqlCaRequest): Promise<CloudSqlCa>;
}

/**
 * Whether the certificate must also be for one of the instance's names. With one CA per instance (the internal CA, or a
 * mode the API leaves out) the CA identifies the server. A CA shared by several instances, and any mode this version
 * does not know, needs the name.
 */
export function needsNameCheck(mode: string): boolean {
  return mode !== '' && mode !== 'CA_MODE_UNSPECIFIED' && mode !== 'GOOGLE_MANAGED_INTERNAL_CA';
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface CloudSqlCaDeps {
  /** The data folder, where the signed cache lives. */
  dir: string;
  seal: Pick<Seal, 'mac'>;
  fetch: FetchLike;
  getAccessToken(account: string, impersonateServiceAccount?: string, opts?: { force?: boolean }): Promise<string>;
  /** Only the test hook changes it. */
  baseUrl?: string;
  timeoutMs?: number;
  now?: () => number;
  log?: LogSink;
}

const answerSchema = z.object({
  serverCaCert: z.object({ cert: z.string() }),
  serverCaMode: z.string().regex(/^[A-Z0-9_]{0,64}$/).optional(),
  dnsName: z.string().optional(),
  dnsNames: z.array(z.object({ name: z.string().optional() })).optional(),
});

const entrySchema = z.object({
  project: z.string(),
  instance: z.string(),
  ca: z.string(),
  mode: z.string(),
  names: z.array(z.string()),
  mac: z.string(),
});
type Entry = z.infer<typeof entrySchema>;

const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62})(?:\.[A-Za-z0-9_-]{1,63})*$/;

const sealText = (e: { project: string; instance: string; ca: string; mode: string; names: string[] }): string =>
  `cloudsql-ca:${canonical({ project: e.project, instance: e.instance, ca: e.ca, mode: e.mode, names: e.names })}`;

/** Messages name no project or instance: agents read them too. */
const MESSAGES = {
  unauthenticated: 'mainMisc.cloudSql.unauthenticated',
  forbidden: 'mainMisc.cloudSql.forbidden',
  'not-found': 'mainMisc.cloudSql.notFound',
  http: 'mainMisc.cloudSql.unusable',
  network: 'mainMisc.cloudSql.noResponse',
  timeout: 'mainMisc.cloudSql.noResponse',
  'body-too-large': 'mainMisc.cloudSql.unusable',
  'invalid-response': 'mainMisc.cloudSql.unusable',
  'no-names': 'mainMisc.cloudSql.noNames',
} as const satisfies Record<CloudSqlCaFailureReason, string>;

class Failure {
  constructor(readonly reason: CloudSqlCaFailureReason) {}
}

/**
 * The server CA of a Cloud SQL instance, from the Admin API (`connectSettings`), kept per project and instance in
 * memory and in a file whose entries are signed with the registry's seal key. An entry that does not check out is
 * ignored and fetched again; without a vault there is no key and nothing is kept on disk.
 */
export class CloudSqlCaProvider implements CloudSqlCas {
  private readonly memory = new Map<string, CloudSqlCa>();
  private readonly inflight = new Map<string, Promise<CloudSqlCa>>();
  private stored: Promise<Map<string, Entry>> | undefined;
  private writing: Promise<unknown> = Promise.resolve();
  readonly path: string;

  constructor(private readonly deps: CloudSqlCaDeps) {
    this.path = join(deps.dir, CA_CACHE_FILE);
  }

  async get(request: CloudSqlCaRequest): Promise<CloudSqlCa> {
    const key = `${request.project}/${request.instance}`;
    const kept = this.memory.get(key) ?? (await this.read(key, request));
    if (!kept) return this.refetch(request);
    this.memory.set(key, kept);
    return kept;
  }

  refetch(request: CloudSqlCaRequest): Promise<CloudSqlCa> {
    // the account is part of the key: one account's refusal is not another's
    const key = `${request.project}\u0000${request.instance}\u0000${request.account}\u0000${request.serviceAccount ?? ''}`;
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.fetchAndKeep(request).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return pending;
  }

  private entries(): Promise<Map<string, Entry>> {
    return (this.stored ??= fs
      .readFile(this.path, 'utf8')
      .then((text) => {
        const list = z.object({ version: z.literal(1), entries: z.array(z.unknown()) }).parse(JSON.parse(text)).entries;
        const found = new Map<string, Entry>();
        for (const item of list) {
          const entry = entrySchema.safeParse(item);
          if (entry.success) found.set(`${entry.data.project}/${entry.data.instance}`, entry.data);
        }
        return found;
      })
      // missing or unreadable: there is simply nothing kept
      .catch(() => new Map<string, Entry>()));
  }

  private async read(key: string, request: CloudSqlCaRequest): Promise<CloudSqlCa | undefined> {
    const entry = (await this.entries()).get(key);
    if (!entry || entry.project !== request.project || entry.instance !== request.instance) return undefined;
    if (!Seal.same(entry.mac, this.deps.seal.mac(sealText(entry)))) return undefined;
    return { ca: entry.ca, mode: entry.mode, names: entry.names };
  }

  private async keep(request: CloudSqlCaRequest, found: CloudSqlCa): Promise<void> {
    const key = `${request.project}/${request.instance}`;
    this.memory.set(key, found);
    const record = { project: request.project, instance: request.instance, ...found };
    const mac = this.deps.seal.mac(sealText(record));
    if (!mac) return;
    const entries = await this.entries();
    entries.set(key, { ...record, mac });
    const write = this.writing.then(() => writeFileAtomic(this.path, JSON.stringify({ version: 1, entries: [...entries.values()] }, null, 2)));
    // a cache that cannot be written only costs a fetch at the next start
    this.writing = write.catch(() => undefined);
    await this.writing;
  }

  private async fetchAndKeep(request: CloudSqlCaRequest): Promise<CloudSqlCa> {
    const now = this.deps.now ?? Date.now;
    const started = now();
    let found: CloudSqlCa;
    try {
      found = await this.fetchSettings(request);
    } catch (error) {
      // a gcloud failure has its own message and log line
      if (!(error instanceof Failure)) throw error;
      try {
        (this.deps.log ?? noLog)({ kind: 'cloudsql-ca-failed', reason: error.reason, ms: Math.max(0, now() - started) });
      } catch {
        // logging never changes the answer
      }
      throw CaisError.of(ref(MESSAGES[error.reason]), 'cloudsql-ca');
    }
    await this.keep(request, found);
    return found;
  }

  private async fetchSettings(request: CloudSqlCaRequest): Promise<CloudSqlCa> {
    const { project, instance, account, serviceAccount } = request;
    if (!isGcpProjectId(project) || !isCloudSqlInstanceName(instance)) throw new Failure('not-found');
    const base = this.deps.baseUrl ?? SQLADMIN_URL;
    const url = `${base}/v1/projects/${encodeURIComponent(project)}/instances/${encodeURIComponent(instance)}/connectSettings`;
    const attempt = async (force: boolean) => {
      const token = await this.deps.getAccessToken(account, serviceAccount, force ? { force: true } : {});
      return this.request(url, token);
    };
    let answer = await attempt(false);
    if (answer.status === 401) answer = await attempt(true);
    if (answer.status === 401) throw new Failure('unauthenticated');
    if (answer.status === 403) throw new Failure('forbidden');
    if (answer.status === 404) throw new Failure('not-found');
    if (answer.status !== 200) throw new Failure('http');

    let body: z.infer<typeof answerSchema>;
    try {
      body = answerSchema.parse(JSON.parse(answer.body));
    } catch {
      throw new Failure('invalid-response');
    }
    const ca = normalizePem(body.serverCaCert.cert);
    if (Buffer.byteLength(ca) > MAX_PEM_BYTES || !isCertificateBundle(ca)) throw new Failure('invalid-response');
    const names = [
      ...new Set(
        [...(body.dnsNames ?? []).map((n) => n.name), body.dnsName]
          .map((n) => (n ?? '').replace(/\.$/, ''))
          .filter((n) => HOST_NAME.test(n) && !isIP(n)),
      ),
    ].slice(0, MAX_NAMES);
    const mode = body.serverCaMode ?? '';
    if (needsNameCheck(mode) && names.length === 0) throw new Failure('no-names');
    return { ca, mode, names };
  }

  /** One GET: no redirects, a time limit for the whole answer and a size limit on its body. */
  private async request(url: string, token: string): Promise<{ status: number; body: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs ?? CA_FETCH_TIMEOUT_MS);
    try {
      const response = await this.deps.fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'error',
        credentials: 'omit',
        signal: controller.signal,
      });
      const chunks: Uint8Array[] = [];
      let size = 0;
      // only a good answer is read: the text of an error is never used
      if (response.status === 200 && response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > CA_MAX_BODY_BYTES) {
            controller.abort();
            throw new Failure('body-too-large');
          }
          chunks.push(value);
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      return { status: response.status, body: Buffer.concat(chunks).toString('utf8') };
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure(controller.signal.aborted ? 'timeout' : 'network');
    } finally {
      clearTimeout(timer);
    }
  }
}
