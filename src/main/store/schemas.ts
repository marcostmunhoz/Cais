import { z } from 'zod';
import { SQL_MODE_FLAGS } from '@shared/model';
import { isCertificateBundle, isServerPublicKey } from './tls';

const id = z.string().min(1);

const environmentBase = {
  id,
  projectId: id,
  name: z.string(),
  defaultDatabase: z.string().optional(),
  credentialId: id,
  production: z.boolean(),
  agentLevel: z.enum(['approve-all', 'free-reads', 'free-reads-writes']).optional(),
};

/*
 * Lenient on purpose: a value this version cannot read (hand edit, a newer version) must not set the whole catalog
 * aside, and must never turn into TLS off. It counts as absent, so that environment alone asks to be reviewed. PEM
 * text is checked as on save, so what was saved always passes.
 */
const storedTls = z
  .discriminatedUnion('mode', [
    z
      .object({ mode: z.literal('verify'), ca: z.string().refine(isCertificateBundle).optional(), checkName: z.boolean() })
      .refine((tls) => tls.checkName || tls.ca !== undefined),
    z.object({ mode: z.literal('cloudsql'), project: z.string().min(1), instance: z.string().min(1) }),
    z.object({ mode: z.literal('off'), serverPublicKey: z.string().refine(isServerPublicKey) }),
  ])
  .optional()
  .catch(undefined);
const storedSqlModeOff = z.array(z.enum(SQL_MODE_FLAGS)).min(1).optional().catch(undefined);

export const catalogSchema = z.object({
  version: z.literal(1),
  projects: z.array(z.object({ id, name: z.string(), order: z.number() })),
  environments: z.array(
    z.discriminatedUnion('engine', [
      z.object({
        ...environmentBase,
        engine: z.literal('mysql'),
        host: z.string(),
        port: z.number().int(),
        tls: storedTls,
        sqlModeOff: storedSqlModeOff,
      }),
      z.object({
        ...environmentBase,
        engine: z.literal('bigquery'),
        gcpProject: z.string().min(1),
        maxBytesBilled: z.number().int().positive().optional(),
      }),
    ]),
  ),
  credentials: z.array(
    z.discriminatedUnion('kind', [
      z.object({ id, name: z.string(), kind: z.literal('password'), username: z.string() }),
      z.object({
        id,
        name: z.string(),
        kind: z.literal('gcloud-iam'),
        account: z.string(),
        impersonateServiceAccount: z.string().optional(),
        dbUsername: z.string(),
      }),
    ]),
  ),
});

export const secretsSchema = z.record(z.string(), z.string());

export const tabsSchema = z.object({
  version: z.literal(1),
  tabs: z.array(
    z.object({
      id,
      environmentId: z.string(),
      sql: z.string(),
      database: z.string().nullable().optional(),
      scriptId: z.string().optional(),
    }),
  ),
  activeTabId: z.string().nullable(),
});

export const scriptsSchema = z.object({
  version: z.literal(1),
  scripts: z.array(
    z.object({
      id,
      projectId: id,
      name: z.string(),
      sql: z.string(),
      database: z.string().optional(),
      createdAt: z.number(),
      updatedAt: z.number(),
      createdBy: z.enum(['user', 'agent']),
      lastRun: z.object({ environmentId: z.string(), at: z.number() }).optional(),
    }),
  ),
});

export const settingsSchema = z.object({
  version: z.literal(1),
  agentAccess: z.boolean(),
  /** Optional: a settings.json written before it existed has none (off). Not part of the seal: it gives agents nothing. */
  estimateAsYouType: z.boolean().optional(),
});
