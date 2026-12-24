import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { launch, seedUserData, setSql, shortTempDir, shots, testDb } from './helpers';

// A sealed catalog from before the TLS setting: the notice, the certificate error, the form, and a working connection.

let userData: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  userData = shortTempDir('cais-upg-');
  seedUserData(userData, { noTls: true });
  ({ app, page } = await launch(userData));
});
test.afterAll(async () => {
  await app?.close().catch(() => undefined);
  rmSync(userData, { recursive: true, force: true });
});

test('environments saved without TLS are listed, fail with advice, and work once completed', async () => {
  const notice = page.getByTestId('startup-notice');
  await expect(notice).toContainText('api · dev, api · pro');

  await page.getByTestId('env-dev').click();
  const failure = page.getByTestId('conn-notice');
  await expect(failure).toContainText('autoridades públicas');
  await expect(page.locator('.tree-error')).toContainText('autoridades públicas');
  await page.screenshot({ path: join(shots, 'upgrade-certificate-error.png') });

  const review = async (name: string): Promise<void> => {
    const row = page.getByTestId(`env-${name}`);
    await row.hover();
    await row.getByRole('button', { name: /^Menu do ambiente/ }).click();
    await page.getByRole('menuitem', { name: 'Editar' }).click();
    const form = page.getByRole('dialog', { name: 'Cadastro' });
    await expect(form.getByTestId('env-tls-review')).toBeVisible();
    await form.getByLabel('CA do servidor (PEM, opcional)').fill(testDb().ca);
    // the container's certificate names no host
    await form.getByLabel('Conferir o nome no certificado').uncheck();
    await form.getByRole('button', { name: 'Testar conexão' }).click();
    await expect(form.getByTestId('test-result')).toContainText('Conectado', { timeout: 20_000 });
    await form.getByRole('button', { name: 'Salvar' }).click();
    await expect(form.getByText('Salvo')).toBeVisible();
    await form.getByRole('button', { name: 'Fechar' }).click();
  };

  await review('dev');
  // the old error is gone from the tab and the tree, and the notice keeps only what is left
  await expect(failure).toHaveCount(0);
  await expect(page.locator('.tree-error')).toHaveCount(0);
  await expect(notice).toContainText('api · pro');
  await expect(notice).not.toContainText('api · dev');

  await setSql(page, 'SELECT 41 + 1 AS answer');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByRole('gridcell', { name: '42' })).toBeVisible();

  await review('pro');
  await expect(notice).toHaveCount(0);
});
