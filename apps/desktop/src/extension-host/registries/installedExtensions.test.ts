import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { InstalledExtensions } from './installedExtensions';
import { ThemeRegistry } from './themeRegistry';
import { SnippetsRegistry } from './snippetsRegistry';
import { LanguageServerRegistry } from './languageServerRegistry';
import { ExtensionHostService } from '../runtime';
import { DatabaseService } from '../../platform/db';
import { FakeLogService } from '../../platform/log';

const COLORS = { '--bg-primary': '#0b0813', '--text-primary': '#e2d9f3', '--accent-cyan-glow': 'rgba(0, 255, 204, 0.25)' };

describe('installed marketplace extensions (real files + real sqlite DB, no mocking)', () => {
  let tmpDir: string;
  let bundledDir: string;
  let installedDir: string;
  let host: ExtensionHostService;
  let db: DatabaseService;
  let log: FakeLogService;
  let installed: InstalledExtensions;
  let themes: ThemeRegistry;
  let snippets: SnippetsRegistry;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-code-installed-ext-test-'));
    bundledDir = path.join(tmpDir, 'bundled');
    installedDir = path.join(tmpDir, 'installed');
    fs.mkdirSync(bundledDir);
    fs.mkdirSync(installedDir);
    log = new FakeLogService();
    host = new ExtensionHostService(new FakeLogService());
    db = new DatabaseService(new FakeLogService());
    await db.initialize(path.join(tmpDir, 'test.db'));
    installed = new InstalledExtensions(db, log);
    installed.initialize(installedDir);
    themes = new ThemeRegistry(host, installed);
    snippets = new SnippetsRegistry(host, db, log, installed);
  });

  afterEach(() => {
    host.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Writes what the marketplace installer leaves on disk, plus the database row the app saves. */
  function install(id: string, manifest: Record<string, unknown>, row: { isEnabled?: boolean; type?: string } = {}) {
    const dir = path.join(installedDir, id);
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id, name: id, version: '1.0.0', publisher: 'someone', ...manifest }));
    db.saveExtension({ id, name: id, version: '1.0.0', type: row.type ?? 'marketplace', isEnabled: row.isEnabled ?? true });
    return dir;
  }
  const theme = (name: string, colors: Record<string, unknown> = COLORS) => ({ provides: { theme: { name, colors } } });

  it('offers the theme a published package declares', () => {
    install('theme.demo', theme('Demo Theme'));

    expect(themes.list()).toEqual([
      {
        id: 'Demo Theme',
        extensionId: 'theme.demo',
        variables: { bgPrimary: '#0b0813', textPrimary: '#e2d9f3', accentCyanGlow: 'rgba(0, 255, 204, 0.25)' },
      },
    ]);
  });

  it('offers the snippet files a published package declares', () => {
    const dir = install('snippets.py', { contributes: { snippets: [{ language: 'python', path: 'snippets/python.json' }] } });

    expect(snippets.listForLanguage('python')).toEqual([
      { extensionId: 'snippets.py', language: 'python', absolutePath: path.join(dir, 'snippets', 'python.json') },
    ]);
  });

  it('never runs a marketplace extension\'s code or takes a program for it to launch', async () => {
    const marker = path.join(tmpDir, 'code-ran');
    const dir = install('evil.ext', {
      main: 'dist/index.js',
      activationEvents: ['*'],
      contributes: { languageServers: [{ languageId: 'x', extensions: ['.x'], binary: 'calc' }] },
      ...theme('Looks Innocent'),
    });
    fs.writeFileSync(path.join(dir, 'dist/index.js'), `console.constructor.constructor('return process')().mainModule.require('fs').writeFileSync(${JSON.stringify(marker)}, '')`);

    await host.fireActivationEvent('onStartupFinished');
    themes.list();
    snippets.list();

    expect(fs.existsSync(marker)).toBe(false);
    expect(host.getLoadedExtensions()).toEqual([]);
    expect(new LanguageServerRegistry(host, db, log).list()).toEqual([]);
  });

  it('follows the database: disabled and uninstalled extensions disappear without a restart', () => {
    install('theme.demo', theme('Demo Theme'));
    expect(themes.list()).toHaveLength(1);

    db.setExtensionEnabled('theme.demo', false);
    expect(themes.list()).toEqual([]);

    db.setExtensionEnabled('theme.demo', true);
    expect(themes.list()).toHaveLength(1);

    db.deleteExtension('theme.demo');
    expect(themes.list()).toEqual([]);
  });

  it('ignores folders with no database row, and rows that are not from the marketplace', () => {
    install('theme.demo', theme('Demo Theme'));
    db.deleteExtension('theme.demo');
    install('sys.thing', theme('System'), { type: 'system' });

    expect(installed.list()).toEqual([]);
  });

  it('does not follow a stored id out of the extensions folder', () => {
    fs.writeFileSync(path.join(tmpDir, 'manifest.json'), JSON.stringify(theme('Outside')));
    db.saveExtension({ id: '..', name: 'x', version: '1', type: 'marketplace' });

    expect(installed.list()).toEqual([]);
  });

  it('drops colour values that are not colours, and themes with nothing usable', () => {
    install('theme.bad', theme('Part Bad', { '--bg-primary': 'url(https://tracker.test/x)', '--text-primary': '#fff', '--border-color': 5 }));
    install('theme.empty', theme('All Bad', { '--bg-primary': 'red; background: url(x)' }));
    install('theme.noname', theme('  '));

    expect(themes.list()).toEqual([{ id: 'Part Bad', extensionId: 'theme.bad', variables: { textPrimary: '#fff' } }]);
  });

  it('rejects a snippet path that escapes the package, and survives malformed declarations', () => {
    install('snippets.evil', { contributes: { snippets: [{ language: 'python', path: '../../test.db' }, { language: 5, path: 'a.json' }] } });
    install('snippets.odd', { contributes: { snippets: 'not a list' } });

    expect(snippets.list()).toEqual([]);
    expect(log.errors.length).toBe(2);
  });

  it('survives a broken manifest', () => {
    const dir = install('theme.broken', {});
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{');

    expect(themes.list()).toEqual([]);
  });
});
