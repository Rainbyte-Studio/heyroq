import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

test('index.html links the favicon set, apple-touch icon and web manifest', () => {
  const html = readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  for (const href of [
    '/favicon.ico',
    '/favicon.svg',
    '/icons/icon-32.png',
    '/icons/icon-16.png',
    '/apple-touch-icon.png',
    '/site.webmanifest',
  ]) {
    assert.ok(html.includes(`href="${href}"`), `index.html must link ${href}`);
    assert.ok(existsSync(path.join(PUBLIC_DIR, href.slice(1))), `public${href} must exist`);
  }
  assert.ok(html.includes('rel="apple-touch-icon"'));
  assert.ok(html.includes('rel="manifest"'));
});

test('favicon.svg is the orange app icon (cream mark on Solaris Orange)', () => {
  const svg = readFileSync(path.join(PUBLIC_DIR, 'favicon.svg'), 'utf8');
  assert.ok(svg.includes('fill="#E87924"'));
  assert.ok(svg.includes('fill="#FAF9F6"'));
  assert.equal(svg.includes('<text'), false);
});

test('web manifest icons exist and include a maskable icon', () => {
  const manifest = JSON.parse(readFileSync(path.join(PUBLIC_DIR, 'site.webmanifest'), 'utf8'));
  assert.equal(manifest.name, 'Heyroq');
  assert.ok(manifest.icons.some((icon: { purpose?: string }) => icon.purpose === 'maskable'));
  for (const icon of manifest.icons) {
    assert.ok(existsSync(path.join(PUBLIC_DIR, icon.src.slice(1))), `missing ${icon.src}`);
  }
});

test('apple-touch-icon is a 180x180 PNG', () => {
  const buf = readFileSync(path.join(PUBLIC_DIR, 'apple-touch-icon.png'));
  assert.equal(buf.subarray(1, 4).toString('ascii'), 'PNG');
  assert.equal(buf.readUInt32BE(16), 180);
  assert.equal(buf.readUInt32BE(20), 180);
});
