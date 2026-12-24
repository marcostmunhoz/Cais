/** Server error text is untrusted: bounded before any pattern runs, and a cut never leaves half a secret behind. */
import { describe, expect, it } from 'vitest';
import { AgentError, agentText } from '@main/agents/errors';
import { redactForAgent, type RedactTarget } from '@main/agents/redact';
import { AgentSessions } from '@main/agents/sessions';
import { DriverError, type Driver } from '@main/drivers/types';
import { RefusedBeforeTls } from '@main/drivers/mysql/connection';
import { dev, FakeClock } from '../support/agent-fakes';
import { errorContext, mapMysqlError } from '@main/drivers/mysql/errors';
import { capServerText, MAX_SERVER_TEXT } from '@main/server-text';

const mysql: RedactTarget = {
  host: 'db.internal.example',
  port: 3306,
  tls: { mode: 'cloudsql', project: 'secret-project', instance: 'orders-primary' },
};
const bigquery: RedactTarget = { gcpProject: 'secret-project' };

/** 1 MB shapes that made a pattern start again at every character (tens of seconds each before the cap). */
const huge = [
  'a'.repeat(1_000_000),
  `${'a.'.repeat(500_000)}sql.goo`,
  `a@${'a.'.repeat(500_000)}1`,
  "'".repeat(1_000_000),
  '1:'.repeat(500_000),
  'a@'.repeat(500_000),
];

describe('server error text', () => {
  it('a 1 MB text is redacted and mapped at once, for MySQL and BigQuery', () => {
    const context = errorContext({ host: 'h', port: 3306, user: 'u', tls: { mode: 'verify', checkName: true } });
    const started = performance.now();
    for (const text of huge) {
      expect(redactForAgent(text, mysql).length).toBeLessThanOrEqual(MAX_SERVER_TEXT + 1);
      expect(redactForAgent(text, bigquery).length).toBeLessThanOrEqual(MAX_SERVER_TEXT + 1);
      const info = mapMysqlError({ sqlMessage: text, errno: 1105 }, context);
      expect(info.message.length).toBeLessThanOrEqual(MAX_SERVER_TEXT + 1);
      expect(info.detail?.length ?? 0).toBeLessThanOrEqual(MAX_SERVER_TEXT + 1);
    }
    // linear work on capped text takes milliseconds; the bound only has to tell that apart from quadratic
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it.each([
    ['host', 'db.internal.example', mysql],
    ['project', 'secret-project', mysql],
    ['instance', 'orders-primary', mysql],
    ['e-mail', 'maria.silva@company.example', mysql],
    ['managed name', 'abc123.secret-project.us.sql.goog', mysql],
    ['login', "'app user'@'10.20.30.40'", mysql],
    ['BigQuery project', 'secret-project', bigquery],
    ['BigQuery e-mail', 'maria.silva@company.example', bigquery],
  ] as const)('a %s on the cap boundary leaves no recognisable part', (_name, secret, target) => {
    const parts = ['db.inte', 'secret-pro', 'orders-pri', 'maria', 'abc123', 'app us', '10.20', 'company'];
    for (let start = MAX_SERVER_TEXT - secret.length - 2; start <= MAX_SERVER_TEXT + 2; start++) {
      const filler = 'word '.repeat(Math.ceil(start / 5)).slice(0, start - 1) + ' ';
      const text = `${filler}${secret} tail`;
      for (const out of [redactForAgent(text, target), redactForAgent(capServerText(text), target)]) {
        for (const part of parts) expect(out, `at ${start}`).not.toContain(part);
      }
    }
  });

  it('a short text is left as it is', () => {
    expect(capServerText('Table x.y does not exist')).toBe('Table x.y does not exist');
  });
});

describe('a Google IAM environment with a pasted CA', () => {
  const target: RedactTarget = { host: '10.0.0.5', port: 3306, tls: { mode: 'verify', ca: 'pem', checkName: true }, dbUsername: 'maria.silva' };

  it('hides e-mails and the database user', () => {
    expect(redactForAgent('user maria.silva (sa@secret-project.iam) has no access', target)).toBe('user <user> (<account>) has no access');
  });

  it('a password environment keeps the e-mails of its own data', () => {
    const password: RedactTarget = { host: '10.0.0.5', port: 3306, tls: { mode: 'verify', checkName: true } };
    expect(redactForAgent("Duplicate entry 'ana@x.com' for key 'email'", password)).toBe("Duplicate entry 'ana@x.com' for key 'email'");
  });
});

describe('what the agents\' own connections tell an agent', () => {
  const params = { host: 'db.internal.example', port: 3306, user: 'maria.silva', tls: { mode: 'verify', ca: 'pem', checkName: true } } as const;

  async function failure(error: unknown, kind: 'gcloud-iam' | 'password'): Promise<string> {
    const driver = {
      engine: 'mysql',
      introspect: () => Promise.reject(new DriverError((error as { message: string }).message, error as never)),
    } as unknown as Driver;
    const sessions = new AgentSessions({
      getDriver: () => driver,
      resolveConnectParams: async () => params,
      getCredential: () =>
        kind === 'password'
          ? { id: 'c', name: 'c', kind, username: 'maria.silva' }
          : { id: 'c', name: 'c', kind, account: 'maria.silva@company.example', dbUsername: 'maria.silva' },
      scheduler: new FakeClock(),
    });
    const refused = await sessions.schema(dev).then(() => undefined, (e: unknown) => e);
    expect(refused).toBeInstanceOf(AgentError);
    return agentText(refused as AgentError);
  }

  it('hides the database user and e-mails of a Google IAM login, not those of a password one', async () => {
    const error = { message: 'no grant for maria.silva (maria.silva@company.example)', errno: 1105 };
    expect(await failure(error, 'gcloud-iam')).toContain('no grant for <user> (<account>)');
    expect(await failure(error, 'password')).toContain('no grant for maria.silva (maria.silva@company.example)');
  });

  it('a 1045 from before TLS is not reported as a refused login', async () => {
    const info = mapMysqlError(new RefusedBeforeTls(1045), errorContext(params));
    const text = await failure(info, 'password');
    expect(text).toContain('refused before TLS (error 1045)');
    expect(text).not.toMatch(/password|login/i);
  });
});
