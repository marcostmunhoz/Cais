import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { FakeBigquery } from '../support/bigquery-fake';
import { launch, seedUserData, setSql, setTheme, shoot, shortTempDir, shots } from './helpers';

// Which databases the tree lists: the default one and the ones with an open tab, the rest behind a group, and a filter
// above 20. On BigQuery (datasets) against the fake server, which can have as many as the case needs.

let userData: string;
let app: ElectronApplication;
let page: Page;
const fake = new FakeBigquery();

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await fake.start();
  fake.validTokens = new Set(['cais-test-access-token']);
  fake.addDataset('vendas', { pedidos: { schema: [{ name: 'id', type: 'INTEGER' }] } });
  for (let i = 1; i <= 22; i++) fake.addDataset(`ds_${String(i).padStart(2, '0')}`, { [`t${i}`]: { schema: [{ name: 'id', type: 'INTEGER' }] } });
  userData = shortTempDir('cais-db-');
  seedUserData(userData);
  ({ app, page } = await launch(userData, { CAIS_BIGQUERY_URL: fake.url }));
});
test.afterAll(async () => {
  await app?.close().catch(() => undefined);
  await fake.stop();
  rmSync(userData, { recursive: true, force: true });
});

const listed = () =>
  page
    .locator('.sidebar [data-testid^="database-"]:not([data-testid^="database-loading"])')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')!.slice('database-'.length)));

async function register(): Promise<void> {
  await page.getByRole('button', { name: 'Credenciais' }).click();
  const form = page.getByRole('dialog', { name: 'Cadastro' });
  await form.getByRole('button', { name: 'Nova credencial' }).click();
  await form.getByLabel('Nome', { exact: true }).fill('conta google');
  await form.getByRole('radio', { name: 'Google IAM via gcloud' }).click();
  await form.getByLabel('Conta do gcloud').fill('ana@exemplo.com');
  await form.getByRole('button', { name: 'Salvar' }).click();
  await expect(form.getByText('Salvo')).toBeVisible();
  await form.getByRole('tab', { name: 'Ambientes' }).click();
  for (const [name, dataset] of [['com', 'vendas'], ['sem', '']] as const) {
    await form.getByRole('button', { name: 'Novo ambiente' }).click();
    await form.getByLabel('Nome do ambiente').fill(name);
    await form.getByRole('radio', { name: 'BigQuery' }).click();
    await form.getByLabel('Projeto do Google Cloud').fill('meu-projeto-123');
    if (dataset) await form.getByLabel('Dataset padrão (opcional)').fill(dataset);
    await form.getByRole('button', { name: 'Salvar' }).click();
    await expect(form.getByText('Salvo')).toBeVisible();
  }
  await form.getByRole('button', { name: 'Fechar' }).click();
}

test('only the default dataset is listed, the others sit behind a group that the keyboard opens', async () => {
  await register();
  await page.getByTestId('env-com').click();
  await expect(page.getByTestId('database-vendas')).toBeVisible({ timeout: 20_000 });
  const group = page.getByTestId('databases-others-com');
  await expect(group).toHaveText('Outros datasets (22)');
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  expect(await listed()).toEqual(['vendas']);
  await expect(page.getByTestId('databases-filter-com')).toHaveCount(0);
  await setTheme(app, page, 'light');
  await shoot(page, join(shots, 'sidebar-default.png'));

  await group.focus();
  await page.keyboard.press('Enter');
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  expect(await listed()).toHaveLength(23);
  await page.keyboard.press('Space');
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('databases-filter-com')).toBeVisible();
  await shoot(page, join(shots, 'sidebar-group-open.png'));
  await setTheme(app, page, 'dark');
  await shoot(page, join(shots, 'sidebar-group-open-dark.png'));
  await setTheme(app, page, 'light');
});

test('the filter narrows the group, and Ctrl+Enter in it runs no SQL', async () => {
  const filter = page.getByTestId('databases-filter-com');
  await filter.fill('zzz');
  await expect(page.getByText('Nenhum dataset encontrado')).toBeVisible();
  await filter.fill('DS_1');
  expect(await listed()).toEqual(['vendas', ...Array.from({ length: 10 }, (_, i) => `ds_1${i}`)]);
  await shoot(page, join(shots, 'sidebar-filter.png'));

  await setSql(page, 'SELECT id FROM vendas.pedidos');
  await page.keyboard.press('Escape');
  const before = fake.realQueries.length;
  await filter.focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await page.waitForTimeout(500);
  expect(fake.realQueries.length).toBe(before);
  // the same keys in the editor do run: the statement and the connection were ready all along
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => fake.realQueries.length).toBeGreaterThan(before);

  await filter.focus();
  await page.keyboard.press('Escape');
  await expect(filter).toHaveValue('');
  expect(await listed()).toHaveLength(23);
});

test('a dataset with an open tab moves up, and goes back when no tab is on it', async () => {
  const group = page.getByTestId('databases-others-com');
  await page.getByTestId('database-ds_11').click();
  await page.locator('.tree-row', { hasText: /^t11$/ }).dblclick();
  await expect(group).toHaveText('Outros datasets (21)');
  expect((await listed()).slice(0, 2)).toEqual(['vendas', 'ds_11']);
  // the row moved and kept what was open in it
  await expect(page.locator('.tree-row', { hasText: /^t11$/ })).toBeVisible();

  await expect(page.getByTestId('conn-chip')).toHaveAttribute('data-status', 'connected', { timeout: 20_000 });
  await page.getByLabel('Dataset atual').selectOption('ds_05');
  await expect.poll(async () => (await listed()).slice(0, 2)).toEqual(['vendas', 'ds_05']);

  await page.getByTestId('tab').last().getByRole('button').click();
  await expect(group).toHaveText('Outros datasets (22)');
});

test('without a default dataset all of them are listed, with the filter and no group', async () => {
  await page.getByTestId('env-sem').click();
  await expect(page.getByTestId('databases-filter-sem')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('databases-others-sem')).toHaveCount(0);
  await expect(page.getByTestId('database-ds_22')).toHaveCount(2); // inside com's open group, and here
});
