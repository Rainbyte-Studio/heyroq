import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(path.join(ROOT_DIR, 'src/context/AuthContext.tsx'), 'utf8');

// Regression for the intermittent "Your profile could not be loaded" right after
// profile setup: the transaction had committed, but a cache read still saw no profile.
test('completeProfile re-reads the new profile from the server', () => {
  assert.match(source, /fromServer \? getDocFromServer\(userDocRef\) : getDoc\(userDocRef\)/);
  assert.match(source, /finishSignIn\(current, true\)/);
});

test('the profile listener loads a profile that appears after it attached', () => {
  assert.match(source, /snap\.exists\(\) && loadedProfileUid\.current !== currentUser\.uid/);
  assert.match(source, /loadedProfileUid\.current = uid;\s*setProfile\(loadedProfile\)/);
});

test('repeating profile creation for an existing profile is a no-op, not a username conflict', () => {
  const service = readFileSync(path.join(ROOT_DIR, 'src/services/usernameService.ts'), 'utf8');
  const early = service.indexOf('if (creating && current.exists()) return;');
  const reservationCheck = service.lastIndexOf('await checkReservation(reservation');
  assert.ok(early > 0 && early < reservationCheck);
});
