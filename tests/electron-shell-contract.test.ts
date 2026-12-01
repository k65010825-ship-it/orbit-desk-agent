import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const projectRoot = resolve(import.meta.dirname, '..');
const mainSource = readFileSync(
  resolve(projectRoot, 'electron/src/main/index.ts'),
  'utf8',
);
const preloadSource = readFileSync(
  resolve(projectRoot, 'electron/src/preload/index.ts'),
  'utf8',
);
const builderConfig = readFileSync(
  resolve(projectRoot, 'electron/electron-builder.yml'),
  'utf8',
);

describe('Electron Desktop Shell contract', () => {
  it('keeps privileged capabilities in Main and exposes a narrow Preload bridge', () => {
    expect(mainSource).toContain('contextIsolation: true');
    expect(mainSource).toContain('nodeIntegration: false');
    expect(mainSource).toContain('sandbox: true');
    expect(mainSource).toContain("ipcMain.handle('desktop:open-external'");
    expect(preloadSource).toContain('contextBridge.exposeInMainWorld');
    expect(preloadSource).not.toContain('fs');
    expect(preloadSource).not.toContain('child_process');
    expect(preloadSource).not.toContain('require(');
  });

  it('enforces external link, navigation origin, and credential boundaries', () => {
    expect(mainSource).toContain('setWindowOpenHandler');
    expect(mainSource).toContain("return { action: 'deny' }");
    expect(mainSource).toContain("window.webContents.on('will-navigate'");
    expect(mainSource).toContain('isAllowedRendererUrl');
    expect(mainSource).toContain("['http:', 'https:', 'mailto:']");
    expect(mainSource).toContain('External URLs must not contain credentials');
    expect(mainSource).toContain('must not contain credentials');
  });

  it('keeps native macOS titlebar clearance, resize bounds, and edit shortcuts', () => {
    expect(mainSource).toContain('minWidth: 960');
    expect(mainSource).toContain('minHeight: 640');
    expect(mainSource).not.toContain("titleBarStyle: 'hidden'");
    expect(mainSource).not.toContain("titleBarStyle: 'hiddenInset'");
    expect(mainSource).toContain("{ role: 'editMenu' as const }");
    expect(mainSource).toContain('app.requestSingleInstanceLock()');
  });

  it('aligns desktop sidebar shortcut and legacy deep-link restoration', () => {
    const appLayout = readFileSync(
      resolve(projectRoot, 'web/src/components/layout/AppLayout.tsx'),
      'utf8',
    );
    const quickBot = readFileSync(
      resolve(projectRoot, 'web/src/components/agents/QuickBotDialog.tsx'),
      'utf8',
    );
    const loginPage = readFileSync(
      resolve(projectRoot, 'web/src/pages/LoginPage.tsx'),
      'utf8',
    );
    const chatPage = readFileSync(
      resolve(projectRoot, 'web/src/pages/ChatPage.tsx'),
      'utf8',
    );

    expect(appLayout).toContain('SHELL_DESKTOP_MEDIA_QUERY');
    expect(quickBot).toContain('SHELL_DESKTOP_MEDIA_QUERY');
    expect(quickBot).not.toContain('(min-width: 1101px)');
    expect(loginPage).toContain('const fallback = desktop ?');
    expect(chatPage).toContain("searchParams.get('group')");
  });

  it('keeps packaging focused on the desktop shell', () => {
    expect(builderConfig).toContain('productName: OrbitDesk');
    expect(builderConfig).toContain('appId: cc.miniclaw.desktop');
    expect(mainSource).toContain(
      "path.join(app.getPath('appData'), 'Miniclaw')",
    );
    expect(mainSource).toContain('process.env.MINICLAW_SERVER_URL');
    expect(mainSource).toContain('process.env.MINICLAW_RENDERER_URL');
    expect(builderConfig).toContain('icon: assets/miniclaw-icon.png');
    expect(builderConfig).toContain('icon: assets/miniclaw.icns');
    expect(builderConfig).toContain('assets/**/*');
    expect(builderConfig).toContain('dist/**/*');
    expect(builderConfig).toContain('extraMetadata:');
  });
});
