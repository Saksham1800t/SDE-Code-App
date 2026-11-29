import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ExtensionMarketplaceService } from './extensionMarketplaceService';
import { FakeLogService } from '../log';
import { extractZip, zipDirectory } from './zip';

// Builds a real zip containing whatever files are passed in — real fs, no mocking, matching this
// codebase's established test convention. The one deliberate exception is `fetch`, stubbed
// per-test below, since that's a genuine network boundary.
function buildRealZip(tmpDir: string, files: Record<string, string>): Buffer {
  const sourceDir = path.join(tmpDir, 'zip-source-' + Math.random().toString(36).slice(2));
  fs.mkdirSync(sourceDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(sourceDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }
  return zipDirectory(sourceDir);
}

function stubDownload(bytes: Buffer) {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  })));
}

describe('ExtensionMarketplaceService (real fs, real temp dir, real zips, no mocking except fetch)', () => {
  let tmpDir: string;
  let extensionsDir: string;
  let log: FakeLogService;
  let service: ExtensionMarketplaceService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-code-ext-marketplace-test-'));
    extensionsDir = path.join(tmpDir, 'extensions');
    log = new FakeLogService();
    service = new ExtensionMarketplaceService(log);
    service.initialize(extensionsDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  describe('downloadAndInstall', () => {
    it('extracts a real zip and returns the real manifest.json', async () => {
      const manifest = { id: 'demo.ext', name: 'Demo', version: '1.0.0', publisher: 'Self', provides: ['snippets'] };
      stubDownload(buildRealZip(tmpDir, { 'manifest.json': JSON.stringify(manifest) }));

      const result = await service.downloadAndInstall('http://fake/download', 'demo.ext', '1.0.0');

      expect(result).toEqual(manifest);
      expect(fs.existsSync(path.join(extensionsDir, 'demo.ext', 'manifest.json'))).toBe(true);
    });

    it('throws and cleans up the target directory on a non-ok response', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));

      await expect(service.downloadAndInstall('http://fake/download', 'missing.ext', '1.0.0')).rejects.toThrow(/HTTP Status 404/);
      expect(fs.existsSync(path.join(extensionsDir, 'missing.ext'))).toBe(false);
      expect(log.errors.length).toBeGreaterThan(0);
    });

    it('throws when the zip has no manifest.json', async () => {
      stubDownload(buildRealZip(tmpDir, { 'readme.txt': 'no manifest here' }));

      await expect(service.downloadAndInstall('http://fake/download', 'no-manifest.ext', '1.0.0')).rejects.toThrow(/manifest\.json is missing/);
    });

    it.each(['..', '.', '../x', 'a/b', 'a\\b', 'trailing.', ''])('refuses the unsafe id "%s" without touching any folder', async (id) => {
      const bystander = path.join(tmpDir, 'settings.db');
      fs.writeFileSync(bystander, 'keep me');
      fs.mkdirSync(path.join(extensionsDir, 'other.ext'), { recursive: true });
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      await expect(service.downloadAndInstall('http://fake/download', id, '1.0.0')).rejects.toThrow(/Invalid extension id/);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(bystander)).toBe(true);
      expect(fs.existsSync(path.join(extensionsDir, 'other.ext'))).toBe(true);
    });

    describe('updating an installed extension', () => {
      const installed = () => path.join(extensionsDir, 'demo.ext');
      const manifest = (version: string) => JSON.stringify({ id: 'demo.ext', name: 'Demo', version, publisher: 'Self' });

      beforeEach(async () => {
        stubDownload(buildRealZip(tmpDir, { 'manifest.json': manifest('1.0.0'), 'old-only.txt': 'v1' }));
        await service.downloadAndInstall('http://fake/download', 'demo.ext', '1.0.0');
      });

      it('replaces the whole folder and leaves no working files', async () => {
        stubDownload(buildRealZip(tmpDir, { 'manifest.json': manifest('2.0.0') }));

        await service.downloadAndInstall('http://fake/download', 'demo.ext', '2.0.0');

        expect(fs.readFileSync(path.join(installed(), 'manifest.json'), 'utf-8')).toBe(manifest('2.0.0'));
        expect(fs.existsSync(path.join(installed(), 'old-only.txt'))).toBe(false);
        expect(fs.readdirSync(path.join(extensionsDir, '.install'))).toEqual([]);
      });

      it.each([
        ['the download fails', () => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })))],
        ['the connection drops', () => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }))],
        ['the package is not a zip', () => stubDownload(Buffer.from('not a zip at all'))],
        ['the package has no manifest', () => stubDownload(buildRealZip(tmpDir, { 'x.txt': 'x' }))],
        ['the manifest is broken', () => stubDownload(buildRealZip(tmpDir, { 'manifest.json': '{' }))],
      ])('keeps the installed version when %s', async (_why, breakDownload) => {
        breakDownload();

        await expect(service.downloadAndInstall('http://fake/download', 'demo.ext', '2.0.0')).rejects.toThrow();

        expect(fs.readFileSync(path.join(installed(), 'manifest.json'), 'utf-8')).toBe(manifest('1.0.0'));
        expect(fs.existsSync(path.join(installed(), 'old-only.txt'))).toBe(true);
        expect(fs.readdirSync(path.join(extensionsDir, '.install'))).toEqual([]);
      });
    });
  });

  describe('scaffoldAndPublish', () => {
    it('publishes a theme extension and returns the server response', async () => {
      const serverResponse = { message: 'ok', extension: { id: 'theme.custom', name: 'Custom', version: '1.0.0', publisher: 'Self' } };
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => serverResponse })));

      const result = await service.scaffoldAndPublish({
        id: 'theme.custom',
        name: 'Custom',
        version: '1.0.0',
        publisher: 'Self',
        templateConfig: {
          templateType: 'theme',
          themeColors: {
            bgPrimary: '#000', bgSecondary: '#111', textPrimary: '#fff', textSecondary: '#ccc',
            accentCyan: '#0ff', accentGlow: 'rgba(0,255,255,0.2)', borderColor: '#333',
          },
        },
        token: 'fake-token',
      });

      expect(result).toEqual(serverResponse);
      // scaffoldAndPublish cleans up its temp dir/zip in a finally block —
      // confirm no leftover temp-publish dir or zip survives the call.
      expect(fs.readdirSync(extensionsDir)).toEqual([]);
    });

    it('publishes a snippets extension, writing contributes.snippets and the real snippet body into the bundle', async () => {
      let capturedBody: Buffer | null = null;
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
        capturedBody = Buffer.from(init.body);
        return { ok: true, json: async () => ({ message: 'ok', extension: { id: 'snippets.py', name: 'Py', version: '1.0.0', publisher: 'Self' } }) };
      }));

      await service.scaffoldAndPublish({
        id: 'snippets.py',
        name: 'Py',
        version: '1.0.0',
        publisher: 'Self',
        provides: ['snippets'],
        templateConfig: { templateType: 'snippets', languageId: 'python', snippetsBody: { Print: { prefix: 'print', body: 'print($1)' } } },
        token: 'fake-token',
      });

      expect(capturedBody).not.toBeNull();
      const body = capturedBody as unknown as Buffer;
      const header = 'name="bundle"; filename="bundle.zip"\r\nContent-Type: application/zip\r\n\r\n';
      const start = body.indexOf(header) + header.length;
      expect(start).toBeGreaterThan(header.length);
      const unpacked = path.join(tmpDir, 'uploaded');
      extractZip(body.subarray(start, body.lastIndexOf('\r\n--')), unpacked);

      expect(JSON.parse(fs.readFileSync(path.join(unpacked, 'manifest.json'), 'utf-8')).id).toBe('snippets.py');
      expect(JSON.parse(fs.readFileSync(path.join(unpacked, 'snippets', 'python.json'), 'utf-8'))).toHaveProperty('Print');
      expect(fs.existsSync(path.join(unpacked, 'dist', 'index.js'))).toBe(true);
    });

    it('propagates the server error message and still cleans up on a non-ok response', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({ message: 'Version already published.' }) })));

      await expect(service.scaffoldAndPublish({
        id: 'theme.dup', name: 'Dup', version: '1.0.0', publisher: 'Self', token: 'fake-token',
      })).rejects.toThrow(/Version already published/);

      expect(fs.existsSync(path.join(extensionsDir, 'temp-publish'))).toBe(false);
    });
  });
});
