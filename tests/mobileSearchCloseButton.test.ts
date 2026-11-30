import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const navbar = readFileSync(path.join(ROOT_DIR, 'src/components/Navigation/Navbar.tsx'), 'utf8');

test('the mobile search close control uses the canonical CloseButton', () => {
  const panel = navbar.slice(navbar.indexOf('id="mobile-search-panel"'), navbar.indexOf('id="mobile-search-results"'));
  assert.ok(panel.length > 0, 'mobile search panel not found');
  assert.match(panel, /<CloseButton\s+id="close-mobile-search-btn"\s+ariaLabel="Close search"\s+onClick=\{closeMobileSearch\}/);
  // No bespoke pill-styled close button inside the panel any more.
  assert.ok(!/aria-label="Close search"/.test(panel));
  assert.ok(!/liquid-glass-pill[^"]*h-11 w-11/.test(panel));
});
