import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeRig, rootConnection, type Rig } from '../support/agent-rig';
import { fixture } from '../support/fixture';

// load_rewrite_rules() changes how the server reads every later statement, even from a READ ONLY session, so the
// classifier has to refuse it. Runs against the cais-test-* container, with the Rewriter plugin installed here.

let rig: Rig;
let root: Awaited<ReturnType<typeof rootConnection>>;

const script = (file: string): void => {
  const f = fixture();
  execFileSync('docker', ['exec', '-e', `MYSQL_PWD=${f.rootPassword}`, f.name, 'sh', '-c', `mysql -uroot < /usr/share/mysql-8.4/${file}`], { stdio: 'pipe' });
};
const loadedRules = async (): Promise<string> =>
  ((await root.query("SHOW GLOBAL STATUS LIKE 'Rewriter_number_loaded_rules'"))[0] as { Value: string }[])[0]!.Value;

beforeAll(async () => {
  script('install_rewriter.sql');
  root = await rootConnection();
  // a rule that waits in the table: only loading it makes it take effect
  await root.query("INSERT INTO query_rewrite.rewrite_rules (pattern, replacement) VALUES ('SELECT ?', 'SELECT ? + 1000')");
  rig = makeRig();
});
afterAll(async () => {
  await rig?.broker.shutdown();
  await rig?.sessions.closeAll();
  await root?.end();
  script('uninstall_rewriter.sql');
});

describe('query rewrite rules', () => {
  it('an agent cannot load them', async () => {
    expect(await loadedRules()).toBe('0');
    await expect(rig.broker.query({ env: 'api/dev', sql: 'SELECT load_rewrite_rules()' } as never)).rejects.toMatchObject({ code: 'function_not_allowed' });
    expect(await loadedRules()).toBe('0');
  });
});
