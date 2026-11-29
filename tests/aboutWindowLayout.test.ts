import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string) => readFileSync(path.join(ROOT_DIR, relative), 'utf8');

test('About Heyroq opens as a centered window on mobile, like Settings and Profile', () => {
  const about = read('src/components/Common/AboutHeyroqModal.tsx');

  // Centered with a small inset on mobile, same as the shared AppWindow "full" layout.
  assert.ok(
    about.includes('fixed inset-0 z-[65] flex items-center justify-center p-2.5 sm:p-4'),
    'About backdrop must center the window on all viewports',
  );
  assert.ok(!about.includes('items-end'), 'About must not anchor to the bottom like a sheet');

  // All corners rounded on mobile; desktop keeps 28px and the 440px width.
  assert.ok(about.includes('rounded-[24px] sm:rounded-[28px]'));
  assert.ok(!about.includes('rounded-t-[28px]'));
  assert.ok(about.includes('sm:max-w-[440px]'));
});

test('About Heyroq has no decorative, nonfunctional drag handle', () => {
  const about = read('src/components/Common/AboutHeyroqModal.tsx');
  assert.ok(
    !about.includes('w-10 h-1') && !about.includes('h-1 w-10') &&
      !about.includes('w-9 h-1') && !about.includes('h-1 w-9'),
    'About must not render a pill bar that suggests swipe-to-dismiss',
  );
});
