// Electron main process: window, app:// protocol, permissions, IPC and the smoke-test harness.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, powerSaveBlocker, protocol, session, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { IPC, type AppInfo, type DjClockReply, type SmokeReport } from '../shared/ipc.ts';
import { APP_ORIGIN, APP_SCHEME, mimeType, resolveAppFile, SECURITY_HEADERS, START_URL } from './app-files.ts';
import { djNowNanos, parsePartyMode, PartyService } from './party.ts';
import { listenAsSpeaker } from './smoke-speaker.ts';

app.setName('projX DJ Set');

const smokeTest = process.argv.includes('--smoke-test');
const rendererRoot = join(__dirname, 'renderer');

protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);
if (smokeTest) {
  if (process.argv.includes('--expect-packaged') && !app.isPackaged) {
    console.error('smoke test: expected the standalone app bundle');
    app.exit(2);
  }
  // The smoke test starts audio without a user gesture.
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
}

const party = new PartyService({
  hostName: 'DJ',
  // Smoke tests must not open a port on the network.
  lanBindAddress: smokeTest ? '127.0.0.1' : '0.0.0.0',
  plannerWorker: join(__dirname, 'planner-worker.cjs'),
});

function serveAppProtocol(): void {
  protocol.handle(APP_SCHEME, async (request) => {
    const file = resolveAppFile(rendererRoot, request.url);
    if (!file) {
      return new Response('Not found', { status: 404 });
    }
    try {
      const body = await readFile(file);
      return new Response(body, { headers: { 'content-type': mimeType(file), ...SECURITY_HEADERS } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

function restrictPermissions(): void {
  const ses = session.defaultSession;
  // Only the bundled UI may use the microphone/line inputs; video and everything else is denied.
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const trusted = details.requestingUrl.startsWith(`${APP_ORIGIN}/`);
    const audioOnly = 'mediaTypes' in details && (details.mediaTypes ?? []).every((type) => type === 'audio');
    callback(trusted && permission === 'media' && audioOnly);
  });
  ses.setPermissionCheckHandler((_contents, permission, requestingOrigin) => {
    return permission === 'media' && requestingOrigin === APP_ORIGIN;
  });
}

function assertTrustedSender(event: IpcMainInvokeEvent | Electron.IpcMainEvent): void {
  const url = event.senderFrame?.url ?? '';
  if (!url.startsWith(`${APP_ORIGIN}/`)) {
    throw new Error(`IPC from untrusted frame ${url}`);
  }
}

function registerIpc(): void {
  ipcMain.handle(IPC.clockProbe, (event): DjClockReply => {
    const hostReceive = djNowNanos();
    assertTrustedSender(event);
    return { hostReceive, hostSend: djNowNanos() };
  });
  ipcMain.handle(IPC.appInfo, (event): AppInfo => {
    assertTrustedSender(event);
    return {
      version: app.getVersion(),
      platform: process.platform,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      smokeTest,
    };
  });
  ipcMain.handle(IPC.partyStart, (event, mode: unknown) => {
    assertTrustedSender(event);
    return party.start(parsePartyMode(mode));
  });
  ipcMain.handle(IPC.partyStop, (event) => {
    assertTrustedSender(event);
    return party.stop();
  });
  ipcMain.handle(IPC.partyStatus, (event) => {
    assertTrustedSender(event);
    return party.status;
  });
  ipcMain.handle(IPC.programStream, (event, hostPeerId: unknown, firstSequence: unknown, opusHead: unknown, paLatencyNanos: unknown) => {
    assertTrustedSender(event);
    return party.announceProgramStream(hostPeerId, firstSequence, opusHead, paLatencyNanos);
  });
  ipcMain.on(IPC.programFrame, (event, hostPeerId: unknown, datagram: unknown) => {
    assertTrustedSender(event);
    party.sendProgramFrame(hostPeerId, datagram);
  });
  party.onStatus((status) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(IPC.partyStatusChanged, status);
    }
  });
}

/**
 * While a party is live the laptop must neither sleep nor dim: macOS App Nap and display sleep would
 * throttle the clock replies and the audio callbacks the speakers depend on.
 */
function keepAwakeWhileLive(): void {
  let blocker: number | null = null;
  party.onStatus((status) => {
    const live = status.state === 'live' || status.state === 'starting';
    if (live && blocker === null) {
      blocker = powerSaveBlocker.start('prevent-display-sleep');
    } else if (!live && blocker !== null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
  });
}

/** The application menu: the platform's standard items, without Electron's default Help links. */
function installMenu(): void {
  const mac = process.platform === 'darwin';
  const view: MenuItemConstructorOptions[] = [
    { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
    // Developer tools only outside a packaged app.
    ...(app.isPackaged ? [] : [{ type: 'separator' } as const, { role: 'toggleDevTools' } as const]),
  ];
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: 'appMenu' } as const] : [{ label: '&File', submenu: [{ role: 'quit' }] } as MenuItemConstructorOptions]),
    { role: 'editMenu' },
    { label: 'View', submenu: view },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Closing the window stops the party for every phone. While one is live, ask first; the default
 * button keeps the music playing.
 */
function confirmCloseWhileLive(window: BrowserWindow): void {
  let confirmed = false;
  let asking = false;
  window.on('close', (event) => {
    const { state, peers } = party.status;
    if (confirmed || (state !== 'live' && state !== 'starting')) return;
    event.preventDefault();
    if (asking) return;
    asking = true;
    const speakers = peers.filter((peer) => peer.role === 'speaker').length;
    void dialog.showMessageBox(window, {
      type: 'warning',
      buttons: ['Keep the party going', 'Stop the party and quit'],
      defaultId: 0,
      cancelId: 0,
      message: 'The party is live',
      detail: `${speakers} ${speakers === 1 ? 'speaker is' : 'speakers are'} connected. Quitting stops the party for everyone.`,
    }).then(({ response }) => {
      asking = false;
      if (response !== 1) return;
      confirmed = true;
      void party.stop().finally(() => window.close());
    });
  });
}

function registerSmokeHarness(window: BrowserWindow): void {
  const timeout = setTimeout(() => {
    console.error('smoke test: no report within 30 s');
    app.exit(2);
  }, 30_000);
  window.webContents.on('console-message', (event) => {
    console.log(`[renderer:${event.level}] ${event.message}`);
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    console.error(`smoke test: renderer gone (${details.reason})`);
    app.exit(3);
  });
  ipcMain.handle(IPC.smokeListen, (event, frames: number) => {
    assertTrustedSender(event);
    return listenAsSpeaker(party.status.joinUrls[0]!, party.status.sessionCode!, frames);
  });
  ipcMain.on(IPC.smokeReport, (event, report: SmokeReport) => {
    assertTrustedSender(event);
    clearTimeout(timeout);
    for (const line of report.details) {
      console.log(`smoke: ${line}`);
    }
    console.log(report.ok ? 'smoke test passed' : 'smoke test FAILED');
    void party.stop().finally(() => app.exit(report.ok ? 0 : 1));
  });
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#050507',
    title: 'projX DJ Set',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (smokeTest) {
    registerSmokeHarness(window);
  } else {
    confirmCloseWhileLive(window);
    window.once('ready-to-show', () => window.show());
  }
  void window.loadURL(START_URL);
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${APP_ORIGIN}/`)) {
      event.preventDefault();
    }
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.on('window-all-closed', () => {
  void party.stop().finally(() => app.quit());
});

void app.whenReady().then(() => {
  serveAppProtocol();
  restrictPermissions();
  registerIpc();
  installMenu();
  keepAwakeWhileLive();
  createWindow();
});
