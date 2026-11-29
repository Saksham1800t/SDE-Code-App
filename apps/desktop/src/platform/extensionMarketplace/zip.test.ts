import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildZip, extractZip, zipDirectory } from './zip';

describe('extension bundle zip', () => {
  let tmpDir: string;
  let target: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sde-code-zip-test-'));
    target = path.join(tmpDir, 'out');
    fs.mkdirSync(target);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips nested folders, binary data, empty files and non-ASCII names', () => {
    const source = path.join(tmpDir, 'source');
    fs.mkdirSync(path.join(source, 'dist', 'deep'), { recursive: true });
    const binary = Buffer.from(Array.from({ length: 100_000 }, (_, i) => (i * 7919) % 256));
    fs.writeFileSync(path.join(source, 'manifest.json'), '{"id":"demo"}');
    fs.writeFileSync(path.join(source, 'dist', 'deep', 'data.bin'), binary);
    fs.writeFileSync(path.join(source, 'dist', 'empty.js'), '');
    fs.writeFileSync(path.join(source, 'dist', 'café.txt'), 'é');

    extractZip(zipDirectory(source), target);

    expect(fs.readFileSync(path.join(target, 'manifest.json'), 'utf-8')).toBe('{"id":"demo"}');
    expect(fs.readFileSync(path.join(target, 'dist', 'deep', 'data.bin')).equals(binary)).toBe(true);
    expect(fs.readFileSync(path.join(target, 'dist', 'empty.js'), 'utf-8')).toBe('');
    expect(fs.readFileSync(path.join(target, 'dist', 'café.txt'), 'utf-8')).toBe('é');
  });

  it('accepts the "./" prefix other zip tools write', () => {
    extractZip(buildZip([{ name: './', data: Buffer.alloc(0) }, { name: './a/b.txt', data: Buffer.from('b') }]), target);
    expect(fs.readFileSync(path.join(target, 'a', 'b.txt'), 'utf-8')).toBe('b');
  });

  it('accepts Windows-style separators', () => {
    extractZip(buildZip([{ name: 'dist\\index.js', data: Buffer.from('x') }]), target);
    expect(fs.readFileSync(path.join(target, 'dist', 'index.js'), 'utf-8')).toBe('x');
  });

  it.each([
    '../escape.txt',
    'a/../../escape.txt',
    '/absolute.txt',
    'C:/drive.txt',
    'a\\..\\..\\escape.txt',
    '.. /escape.txt',
    'file.txt:stream',
  ])('refuses the unsafe name %s and writes nothing outside the target', (name) => {
    expect(() => extractZip(buildZip([{ name, data: Buffer.from('x') }]), target)).toThrow(/Unsafe file name/);
    expect(fs.readdirSync(tmpDir)).toEqual(['out']);
  });

  it('refuses something that is not a zip', () => {
    expect(() => extractZip(Buffer.from('./manifest.json'.padEnd(10240, '\0')), target)).toThrow(/Not a zip archive/);
    expect(() => extractZip(Buffer.alloc(0), target)).toThrow(/Not a zip archive/);
  });

  it('refuses a file whose contents were altered', () => {
    const zip = buildZip([{ name: 'a.txt', data: Buffer.from('hello hello hello') }]);
    const directoryAt = zip.readUInt32LE(zip.length - 22 + 16);
    zip.writeUInt32LE(0, directoryAt + 16); // the recorded checksum
    expect(() => extractZip(zip, target)).toThrow(/Damaged file/);
  });

  it('refuses an entry that inflates past the size it claims', () => {
    const zip = buildZip([{ name: 'big.txt', data: Buffer.alloc(1_000_000) }]);
    const directoryAt = zip.readUInt32LE(zip.length - 22 + 16);
    zip.writeUInt32LE(10, directoryAt + 24); // the recorded unpacked size
    expect(() => extractZip(zip, target)).toThrow();
    expect(fs.existsSync(path.join(target, 'big.txt'))).toBe(false);
  });
});
