import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { connectSettings, FakeSqlAdmin } from '../support/sqladmin-fake';
import { launch, seedUserData, setTheme, shortTempDir, shots, testDb } from './helpers';

// The automatic certificate end to end: the form, net.fetch against a local Admin API, and a connection to the test
// container. `gcloud` is a script in a temporary folder, first on the PATH, that prints the container's password.

const fake = new FakeSqlAdmin();
let userData: string;
let bin: string;
let app: ElectronApplication;
let page: Page;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await fake.start();
  userData = shortTempDir('cais-sql-');
  bin = shortTempDir('cais-bin-');
  seedUserData(userData);
  const gcloud = join(bin, 'gcloud');
  writeFileSync(gcloud, `#!/bin/sh\nprintf '%s\\n' '${testDb().password}'\n`);
  chmodSync(gcloud, 0o755);
  ({ app, page } = await launch(userData, { CAIS_SQLADMIN_URL: fake.url, PATH: `${bin}${delimiter}${process.env.PATH}` }));
});
test.afterAll(async () => {
  await app?.close().catch(() => undefined);
  await fake.stop();
  for (const dir of [userData, bin]) rmSync(dir, { recursive: true, force: true });
});

test('a Google IAM environment fetches the CA by itself; refusals are explained and a redirect is not followed', async () => {
  const db = testDb();
  await expect(page.getByTestId('env-dev')).toBeVisible();
  await page.getByRole('button', { name: 'Credenciais' }).click();
  const form = page.getByRole('dialog', { name: 'Cadastro' });
  await form.getByRole('button', { name: 'Nova credencial' }).click();
  await form.getByLabel('Nome', { exact: true }).fill('iam');
  await form.getByRole('radio', { name: 'Google IAM via gcloud' }).click();
  await form.getByLabel('Conta do gcloud').fill('ana@exemplo.com');
  await form.getByLabel('Usuário no banco').fill(db.user);
  await form.getByRole('button', { name: 'Salvar' }).click();
  await expect(form.getByText('Salvo')).toBeVisible();

  await form.getByRole('tab', { name: 'Ambientes' }).click();
  await form.getByRole('button', { name: 'Novo ambiente' }).click();
  await form.getByLabel('Nome do ambiente').fill('sql');
  await form.getByLabel('Host').fill(db.host);
  await form.getByLabel('Porta').fill(String(db.port));
  await form.getByLabel('Credencial').selectOption({ label: 'iam' });

  await expect(form.getByRole('radio', { name: 'Automático' })).toHaveAttribute('aria-checked', 'true');
  await form.getByRole('button', { name: 'Testar conexão' }).click();
  await expect(form.getByTestId('test-result')).toContainText('nome da instância');
  await form.getByLabel('Projeto do Google Cloud').fill('meu-projeto-123');
  await form.getByLabel('Nome da instância').fill('principal');

  fake.answer = () => ({ status: 403 });
  await form.getByRole('button', { name: 'Testar conexão' }).click();
  await expect(form.getByTestId('test-result')).toContainText('se recusou a entregar a CA');
  fake.answer = () => ({ status: 302, headers: { Location: `${fake.url}/elsewhere` } });
  await form.getByRole('button', { name: 'Testar conexão' }).click();
  await expect(form.getByTestId('test-result')).toContainText('Sem resposta de sqladmin');
  expect(fake.requests.some((r) => r.path === '/elsewhere')).toBe(false);

  fake.answer = () => connectSettings(db.ca);
  await form.getByRole('button', { name: 'Testar conexão' }).click();
  await expect(form.getByTestId('test-result')).toContainText('Conectado', { timeout: 20_000 });
  expect(fake.requests.at(-1)).toEqual({
    path: '/v1/projects/meu-projeto-123/instances/principal/connectSettings',
    authorization: 'Bearer cais-test-access-token',
  });

  await setTheme(app, page, 'light');
  await page.screenshot({ path: join(shots, 'registry-cloudsql-light.png') });
  await setTheme(app, page, 'dark');
  await page.screenshot({ path: join(shots, 'registry-cloudsql-dark.png') });
  await setTheme(app, page, 'light');
  await form.getByRole('button', { name: 'Salvar' }).click();
  await expect(form.getByText('Salvo')).toBeVisible();

  // the pasted CA stays as the alternative
  await form.getByRole('radio', { name: 'CA colada' }).click();
  await expect(form.getByLabel('CA do servidor (PEM)')).toBeVisible();
  await expect(form.getByLabel('Nome da instância')).toHaveCount(0);
});
