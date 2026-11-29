// Direct messaging (Phase 1) end to end against local emulators, with the
// build flag on: two signed-in users, the real messagingV1 callable, the navbar
// badge, the Messages window on desktop and mobile, block and report.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { chromium } from 'playwright';
import { build, preview } from 'vite';

const projectId = 'demo-heyroq';
const databaseId = 'ai-studio-heyroq-1fe92aa9-dbc6-4461-813f-e3a63d7e92a3';
const hosts = {
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
};
assert.equal(process.env.GCLOUD_PROJECT, projectId);
for (const [key, address] of Object.entries(hosts)) assert.equal(process.env[key], address, key);

const db = getFirestore(initializeApp({ projectId }), databaseId);
const origin = 'http://127.0.0.1:4174';
const allowed = new Set([origin, 'http://127.0.0.1:5001', ...Object.values(hosts).map(host => 'http://' + host)]);
const unexpected = new Set();
const outDir = await mkdtemp(joinPath(tmpdir(), 'heyroq-messaging-'));
let browser;
let server;

async function eventually(check, message) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await check()) return;
    await delay(250);
  }
  assert.fail(message);
}

try {
  await db.doc('progressionMaintenance/writers').set({ schemaVersion: 1, mode: 'running', generation: 'progressionV11', progressionStartsAtMs: 1 });
  await db.doc('messagingControl/v1').set({ enabled: true });
  const previous = process.env.VITE_MESSAGING_ENABLED;
  process.env.VITE_MESSAGING_ENABLED = 'true';
  try {
    await build({ mode: 'browser-emulator', logLevel: 'warn', build: { outDir, rollupOptions: { input: 'tests/browser/index.html' } } });
  } finally {
    if (previous === undefined) delete process.env.VITE_MESSAGING_ENABLED;
    else process.env.VITE_MESSAGING_ENABLED = previous;
  }
  server = await preview({ mode: 'browser-emulator', build: { outDir }, preview: { host: '127.0.0.1', port: 4174, strictPort: true } });
  browser = await chromium.launch({
    executablePath: process.env.HEYROQ_CHROMIUM_EXECUTABLE,
    args: ['--proxy-server=http://127.0.0.1:1', '--disable-background-networking', '--disable-quic'],
  });

  async function userPage(displayName, viewport) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport });
    await context.routeWebSocket(/.*/, async socket => {
      unexpected.add(new URL(socket.url()).origin);
      await socket.close();
    });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (allowed.has(url.origin)) return route.continue();
      if (url.origin === 'https://www.google.com' && url.pathname === '/images/cleardot.gif') return route.abort('blockedbyclient');
      unexpected.add(url.origin + url.pathname);
      return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    await page.goto(origin + '/tests/browser/index.html');
    await page.waitForFunction(() => Boolean(window.heyroqTest));
    const uid = await page.evaluate(id => window.heyroqTest.signUp(id + '@example.test', id), randomUUID());
    const username = displayName.toLowerCase().replace(/\W+/g, '_');
    await db.doc('users/' + uid).set({ uid, displayName, username, usernameLower: username, followersCount: 1, followingCount: 1 });
    return { context, page, uid };
  }

  const alice = await userPage('Alice Explorer', { width: 1280, height: 800 });
  const bob = await userPage('Bob Explorer', { width: 390, height: 844 });
  const now = Timestamp.now();
  await db.batch()
    .set(db.doc(`users/${alice.uid}/following/${bob.uid}`), { targetUserId: bob.uid, createdAt: now })
    .set(db.doc(`users/${bob.uid}/followers/${alice.uid}`), { followerId: alice.uid, createdAt: now })
    .set(db.doc(`users/${bob.uid}/following/${alice.uid}`), { targetUserId: alice.uid, createdAt: now })
    .set(db.doc(`users/${alice.uid}/followers/${bob.uid}`), { followerId: bob.uid, createdAt: now })
    .commit();

  // Bob starts the conversation through the real callable.
  const first = await bob.page.evaluate(uid => window.heyroqTest.sendMessage(uid, 'Hello from Bob'), alice.uid);
  assert.equal(first.duplicate, false);

  // Alice (desktop): badge, list, conversation, read, reply.
  await alice.page.evaluate(() => window.heyroqTest.mountSearchApp());
  const aliceButton = alice.page.locator('#nav-messages-btn');
  await alice.page.getByRole('button', { name: 'Messages, 1 unread' }).waitFor();
  await aliceButton.click();
  const aliceWindow = alice.page.getByRole('dialog', { name: 'Messages' });
  await aliceWindow.getByRole('button', { name: 'Bob Explorer, 1 unread' }).click();
  const aliceLog = aliceWindow.getByRole('log', { name: 'Messages with Bob Explorer' });
  await aliceLog.getByText('Hello from Bob', { exact: true }).waitFor();
  await alice.page.locator('#nav-messages-btn[aria-label="Messages"]').waitFor({ state: 'attached' });
  const aliceComposer = aliceWindow.getByRole('textbox', { name: 'Message Bob Explorer' });
  await eventually(() => aliceComposer.evaluate(element => element === document.activeElement), 'Composer was not focused');
  await aliceComposer.fill('Hi Bob!\nHow are you?');
  await aliceComposer.press('Enter');
  await aliceLog.getByText(/Hi Bob!\s+How are you\?/).waitFor();
  assert.equal(await aliceComposer.inputValue(), '');
  // Both conversation panes are visible side by side on desktop.
  assert.ok(await aliceWindow.getByRole('navigation', { name: 'Conversations' }).isVisible());

  // Bob (mobile): badge, list view, conversation view with back button.
  await bob.page.evaluate(() => window.heyroqTest.mountSearchApp());
  await bob.page.getByRole('button', { name: 'Messages, 1 unread' }).waitFor();
  await bob.page.locator('#nav-messages-btn').click();
  const bobWindow = bob.page.getByRole('dialog', { name: 'Messages' });
  await bobWindow.getByRole('button', { name: 'Alice Explorer, 1 unread' }).click();
  assert.equal(await bobWindow.getByRole('navigation', { name: 'Conversations' }).isVisible(), false);
  const bobLog = bobWindow.getByRole('log', { name: 'Messages with Alice Explorer' });
  await bobLog.getByText(/Hi Bob!\s+How are you\?/).waitFor();
  const box = await bobWindow.boundingBox();
  assert.ok(box && box.width <= 390 && box.x >= 0, 'Messages window fits the mobile viewport');
  await bobWindow.getByRole('button', { name: 'Back to conversations' }).click();
  await bobWindow.getByRole('navigation', { name: 'Conversations' }).waitFor();
  await bobWindow.getByRole('button', { name: 'Alice Explorer' }).click();

  // Alice reports Bob's message: ids only reach the report.
  await aliceLog.getByText('Hello from Bob', { exact: true }).hover();
  await aliceLog.getByRole('button', { name: 'Report message' }).click();
  const reportDialog = aliceWindow.getByRole('dialog', { name: 'Report message' });
  await reportDialog.getByRole('radio', { name: 'Spam' }).check();
  await reportDialog.getByRole('button', { name: 'Report' }).click();
  await aliceWindow.getByText('Thanks. The message was reported for review.').waitFor();
  const reports = await db.collection('reports').where('reporterId', '==', alice.uid).get();
  assert.equal(reports.size, 1);
  assert.equal(reports.docs[0].get('targetType'), 'message');
  assert.equal(reports.docs[0].get('targetUserId'), bob.uid);
  assert.ok(!JSON.stringify(reports.docs[0].data()).includes('Hello from Bob'));

  // Bob blocks Alice: his composer is replaced, Alice's send is refused.
  await bobWindow.getByRole('button', { name: 'Conversation options' }).click();
  await bobWindow.getByRole('menuitem', { name: 'Block Alice Explorer' }).click();
  await bobWindow.getByText('You blocked Alice Explorer. They can’t message you.').waitFor();
  await bobWindow.getByText('You can’t message this person.').waitFor();
  await aliceComposer.fill('Are you there?');
  await aliceWindow.getByRole('button', { name: 'Send message' }).click();
  await aliceWindow.getByRole('alert').getByText('You can’t message this person.').waitFor();
  await aliceLog.getByRole('button', { name: 'Not sent. Retry' }).waitFor();

  // Escape closes the window and returns focus to the navbar button.
  await alice.page.keyboard.press('Escape');
  await aliceWindow.waitFor({ state: 'hidden' });
  await eventually(() => aliceButton.evaluate(button => button === document.activeElement), 'Focus did not return to Messages');

  const stored = await db.collectionGroup('messages').get();
  assert.ok(stored.docs.some(doc => doc.get('text') === 'Hi Bob!\nHow are you?' && doc.get('senderId') === alice.uid));
  assert.ok(!stored.docs.some(doc => doc.get('text') === 'Are you there?'));
  assert.deepEqual([...unexpected], [], 'Unexpected browser network origins');
  console.log('Messaging browser passed: badge, desktop and mobile Messages window, send, read, report, block.');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.httpServer.close(resolve));
  await db.terminate();
  await rm(outDir, { recursive: true, force: true });
}
