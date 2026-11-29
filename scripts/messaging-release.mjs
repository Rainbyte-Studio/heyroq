/**
 * Operator tool for the staged direct messaging release (docs/MESSAGING_RELEASE.md).
 *
 * Commands (DRY RUN by default; --apply also requires --confirm-project=rainbyte-studio):
 *   status                      Read messagingControl/v1 (read-only, always allowed).
 *   testers <uid,uid,...>       Set messagingControl/v1.testerUids; keeps enabled as it is.
 *   testers --clear             Remove the tester list.
 *   enable | disable            Set messagingControl/v1.enabled (the kill switch for sending).
 *   grant-admin <uid>           Add the admin custom claim, keeping existing claims.
 *
 * Requires Firebase Admin application credentials, GOOGLE_CLOUD_PROJECT=rainbyte-studio and
 * FIRESTORE_DATABASE_ID set to the named Heyroq database. Never run from CI. Prints no emails.
 */
import { pathToFileURL } from 'node:url';

export const EXPECTED_PROJECT_ID = 'rainbyte-studio';
export const EXPECTED_DATABASE_ID = 'ai-studio-heyroq-1fe92aa9-dbc6-4461-813f-e3a63d7e92a3';
const UID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TESTERS = 50;

/** Parses argv (without node and script) into a validated command. Throws on misuse. */
export function parseCommand(argv, env = {}) {
  const apply = argv.includes('--apply');
  const positional = argv.filter(arg => !arg.startsWith('--'));
  const [command, value] = positional;
  if (env.FIRESTORE_DATABASE_ID !== EXPECTED_DATABASE_ID) {
    throw new Error('Refusing: FIRESTORE_DATABASE_ID must match the exact Heyroq named database.');
  }
  const project = env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT;
  if (project !== EXPECTED_PROJECT_ID) throw new Error('Refusing: set GOOGLE_CLOUD_PROJECT=rainbyte-studio.');
  if (apply && !argv.includes('--confirm-project=' + EXPECTED_PROJECT_ID)) {
    throw new Error('Applying changes requires --confirm-project=rainbyte-studio.');
  }
  switch (command) {
    case 'status':
      if (apply) throw new Error('status is read-only.');
      return { command, apply: false };
    case 'enable':
    case 'disable':
      return { command, apply, enabled: command === 'enable' };
    case 'testers': {
      if (argv.includes('--clear')) return { command, apply, testerUids: null };
      const uids = [...new Set(String(value ?? '').split(',').map(uid => uid.trim()).filter(Boolean))];
      if (uids.length < 2) throw new Error('testers needs at least two comma-separated uids (or --clear).');
      if (uids.length > MAX_TESTERS) throw new Error(`testers accepts at most ${MAX_TESTERS} uids.`);
      if (!uids.every(uid => UID.test(uid))) throw new Error('testers contains an invalid uid.');
      return { command, apply, testerUids: uids };
    }
    case 'grant-admin':
      if (!UID.test(String(value ?? ''))) throw new Error('grant-admin needs one valid uid.');
      return { command, apply, uid: value };
    default:
      throw new Error('Unknown command. Use status, testers, enable, disable or grant-admin.');
  }
}

/** The messagingControl/v1 update a command makes (merge write), or null for read-only commands. */
export function controlUpdate(parsed, FieldValue) {
  if (parsed.command === 'enable' || parsed.command === 'disable') return { enabled: parsed.enabled };
  if (parsed.command === 'testers') {
    return { testerUids: parsed.testerUids === null ? FieldValue.delete() : parsed.testerUids };
  }
  return null;
}

export function describeControl(data) {
  const testers = Array.isArray(data?.testerUids) ? data.testerUids : [];
  return {
    exists: Boolean(data),
    enabled: data?.enabled === true,
    testerCount: testers.length,
    testerUids: testers,
    sending: data?.enabled === true ? 'everyone' : testers.length >= 2 ? 'testers only' : 'nobody',
  };
}

async function main() {
  const parsed = parseCommand(process.argv.slice(2), process.env);
  const mode = parsed.apply ? 'apply' : 'dry-run';
  const { initializeApp } = await import('firebase-admin/app');
  const { getFirestore, FieldValue } = await import('firebase-admin/firestore');
  initializeApp({ projectId: EXPECTED_PROJECT_ID });
  const db = getFirestore(EXPECTED_DATABASE_ID);
  const control = db.doc('messagingControl/v1');

  if (parsed.command === 'grant-admin') {
    const { getAuth } = await import('firebase-admin/auth');
    const user = await getAuth().getUser(parsed.uid);
    const claims = { ...(user.customClaims ?? {}) };
    const already = claims.admin === true;
    console.log(JSON.stringify({ mode, command: 'grant-admin', uid: parsed.uid, alreadyAdmin: already,
      existingClaimKeys: Object.keys(claims) }));
    if (parsed.apply && !already) {
      await getAuth().setCustomUserClaims(parsed.uid, { ...claims, admin: true });
      console.log(JSON.stringify({ applied: true, note: 'The user must sign out and in again (or refresh the ID token).' }));
    }
    return;
  }

  const before = describeControl((await control.get()).data());
  const update = controlUpdate(parsed, FieldValue);
  console.log(JSON.stringify({ mode, command: parsed.command, before }));
  if (!update) return;
  if (parsed.command === 'testers' && parsed.testerUids) {
    const users = await db.getAll(...parsed.testerUids.map(uid => db.doc('users/' + uid)));
    const missing = users.filter(user => !user.exists).map(user => user.id);
    if (missing.length) throw new Error('No users/{uid} profile for: ' + missing.join(', '));
  }
  console.log(JSON.stringify({ mode, change: parsed.command === 'testers' && parsed.testerUids === null
    ? { testerUids: 'deleted' } : update }));
  if (!parsed.apply) return;
  await control.set(update, { merge: true });
  console.log(JSON.stringify({ applied: true, after: describeControl((await control.get()).data()) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
