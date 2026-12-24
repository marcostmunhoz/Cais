import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeTheme,
  net,
  Notification,
  safeStorage,
  shell,
  type MenuItemConstructorOptions,
} from 'electron';
import { CHANNELS } from '@shared/ipc';
import { LOCALE_ARG, m } from '@shared/i18n';
import { getDialect } from '@shared/dialects/registry';
import { AgentAccess } from './agents/access';
import type { AuditEntry } from './agents/audit';
import { AgentBroker } from './agents/broker';
import { AgentServer, socketPathFor } from './agents/server';
import { AgentSessions, realScheduler } from './agents/sessions';
import { CloudSqlCaProvider } from './auth/cloudsql-ca';
import { connectParamsFor, type CredentialSources } from './auth/credentials';
import { installCli } from './cli-install';
import { installSkill, resolveSkillsDir } from './skill-install';
import { GcloudTokenProvider, type SpawnFn } from './auth/gcloud';
import { initMainLocale, mainLocale } from './i18n';
import { FileLog, logProcessErrors, logWebContents } from './log';
import iconPath from '../../resources/icon.png?asset';
import { configureDrivers, getDriver } from './drivers/registry';
import { registerIpc } from './ipc';
import { SessionManager } from './sessions';
import type { Environment } from '@shared/model';
import { REPOSITORY_URL, ReleaseChecker } from './updates';
import { CatalogStore } from './store/catalog';
import { ScriptStore } from './store/scripts';
import { SettingsStore } from './store/settings';
import { TabsStore } from './store/tabs';
import { FakeVault, SafeStorageVault, type Vault } from './store/vault';
import { Seal } from './store/seal';
import { Trail } from './trail';

// Test hook: only honored by an unpackaged app. The packaged app ignores these variables.
const e2e = !app.isPackaged && process.env.CAIS_E2E === '1';

/** CAIS_IDLE_MS (tests): the idle disconnect after this many ms instead of 30 minutes. Never in the packaged app. */
function testIdleMs(): number | undefined {
  if (app.isPackaged || !process.env.CAIS_IDLE_MS) return undefined;
  const ms = Number(process.env.CAIS_IDLE_MS);
  return Number.isInteger(ms) && ms >= 100 ? ms : undefined;
}

// A debugger attached to the window can do anything the person can (approve, commit, turn agent access on):
// an agent with a shell could restart the app with one. Outside the test hook, Cais refuses to start with any.
const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins', 'inspect', 'inspect-brk', 'inspect-port', 'inspect-publish-uid'];
const debugRequested =
  DEBUG_SWITCHES.some((name) => app.commandLine.hasSwitch(name)) ||
  process.argv.some((arg) => /^--(remote-debugging|remote-allow-origins|inspect)/.test(arg));
if (debugRequested && !e2e) {
  initMainLocale();
  process.stderr.write(`${m().native.debugRefused}\n`);
  app.exit(1);
  process.exit(1);
}
if (e2e && process.env.CAIS_USER_DATA) {
  app.setPath('userData', process.env.CAIS_USER_DATA);
  // tests never write to the real logs folder
  app.setPath('logs', join(process.env.CAIS_USER_DATA, 'logs'));
}

// The local log (`main.log`): typed events only, never leaves the machine (docs/security.md#the-local-log).
// The same line goes to the console for warnings and errors, so running from a terminal shows it.
const fileLog = new FileLog({ dir: () => app.getPath('logs'), echo: (line) => console.warn(line) });
const log = fileLog.sink;
// A console write to a dead pipe (`cais-app 2>&1 | head`, a closed terminal) raises an async error on the stream; with no
// listener it would be an uncaught exception, which the log echoes to the console, which fails again: an endless loop.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
// the log's listener replaces Node's warning for a rejection, so the console still gets the reason while developing
logProcessErrors(process, log, app.getAppPath(), (reason) => {
  if (!app.isPackaged) console.error(reason);
});

// One Cais per user (and per user data folder): a second launch focuses the first window and quits.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

let mainWindow: BrowserWindow | null = null;
let allowQuit = false;
let quitRequested = false;

const isMac = process.platform === 'darwin';

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const spawnProcess: SpawnFn = (command, args, options) =>
  spawn(command, args, { env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });

/** Path of the bundled CLI: next to the app resources when packaged (system Node cannot read inside the asar). */
function cliPath(): string {
  return app.isPackaged ? join(process.resourcesPath, 'cli', 'cais.mjs') : join(app.getAppPath(), 'out', 'cli', 'cais.mjs');
}

function installCliCommand(): void {
  const result = installCli({
    target: cliPath(),
    candidates: ['/usr/local/bin', join(homedir(), '.local', 'bin')],
    pathEnv: process.env.PATH ?? '',
  });
  void dialog.showMessageBox({
    type: result.ok ? 'info' : 'error',
    message: result.ok ? m().native.installDone : m().native.installFailed,
    detail: result.message,
    buttons: [m().native.ok],
  });
}

/** Path of the skill file: next to the app resources when packaged (`extraResources`), from the repo in development. */
function skillPath(): string {
  return app.isPackaged ? join(process.resourcesPath, 'skill', 'SKILL.md') : join(app.getAppPath(), 'skills', 'cais', 'SKILL.md');
}

let skillDialogOpen = false;

/** Menu only (no IPC channel, nothing an agent can reach): asks where the agent keeps its skills and copies SKILL.md there. */
async function installSkillCommand(): Promise<void> {
  if (skillDialogOpen) return;
  skillDialogOpen = true;
  try {
    const t = m().native.skillDialog;
    const choice = await dialog.showMessageBox({
      type: 'question',
      message: t.message,
      detail: t.detail,
      buttons: [t.claudeCode, t.chooseFolder, t.cancel],
      defaultId: 0,
      cancelId: 2,
    });
    let skillsDir: string;
    if (choice.response === 0) {
      skillsDir = join(homedir(), '.claude', 'skills');
    } else if (choice.response === 1) {
      const picked = await dialog.showOpenDialog({ title: t.chooseTitle, properties: ['openDirectory', 'createDirectory'] });
      const folder = picked.filePaths[0];
      if (picked.canceled || !folder) return;
      skillsDir = resolveSkillsDir(folder);
    } else {
      return;
    }
    const result = installSkill({ source: skillPath(), skillsDir });
    await dialog.showMessageBox({
      type: result.ok ? 'info' : 'error',
      message: !result.ok ? t.failed : result.status === 'unchanged' ? t.upToDate : t.done,
      detail: result.message,
      buttons: [m().native.ok],
    });
  } finally {
    skillDialogOpen = false;
  }
}

function openAbout(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send(CHANNELS.eventOpenAbout);
}

function buildMenu(): void {
  // Every item carries its own label (role items too), so the whole menu follows the app locale.
  const t = m().menu;
  const template: MenuItemConstructorOptions[] = [];
  const install: MenuItemConstructorOptions = {
    label: t.installCli,
    enabled: process.platform !== 'win32',
    click: installCliCommand,
  };
  const installSkillItem: MenuItemConstructorOptions = { label: t.installSkill, click: () => void installSkillCommand() };
  // The About window is the app's own (the same on both systems), so the item opens it instead of the native panel.
  const about: MenuItemConstructorOptions = { label: t.about, click: openAbout };
  if (isMac) {
    template.push({
      label: t.app,
      submenu: [
        about,
        { type: 'separator' },
        install,
        installSkillItem,
        { type: 'separator' },
        { role: 'hide', label: t.hide },
        { role: 'hideOthers', label: t.hideOthers },
        { role: 'unhide', label: t.unhide },
        { type: 'separator' },
        { role: 'quit', label: t.quit },
      ],
    });
  } else {
    template.push({ label: t.file, submenu: [install, installSkillItem, { type: 'separator' }, { role: 'quit', label: t.quit }] });
  }
  // The Edit menu item by item ({ role: 'editMenu' } would bring Electron's English labels).
  template.push({
    label: t.edit,
    submenu: [
      { role: 'undo', label: t.undo },
      { role: 'redo', label: t.redo },
      { type: 'separator' },
      { role: 'cut', label: t.cut },
      { role: 'copy', label: t.copy },
      { role: 'paste', label: t.paste },
      ...(isMac ? [{ role: 'pasteAndMatchStyle' as const, label: t.pasteAndMatchStyle }] : []),
      { role: 'delete', label: t.delete },
      { type: 'separator' },
      { role: 'selectAll', label: t.selectAll },
    ],
  });
  const view: MenuItemConstructorOptions[] = [{ role: 'togglefullscreen', label: t.toggleFullScreen }];
  if (!app.isPackaged) view.push({ role: 'reload', label: t.reload }, { role: 'toggleDevTools', label: t.toggleDevTools });
  template.push({ label: t.view, submenu: view });
  // Cmd+W and Cmd+T belong to the renderer (tabs), so no "Close Window" item here.
  const windowMenu: MenuItemConstructorOptions[] = [{ role: 'minimize', label: t.minimize }];
  if (isMac) windowMenu.push({ role: 'zoom', label: t.zoom });
  template.push({ label: t.window, submenu: windowMenu });
  // macOS keeps About in the app menu; elsewhere it lives under Help
  if (!isMac) template.push({ label: t.help, submenu: [about] });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function themedBackground(): string {
  return nativeTheme.shouldUseDarkColors ? '#232322' : '#f6f5f2';
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 560,
    show: false,
    title: 'Cais',
    // macOS takes the icon from the bundle (or the Dock in development); Linux and Windows from the window.
    // electron-vite resolves resources/ next to the app, which a packaged build does not ship: check first.
    ...(!isMac && existsSync(iconPath) ? { icon: iconPath } : {}),
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 14 },
          // Vibrancy shows through the translucent sidebar. Under test there is nothing to blend with,
          // so the window gets a plain themed background instead.
          ...(e2e ? {} : { vibrancy: 'sidebar' as const }),
        }
      : {}),
    ...(e2e ? { backgroundColor: themedBackground() } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged,
      // the renderer gets the locale main resolved; the preload checks it against the known list
      additionalArguments: [`${LOCALE_ARG}${mainLocale()}`],
    },
  });
  win.once('ready-to-show', () => (e2e ? win.showInactive() : win.show()));
  logWebContents(win.webContents, log);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  win.webContents.session.setPermissionCheckHandler(() => false);
  if (e2e) {
    nativeTheme.on('updated', () => win.setBackgroundColor(themedBackground()));
  }
  win.on('close', (event) => {
    if (!allowQuit) {
      event.preventDefault();
      app.quit();
    }
  });
  win.on('focus', () => win.flashFrame(false));
  win.on('closed', () => {
    mainWindow = null;
  });

  if (process.env.ELECTRON_RENDERER_URL && !app.isPackaged) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }
  return win;
}

async function bootstrap(): Promise<void> {
  const userData = app.getPath('userData');
  const vault: Vault = e2e ? new FakeVault() : new SafeStorageVault(safeStorage);
  // the seal signs what decides how much agents may do; the trail is chained with the same key
  const seal = new Seal(userData, vault);
  await seal.load();
  const trail = new Trail(join(userData, 'trail'), {
    now: () => Date.now(),
    scheduler: realScheduler,
    newId: () => `t_${randomBytes(6).toString('hex')}`,
    mac: (text) => seal.mac(text),
  });
  const hadTrail = trail.hasDays();
  trail.start(join(userData, 'agent-audit.jsonl'));
  const store = new CatalogStore(userData, vault, seal);
  await store.load();
  const slugOf = (env: Environment): string => `${store.getProject(env.projectId)?.name ?? '?'}/${env.name}`;
  const recordConfig = (detail: string, env?: Environment, actor: 'person' | 'cais' = 'person'): void => {
    trail.append({
      actor,
      environment: env ? slugOf(env) : '',
      ...(env ? { environmentId: env.id } : {}),
      production: env?.production ?? false,
      mode: 'config',
      event: 'config',
      sql: '',
      state: 'ok',
      detail,
    });
  };
  if (seal.status === 'missing' && hadTrail) {
    recordConfig(m().mainMisc.sealRecreated, undefined, 'cais');
  }
  for (const note of store.integrityNotes) recordConfig(note, undefined, 'cais');
  const tabs = new TabsStore(userData);
  const scripts = new ScriptStore(userData, {
    getProject: (id) => store.getProject(id),
    getEnvironment: (id) => store.getEnvironment(id),
    now: () => Date.now(),
  });
  await scripts.load();
  if (scripts.notice) store.addNotice(scripts.notice);
  store.setScriptCounter((projectId) => scripts.countForProject(projectId));
  const settings = new SettingsStore(userData, seal);
  await settings.load();
  if (settings.notice) store.addNotice(settings.notice);
  if (settings.tampered) recordConfig(settings.notice!, undefined, 'cais');
  const gcloud = new GcloudTokenProvider({
    spawn: spawnProcess,
    env: process.env,
    platform: process.platform,
    homedir: homedir(),
    exists: isExecutable,
    now: () => Date.now(),
    log,
  });

  // Test hook (unpackaged app only): CAIS_SQLADMIN_URL points the Cloud SQL Admin API at a local fake. The e2e never
  // reaches Google: without the hook the request fails at once.
  const sqlAdminUrl = !app.isPackaged && process.env.CAIS_SQLADMIN_URL ? process.env.CAIS_SQLADMIN_URL : undefined;
  // Test hook (unpackaged app only): the BigQuery token is a fixed fake, and the REST address may be a local fake server.
  // The e2e never runs gcloud for BigQuery either.
  const accessToken: NonNullable<CredentialSources['getAccessToken']> = (account, sa, opts) =>
    e2e ? Promise.resolve('cais-test-access-token') : gcloud.getAccessToken(account, sa, opts);
  const cloudSqlCas = new CloudSqlCaProvider({
    dir: userData,
    seal,
    fetch: e2e && !sqlAdminUrl ? () => Promise.reject(new Error('offline under test')) : (url, init) => net.fetch(url, init),
    getAccessToken: accessToken,
    ...(sqlAdminUrl ? { baseUrl: sqlAdminUrl } : {}),
    log,
  });

  const sources: CredentialSources = {
    cloudSqlCas,
    getPassword: (id) => store.getPassword(id),
    getToken: (account, sa) => gcloud.getToken(account, sa),
    getAccessToken: accessToken,
  };
  configureDrivers({
    bigquery: {
      fetch: (input, init) => net.fetch(input as string, init as RequestInit),
      ...(!app.isPackaged && process.env.CAIS_BIGQUERY_URL ? { baseUrl: process.env.CAIS_BIGQUERY_URL } : {}),
    },
  });
  // an environment changed outside the Cais may point at someone else's host or project: no credential goes there
  const resolveParams = async (environment: Environment, origin: 'person' | 'agent') => {
    store.requireTrusted(environment.id);
    return connectParamsFor(environment, environment.defaultDatabase, { getCredential: (id) => store.getCredential(id), sources, origin });
  };

  const sessions = new SessionManager({
    getEnvironment: (id) => store.getEnvironment(id),
    resolveConnectParams: (environment) => resolveParams(environment, 'person'),
    getDriver,
    getDialect,
    estimateEnabled: () => settings.estimateAsYouType,
    emit: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(CHANNELS.eventSessionState, state);
    },
    now: () => Date.now(),
    scheduler: realScheduler,
    // fixed at 30 minutes; the test hook only exists outside the packaged app
    ...(testIdleMs() !== undefined ? { idleMs: testIdleMs() } : {}),
    trail: {
      append: ({ environment, database, ...line }) => {
        trail.append({
          actor: 'person',
          environment: slugOf(environment),
          environmentId: environment.id,
          production: environment.production,
          ...(database ? { database } : {}),
          ...line,
        });
      },
    },
  });

  // --- agent access: socket, broker, trail. Nothing listens until the person turns it on. ---
  let lastNotified = 0;
  const audit = {
    append: (entry: AuditEntry) => trail.append({ ...entry, actor: entry.actor ?? 'agent' }),
    healthy: () => trail.healthyForAgents(),
  };
  const broker = new AgentBroker({
    now: () => Date.now(),
    scheduler: realScheduler,
    newId: () => `req_${randomBytes(6).toString('hex')}`,
    catalog: { projects: () => store.projects(), environments: () => store.environments() },
    scripts: {
      list: () => scripts.list(),
      get: (id) => scripts.get(id),
      save: (input, by) => scripts.save(input, by),
    },
    executor: new AgentSessions({
      getDriver,
      resolveConnectParams: (environment) => resolveParams(environment, 'agent'),
      getCredential: (id) => store.getCredential(id),
    }),
    audit,
    getDialect,
    onChange: () => pushAgents(),
    onNewPending: (view) => {
      if (e2e) return; // no system notifications while testing
      // at most one notification (and one Dock bounce) every 30 s; later ones are folded into a count
      const now = Date.now();
      if (now - lastNotified < 30_000) return;
      lastNotified = now;
      const waiting = broker.snapshot().pending.length;
      const texts = m().native.notification;
      const note = new Notification({
        title: texts.title,
        body:
          waiting > 1
            ? texts.pendingMany({ count: waiting })
            : view.status === 'awaiting_commit'
              ? texts.awaitingCommit({ environment: view.environmentLabel })
              : view.status === 'failed'
                ? texts.commitUncertain({ environment: view.environmentLabel })
                : texts.pendingOne({ mode: view.mode === 'write' ? 'write' : 'read', environment: view.environmentLabel }),
      });
      note.on('click', () => {
        if (!mainWindow) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      });
      note.show();
      if (isMac) app.dock?.bounce('informational');
      else if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) mainWindow.flashFrame(true);
    },
    onScriptsChanged: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(CHANNELS.eventScriptsChanged);
    },
  });
  const server = new AgentServer({
    broker,
    socketPath: socketPathFor({
      userData,
      platform: process.platform,
      uid: process.getuid?.() ?? 0,
      username: userInfo().username,
      tmpdir: tmpdir(),
      runtimeDir: process.env.XDG_RUNTIME_DIR,
      // CAIS_SOCKET only counts in an unpackaged app (the test hook); the packaged app ignores it
      ...(!app.isPackaged && process.env.CAIS_SOCKET ? { override: process.env.CAIS_SOCKET } : {}),
    }),
    endpointPath: join(userData, 'agent-endpoint.json'),
    platform: process.platform,
    pid: process.pid,
    appVersion: app.getVersion(),
  });
  const access = new AgentAccess({ settings, broker, server, onChange: () => pushAgents() });
  function pushAgents(): void {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(CHANNELS.eventAgents, access.snapshot());
  }
  await access.init();

  const requestQuit = (): boolean => {
    const pending = sessions.pendingTransactions();
    if (pending.length === 0) return false;
    quitRequested = true;
    mainWindow?.webContents.send(CHANNELS.eventResolveTransactions, pending);
    return true;
  };

  // The version check is the one request that is not to a database or BigQuery: on demand only (the About window).
  // Test hook (unpackaged app only): CAIS_RELEASES_URL points it at a local fake. The e2e never reaches GitHub:
  // without the hook the check fails at once, which the window shows as "could not check".
  const releasesUrl = !app.isPackaged && process.env.CAIS_RELEASES_URL ? process.env.CAIS_RELEASES_URL : undefined;
  const releases = new ReleaseChecker({
    version: app.getVersion(),
    fetch:
      e2e && !releasesUrl
        ? () => Promise.reject(new Error('offline under test'))
        : (url, init) => net.fetch(url, init),
    ...(releasesUrl ? { url: releasesUrl } : {}),
    log,
  });

  registerIpc({
    store,
    tabs,
    scripts,
    settings,
    agents: { access, broker },
    gcloud,
    // the e2e never runs gcloud: the registry offers a fixed account
    ...(e2e ? { listGcloudAccounts: async () => [{ account: 'ana@exemplo.com', status: 'ACTIVE' }] } : {}),
    getAccessToken: sources.getAccessToken,
    cloudSqlCas,
    sessions,
    isMainWindow: (contents) => mainWindow !== null && contents === mainWindow.webContents,
    afterSessionClose: () => {
      if (quitRequested && sessions.pendingTransactions().length === 0) {
        allowQuit = true;
        app.quit();
      }
    },
    onQuitCancelled: () => {
      quitRequested = false;
    },
    trail,
    recordConfig: (detail, env) => recordConfig(detail, env),
    about: {
      info: () => ({
        version: app.getVersion(),
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        node: process.versions.node,
        system: `${process.platform} ${process.arch}`,
        repository: REPOSITORY_URL,
      }),
      releases,
      // looked up on `shell` at call time, so a test can replace it
      openExternal: (url) => shell.openExternal(url),
    },
  });

  // Quitting: first the person's open transactions (a dialog), then the agents' (pending requests expire,
  // open transactions roll back, the socket goes away), then the connections. Bounded, so quitting never hangs.
  let cleanedUp = false;
  app.on('before-quit', (event) => {
    if (cleanedUp) return;
    if (!allowQuit && requestQuit()) {
      event.preventDefault();
      return;
    }
    allowQuit = true;
    event.preventDefault();
    const finish = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      trail.stop();
      app.quit();
    };
    const bound = setTimeout(finish, 4000);
    void Promise.allSettled([access.shutdown(), sessions.closeAll()]).then(() => {
      clearTimeout(bound);
      finish();
    });
  });

  buildMenu();
  mainWindow = createWindow();
}

app.on('window-all-closed', () => app.quit());
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && !allowQuit) void bootstrapWindowOnly();
});

function bootstrapWindowOnly(): void {
  mainWindow = createWindow();
}

void app.whenReady().then(async () => {
  if (!gotLock) return;
  // the locale comes first: the menu, dialogs and the window's argument depend on it
  initMainLocale();
  log({ kind: 'app-start', version: app.getVersion(), platform: process.platform, arch: process.arch, electron: process.versions.electron });
  nativeTheme.themeSource = 'system';
  // development only: the packaged app takes its Dock icon from the bundle
  if (isMac && !app.isPackaged) app.dock?.setIcon(iconPath);
  try {
    await bootstrap();
  } catch (error) {
    // never end up without a window and without an explanation
    dialog.showErrorBox(m().native.startupFailed, error instanceof Error ? error.message : String(error));
    allowQuit = true;
    app.quit();
  }
});
