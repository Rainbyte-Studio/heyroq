import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { deleteObject, getMetadata, ref, uploadBytes } from 'firebase/storage';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { backfill } from '../scripts/backfill-pin-public-access.mjs';
import { collection, collectionGroup, deleteDoc, doc, getDoc, getDocs, orderBy, query, where, serverTimestamp, setDoc, updateDoc, writeBatch } from 'firebase/firestore';

import { makePinImageTransitionRules, makePinImageTransitionStorageRules } from '../scripts/pin-image-transition-rules.mjs';

const projectId = 'demo-heyroq-counter-rules';
let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync('firestore.rules', 'utf8') },
    ...(process.env.FIREBASE_STORAGE_EMULATOR_HOST ? { storage: { rules: readFileSync('storage.rules', 'utf8') } } : {}),
  });
});
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), 'usernameRegistryState/v1'), { ready: true });
    // Existing suites exercise profile rules with sign-ups open; the private beta
    // suite below switches the mode explicitly.
    await setDoc(doc(context.firestore(), 'platformSettings/signup'), { mode: 'open' });
  });
});
after(async () => { if (env) await env.cleanup(); });

const profile = (overrides = {}) => ({
  uid: 'alice', username: 'alice', displayName: 'Alice',
  followersCount: 0, followingCount: 0, pinsCount: 0, role: 'user',
  createdAt: '2026-01-01T00:00:00.000Z', ...overrides,
});
const createProfile = (client, data) => writeBatch(client)
  .set(doc(client, 'usernames', data.username), { uid: data.uid })
  .set(doc(client, 'users', data.uid), { ...data, usernameLower: data.username })
  .commit();

const pin = (overrides = {}) => ({
  userId: 'alice', title: 'A real place', latitude: 37.98, longitude: 23.73,
  visibility: 'public', status: 'published', publicAccess: true,
  category: 'Other', createdAt: new Date().toISOString(),
  likeCount: 0, commentCount: 0, ...overrides,
});
const alice = () => env.authenticatedContext('alice').firestore();
const bob = () => env.authenticatedContext('bob').firestore();
const seedAlice = async () => env.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'users/alice'), profile());
});

it('isolates engagement settings, counters and raw projections', async () => {
  await seedAlice();
  const paths = ['notifications/example', 'activityV1/example', 'notificationCommands/example'];
  const counter = 'users/alice/notificationState/inbox';
  const settings = 'users/alice/notificationPreferences/settings';
  await env.withSecurityRulesDisabled(async context => {
    const admin = context.firestore();
    await Promise.all(paths.map(path => setDoc(doc(admin, 'users/alice/' + path), { actorId: 'alice' })));
    await setDoc(doc(admin, counter), { unread: 2 });
  });
  const admin = env.authenticatedContext('staff', { admin: true }).firestore();
  for (const client of [alice(), bob(), admin]) {
    for (const path of paths) {
      const ref = doc(client, 'users/alice/' + path);
      await assertFails(getDoc(ref));
      await assertFails(setDoc(ref, { title: 'forged' }));
      await assertFails(deleteDoc(ref));
    }
    await assertFails(updateDoc(doc(client, counter), { unread: 0 }));
  }
  await assertSucceeds(getDoc(doc(alice(), counter)));
  await assertFails(getDoc(doc(bob(), counter)));
  await assertSucceeds(setDoc(doc(alice(), settings), { shareActivity: true, likes: false }));
  await assertSucceeds(getDoc(doc(alice(), settings)));
  await assertFails(getDoc(doc(bob(), settings)));
  await assertFails(setDoc(doc(bob(), settings), { likes: true }));
  await assertFails(updateDoc(doc(alice(), settings), { likes: 'false' }));
  await assertFails(updateDoc(doc(alice(), settings), { channels: { push: true } }));
  await env.withSecurityRulesDisabled(context =>
    setDoc(doc(context.firestore(), 'accountDeletionLocks/alice'), { status: 'deleting' }));
  await assertFails(getDoc(doc(alice(), counter)));
  await assertFails(getDoc(doc(alice(), settings)));
});

it('protects pin coordinates and related documents at the database boundary', async () => {
  await seedAlice();
  const pub = 'pins/visible';
  await env.withSecurityRulesDisabled(async context => {
    const admin = context.firestore();
    await setDoc(doc(admin, 'users/bob'), profile({ uid: 'bob', displayName: 'Bob' }));
    await setDoc(doc(admin, pub), pin());
    for (const [id, fields] of Object.entries({
      private: { visibility: 'private', publicAccess: false },
      draft: { status: 'draft', publicAccess: false },
      deleted: { isDeleted: true, publicAccess: false },
      archived: { status: 'archived', publicAccess: false },
    })) {
      await setDoc(doc(admin, 'pins/' + id), pin(fields));
      await setDoc(doc(admin, 'pins/' + id + '/comments/old'), { userId: 'alice', text: 'Restricted fixture' });
      await setDoc(doc(admin, 'pins/' + id + '/likes/alice'), { userId: 'alice' });
    }
    await setDoc(doc(admin, 'pins/ambiguous'), { userId: 'alice', latitude: 37, longitude: 23 });
  });
  const guest = env.unauthenticatedContext().firestore();
  for (const client of [guest, bob()]) {
    assert.equal((await assertSucceeds(getDoc(doc(client, pub)))).exists(), true);
    for (const id of ['private', 'draft', 'deleted', 'archived', 'ambiguous']) {
      await assertFails(getDoc(doc(client, 'pins/' + id)));
      await assertFails(getDoc(doc(client, 'pins/' + id + '/comments/old')));
      await assertFails(getDoc(doc(client, 'pins/' + id + '/likes/alice')));
    }
    await assertFails(getDocs(collection(client, 'pins')));
    assert.deepEqual((await assertSucceeds(getDocs(query(collection(client, 'pins'),
      where('publicAccess', '==', true), where('visibility', '==', 'public'),
      where('status', '==', 'published'))))).docs.map(record => record.id), ['visible']);
  }
  const owner = alice();
  for (const id of ['private', 'draft', 'ambiguous']) assert.equal((await assertSucceeds(getDoc(doc(owner, 'pins/' + id)))).exists(), true);
  const scoped = await assertSucceeds(getDocs(query(collection(owner, 'pins'), where('userId', '==', 'alice'))));
  assert.equal(scoped.size, 6);
  await assertFails(updateDoc(doc(bob(), 'pins/draft'), { publicAccess: true, status: 'published' }));
  await assertFails(updateDoc(doc(owner, 'pins/draft'), { publicAccess: true }));
  await assertFails(updateDoc(doc(owner, 'pins/ambiguous'), { publicAccess: true, visibility: 'public', status: 'published' }));
  await assertFails(updateDoc(doc(owner, pub), { userId: 'bob' }));
  await assertSucceeds(updateDoc(doc(owner, pub), { visibility: 'private', publicAccess: false }));
  await assertFails(getDoc(doc(guest, pub)));
  await assertSucceeds(deleteDoc(doc(owner, pub)));
  assert.equal((await assertSucceeds(getDoc(doc(guest, pub)))).exists(), false);

  const draft = doc(owner, 'pins/approved-draft');
  await assertSucceeds(writeBatch(owner)
    .set(draft, pin({ status: 'draft', publicAccess: false, publishReceipt: true }))
    .set(doc(owner, 'users/alice/pinPublishReceipts/approved-draft'), { publishedAt: serverTimestamp() }).commit());
  await assertFails(getDoc(doc(guest, draft.path)));
  await assertSucceeds(updateDoc(draft, { status: 'published', publicAccess: true }));
  assert.equal((await assertSucceeds(getDoc(doc(guest, draft.path)))).exists(), true);
  await assertFails(setDoc(doc(owner, 'pins/attached-to-draft'), pin({ status: 'draft', publicAccess: false,
    imageUrls: ['https://example.test/bearer-image'] })));
  await env.withSecurityRulesDisabled(context => setDoc(doc(context.firestore(), 'pins/previously-shared-image'),
    pin({ imageUrls: ['https://example.test/bearer-image'] })));
  await assertFails(updateDoc(doc(owner, 'pins/previously-shared-image'), { visibility: 'private', publicAccess: false }));
});

it('backfills only a verified same-commit publication and remains safe to rerun', async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
  const app = initializeApp({ projectId }, 'pin-visibility-migration-test');
  const admin = getFirestore(app);
  try {
    const { visibility, status, publicAccess, ...legacy } = pin({ publishReceipt: true });
    await admin.batch()
      .create(admin.doc('pins/verified'), legacy)
      .create(admin.doc('users/alice/pinPublishReceipts/verified'), { publishedAt: FieldValue.serverTimestamp() })
      .create(admin.doc('pins/uncertain'), legacy)
      .create(admin.doc('pins/restricted'), { ...legacy, visibility: 'private' })
      .create(admin.doc('users/alice/pinPublishReceipts/restricted'), { publishedAt: FieldValue.serverTimestamp() })
      .commit();
    assert.equal((await backfill(admin)).confirmedPublic, 1);
    assert.equal((await admin.doc('pins/verified').get()).get('publicAccess'), undefined);
    assert.equal((await backfill(admin, { apply: true })).confirmedPublic, 1);
    assert.equal((await backfill(admin, { apply: true })).confirmedPublic, 0);
    assert.equal((await admin.doc('pins/verified').get()).get('publicAccess'), true);
    assert.equal((await admin.doc('pins/restricted').get()).get('publicAccess'), undefined);
    assert.equal((await admin.doc('pins/uncertain').get()).get('publicAccess'), undefined);
  } finally {
    await admin.terminate();
    await deleteApp(app);
  }
});

it('accepts replies to existing top-level comments on the same pin and keeps their parent immutable', async () => {
  await seedAlice();
  await env.withSecurityRulesDisabled(async context => {
    const admin = context.firestore();
    await setDoc(doc(admin, 'users/bob'), profile({ uid: 'bob', username: 'bob', displayName: 'Bob' }));
    await setDoc(doc(admin, 'pins/replies'), pin());
    await setDoc(doc(admin, 'pins/replies/comments/parent'), { userId: 'alice', text: 'Parent comment' });
    await setDoc(doc(admin, 'pins/other/comments/other'), { userId: 'alice', text: 'Different pin' });
  });
  const client = bob();
  const comment = { userId: 'bob', userName: 'Bob', userAvatar: '', text: 'Reply', createdAt: serverTimestamp() };
  const ref = id => doc(client, 'pins/replies/comments/' + id);
  await assertSucceeds(setDoc(ref('reply'), { ...comment, parentCommentId: 'parent' }));
  await assertFails(setDoc(ref('nested'), { ...comment, parentCommentId: 'reply' }));
  await assertFails(setDoc(ref('missing'), { ...comment, parentCommentId: 'other' }));
  await assertFails(updateDoc(ref('reply'), { parentCommentId: 'other' }));
});

it('only server SDKs can write progression and receipts, including for admin clients', async () => {
  await seedAlice();
  const admin = env.authenticatedContext('staff', { admin: true }).firestore();
  const receiptPath = 'users/alice/xpEvents/geo_v1:country:GR';
  const activeReceipt = 'progressionV11/alice/xpEvents/geo_v1:country:GR';
  const paths = [receiptPath, 'users/alice/progression/summary', 'users/alice/achievements/local_explorer',
    activeReceipt, 'progressionV11/alice/state/summary', 'progressionV11/alice/achievements/local_explorer'];
  const evidence = { geographicReceipt: { schemaVersion: 2, cityId: '264371' }, xpEarned: 150 };
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), receiptPath), evidence);
    await setDoc(doc(context.firestore(), activeReceipt), evidence);
  });
  for (const client of [alice(), bob(), admin]) {
    for (const path of paths) {
      await assertFails(setDoc(doc(client, path), evidence));
    }
    await assertFails(deleteDoc(doc(client, receiptPath)));
    await assertFails(deleteDoc(doc(client, activeReceipt)));
  }
  await assertSucceeds(getDoc(doc(alice(), receiptPath)));
  await assertSucceeds(getDoc(doc(admin, receiptPath)));
  await assertFails(getDoc(doc(bob(), receiptPath)));
  await assertSucceeds(getDoc(doc(alice(), activeReceipt)));
  await assertSucceeds(getDoc(doc(admin, activeReceipt)));
  await assertFails(getDoc(doc(bob(), activeReceipt)));
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), 'progressionMaintenance/geography-v11-reset'), { generation: 'progressionV11' });
  });
  await assertFails(getDoc(doc(alice(), receiptPath)));
  await assertFails(getDoc(doc(admin, receiptPath)));
  await assertSucceeds(getDoc(doc(alice(), activeReceipt)));
});

it('follow and unfollow preserve both records in the same batch', async () => {
  await seedAlice();
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), 'users/bob'), profile({ uid: 'bob', username: 'bob' }));
  });
  const client = alice();
  const follower = doc(client, 'users/bob/followers/alice');
  const following = doc(client, 'users/alice/following/bob');
  const createdAt = '2026-01-01T00:00:00.000Z';
  const followerData = { followerId: 'alice', createdAt };
  const followingData = { targetUserId: 'bob', createdAt };

  await assertFails(setDoc(follower, followerData));
  await assertFails(setDoc(following, followingData));
  await assertSucceeds(writeBatch(client).set(follower, followerData).set(following, followingData).commit());
  await assertFails(deleteDoc(follower));
  await assertFails(deleteDoc(following));
  await assertSucceeds(writeBatch(client).delete(follower).delete(following).commit());
});

it('maintenance blocks client pin actions while keeping profiles readable', async () => {
  await seedAlice();
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await setDoc(doc(db, 'pins/frozen-pin'), pin());
    await setDoc(doc(db, 'progressionMaintenance/writers'), { mode: 'frozen' });
  });
  const client = alice();
  const existing = doc(client, 'pins/frozen-pin');
  await assertSucceeds(getDoc(doc(client, 'users/alice')));
  await assertFails(deleteDoc(existing));
  await assertFails(updateDoc(existing, { title: 'Paused edit' }));
  await assertFails(setDoc(doc(client, 'pins/frozen-pin/likes/alice'), { userId: 'alice' }));
});

describe('Firestore create-time server counter protection', () => {
  it('allows legitimate profile creation with zero counters', async () => {
    await assertSucceeds(createProfile(alice(), profile()));
  });
  it('allows profile creation with counters omitted', async () => {
    const { followersCount, followingCount, pinsCount, ...withoutCounters } = profile();
    await assertSucceeds(createProfile(alice(), withoutCounters));
  });
  for (const field of ['followersCount', 'followingCount', 'pinsCount']) {
    it(`rejects forged profile ${field}`, async () => {
      await assertFails(createProfile(alice(), profile({ [field]: 100000 })));
    });
  }
  it('rejects profile creation by a different user', async () => {
    await assertFails(createProfile(bob(), profile()));
  });
  it('allows legitimate pin creation with zero counters', async () => {
    await seedAlice();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'), pin()));
  });
  it('allows pin creation with counters omitted', async () => {
    await seedAlice();
    const { likeCount, commentCount, ...withoutCounters } = pin();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'), withoutCounters));
  });
  for (const field of ['likeCount', 'commentCount']) {
    it(`rejects forged pin ${field}`, async () => {
      await seedAlice();
      await assertFails(setDoc(doc(alice(), 'pins/spot1'), pin({ [field]: 100000 })));
    });
  }
  it('rejects pin creation by a different user', async () => {
    await seedAlice();
    await assertFails(setDoc(doc(bob(), 'pins/spot1'), pin()));
  });
  it('rejects client update of existing pin counters', async () => {
    await seedAlice();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'), pin()));
    await assertFails(updateDoc(doc(alice(), 'pins/spot1'), { likeCount: 100000 }));
  });
  it('rejects client update of existing profile counters', async () => {
    await assertSucceeds(createProfile(alice(), profile()));
    await assertFails(updateDoc(doc(alice(), 'users/alice'), { followersCount: 100000 }));
  });
});

describe('Username registry', () => {
  it('gates signup until the registry is active without blocking ordinary legacy edits', async () => {
    await env.withSecurityRulesDisabled(async context => {
      await deleteDoc(doc(context.firestore(), 'usernameRegistryState/v1'));
      await setDoc(doc(context.firestore(), 'users/alice'), profile());
    });
    const client = alice();
    await assertSucceeds(updateDoc(doc(client, 'users/alice'), { bio: 'Existing profile' }));
    await assertFails(createProfile(bob(), profile({ uid: 'bob', username: 'bobby' })));
    await assertFails(writeBatch(client)
      .set(doc(client, 'usernames/new_name'), { uid: 'alice' })
      .update(doc(client, 'users/alice'), { username: 'new_name', usernameLower: 'new_name' })
      .commit());
  });

  it('rejects a standalone claim, an unclaimed profile and a duplicate claim', async () => {
    await assertFails(setDoc(doc(alice(), 'usernames/alice'), { uid: 'alice' }));
    await assertFails(setDoc(doc(alice(), 'users/alice'), profile()));
    await assertSucceeds(createProfile(alice(), profile()));
    await assertFails(createProfile(bob(), profile({ uid: 'bob' })));
    await assertFails(updateDoc(doc(alice(), 'users/alice'), { username: 'another', usernameLower: 'another' }));
  });

  it('commits only one of two concurrent registrations for the same username', async () => {
    const results = await Promise.allSettled([
      createProfile(alice(), profile()),
      createProfile(bob(), profile({ uid: 'bob' })),
    ]);
    if (results.filter(result => result.status === 'fulfilled').length !== 1) {
      throw new Error('Exactly one registration should succeed.');
    }
  });

  it('commits an owner rename and releases the previous claim atomically', async () => {
    const client = alice();
    await assertSucceeds(createProfile(client, profile()));
    await assertSucceeds(writeBatch(client)
      .set(doc(client, 'usernames/new_name'), { uid: 'alice' })
      .update(doc(client, 'users/alice'), { username: 'new_name', usernameLower: 'new_name' })
      .delete(doc(client, 'usernames/alice'))
      .commit());
    await assertSucceeds(createProfile(bob(), profile({ uid: 'bob' })));
  });

  it('preserves legacy usernames and blocks claims of colliding legacy handles', async () => {
    await env.withSecurityRulesDisabled(async context => {
      const admin = context.firestore();
      await setDoc(doc(admin, 'users/alice'), profile({ username: 'LegacyName' }));
      await setDoc(doc(admin, 'usernames/legacyname'), { blocked: true });
    });
    await assertSucceeds(updateDoc(doc(alice(), 'users/alice'), { bio: 'A legacy profile' }));
    await assertFails(createProfile(bob(), profile({ uid: 'bob', username: 'legacyname' })));
  });
});

describe('Account deletion lock', () => {
  const lockAlice = async () => env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'accountDeletionLocks/alice'), { status: 'deleting' });
  });

  it('blocks new pins after account deletion is locked', async () => {
    await seedAlice();
    await lockAlice();
    await assertFails(setDoc(doc(alice(), 'pins/locked-pin'), pin()));
  });

  it('blocks profile recreation after account deletion is locked', async () => {
    await lockAlice();
    await assertFails(createProfile(alice(), profile()));
  });

  it('blocks forged client deletion locks', async () => {
    await assertFails(setDoc(doc(alice(), 'accountDeletionLocks/alice'), { status: 'deleting' }));
  });

  it('blocks likes while the author is locked', async () => {
    await seedAlice();
    await lockAlice();
    await assertFails(setDoc(doc(alice(), 'pins/spot1/likes/alice'), { userId: 'alice' }));
  });

  it('blocks comments while the author is locked', async () => {
    await seedAlice();
    await lockAlice();
    await assertFails(setDoc(doc(alice(), 'pins/spot1/comments/comment1'), {
      userId: 'alice', text: 'hello', createdAt: '2026-01-01T00:00:00.000Z',
    }));
  });
});

describe('Canonical comment identity', () => {
  it('rejects a forged author display name', async () => {
    await seedAlice();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'), pin()));
    await assertFails(setDoc(doc(alice(), 'pins/spot1/comments/forged'), {
      userId: 'alice', userName: 'Someone Else', userAvatar: '',
      text: 'Test', createdAt: serverTimestamp(),
    }));
  });
  it('accepts the authenticated profile display name', async () => {
    await seedAlice();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'), pin()));
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1/comments/real'), {
      userId: 'alice', userName: 'Alice', userAvatar: '',
      text: 'Test', createdAt: serverTimestamp(),
    }));
  });
});

describe('Public profile email privacy', () => {
  it('rejects email on creation', async () => {
    await assertFails(createProfile(alice(), profile({ email: 'alice@example.test' })));
  });
  it('rejects adding email to an existing profile', async () => {
    await assertSucceeds(createProfile(alice(), profile()));
    await assertFails(updateDoc(doc(alice(), 'users/alice'), { email: 'alice@example.test' }));
  });
});

describe('Admin cannot reintroduce public emails', () => {
  it('rejects admin adding email to an existing profile', async () => {
    await seedAlice();
    const adminDb = env.authenticatedContext('admin', { admin: true }).firestore();
    await assertFails(updateDoc(doc(adminDb, 'users/alice'), { email: 'alice@example.test' }));
  });
});

describe('Canonical pin author identity', () => {
  const seedAliceWithAvatar = async () => env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'users/alice'),
      profile({ avatarUrl: 'https://example.test/alice.png' }));
  });

  it('accepts the authenticated profile name and avatar', async () => {
    await seedAliceWithAvatar();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'),
      pin({ userName: 'Alice', userAvatar: 'https://example.test/alice.png' })));
  });
  it('rejects a forged author display name', async () => {
    await seedAliceWithAvatar();
    await assertFails(setDoc(doc(alice(), 'pins/spot1'),
      pin({ userName: 'Bob', userAvatar: 'https://example.test/alice.png' })));
  });
  it('rejects a forged author avatar', async () => {
    await seedAliceWithAvatar();
    await assertFails(setDoc(doc(alice(), 'pins/spot1'),
      pin({ userName: 'Alice', userAvatar: 'https://example.test/bob.png' })));
  });
  it('rejects changing an existing pin to another identity', async () => {
    await seedAliceWithAvatar();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'),
      pin({ userName: 'Alice', userAvatar: 'https://example.test/alice.png' })));
    await assertFails(updateDoc(doc(alice(), 'pins/spot1'), { userName: 'Bob' }));
  });
  it('allows refreshing a pin to the current profile identity', async () => {
    await seedAliceWithAvatar();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'),
      pin({ userName: 'Alice', userAvatar: 'https://example.test/alice.png' })));
    await env.withSecurityRulesDisabled(async (context) => {
      await updateDoc(doc(context.firestore(), 'users/alice'), { displayName: 'Alice R.' });
    });
    await assertSucceeds(updateDoc(doc(alice(), 'pins/spot1'), { userName: 'Alice R.' }));
  });
});

describe('Pin location is fixed after creation (no repeat city/country XP)', () => {
  const located = () => pin({
    city: 'Athens', countryCode: 'GR', countryName: 'Greece', locationName: 'Plaka',
    geohash: 'sw8zm',
  });
  const changes = {
    city: { city: 'Paris' },
    countryCode: { countryCode: 'FR' },
    countryName: { countryName: 'France' },
    country: { country: 'France' },
    locationName: { locationName: 'Montmartre' },
    latitude: { latitude: 48.85 },
    longitude: { longitude: 2.35 },
    geohash: { geohash: 'u09tv' },
  };
  for (const [field, change] of Object.entries(changes)) {
    it(`rejects owner change of ${field}`, async () => {
      await seedAlice();
      await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'), located()));
      await assertFails(updateDoc(doc(alice(), 'pins/spot1'), change));
    });
  }
  it('still allows owner edits to title and description', async () => {
    await seedAlice();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'), located()));
    await assertSucceeds(updateDoc(doc(alice(), 'pins/spot1'), {
      title: 'Better title', description: 'Updated description',
    }));
  });
  it('still allows admins to correct a pin location', async () => {
    await seedAlice();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'), located()));
    const adminDb = env.authenticatedContext('admin', { admin: true }).firestore();
    await assertSucceeds(updateDoc(doc(adminDb, 'pins/spot1'), { city: 'Piraeus' }));
  });
});

describe('Server geography verification receipts', () => {
  it('denies clients write access to pin verification receipts', async () => {
    await seedAlice();
    await assertFails(setDoc(doc(alice(), 'users/alice/geographyPins/spot1'), {
      verifiedAt: new Date(),
    }));
  });
});


const pinId = 'abcdefghij0123456789';
const anotherPinId = 'abcdefghij0123456790';
const incarnation = '00112233-4455-6677-8899-aabbccddeeff';
const imageUrl = 'https://firebasestorage.googleapis.com/v0/b/rainbyte-studio.firebasestorage.app/o/' +
  'pin-images-v2%2Falice%2F' + pinId + '%2F' + incarnation + '%2F' + incarnation +
  '?alt=media&token=' + incarnation;
const legacyUrl = 'https://firebasestorage.googleapis.com/v0/b/rainbyte-studio.firebasestorage.app/o/' +
  'pins%2Falice%2F123_' + incarnation + '_example.png?alt=media&token=' + incarnation;
const claim = { protocol: 'server-v1', pinId, userId: 'alice', images: [
  { uploadId: incarnation, generation: '123' },
], imageUrls: [imageUrl] };
const approvalPath = ['pinImageApprovals', incarnation];
const claimPath = ['pinImageClaims', incarnation];
const seedApproval = (overrides = {}) => env.withSecurityRulesDisabled(context =>
  setDoc(doc(context.firestore(), ...approvalPath), { claim, expiresAt: new Date(Date.now() + 60_000), ...overrides }));
const publish = (client, id = pinId, data = {}, submittedClaim = claim) => writeBatch(client)
  .set(doc(client, 'pins', id), pin({ imageIncarnation: incarnation, imageUrls: [imageUrl], ...data }))
  .set(doc(client, ...claimPath), submittedClaim)
  .commit();

it('accepts a bounded catalog declaration only at original photo publication', async () => {
  await seedAlice();
  await seedApproval();
  const client = alice();
  const selected = { countryCode: 'GR', cityId: '264371' };
  const target = doc(client, 'pins', pinId);
  const submit = geographySelection => writeBatch(client)
    .set(target, pin({ imageIncarnation: incarnation, imageUrls: [imageUrl], publishReceipt: true, geographySelection }))
    .set(doc(client, ...claimPath), claim)
    .set(doc(client, 'users/alice/pinPublishReceipts', pinId), { publishedAt: serverTimestamp() })
    .commit();

  await assertFails(setDoc(target, pin({ geographySelection: selected })));
  await assertFails(publish(client, pinId, { geographySelection: selected }));
  for (const value of [
    { ...selected, cityId: 'Athens' }, { ...selected, countryCode: 'GRC' },
    { ...selected, cityId: 264371 }, { ...selected, verified: true },
  ]) await assertFails(submit(value));
  await assertSucceeds(submit(selected));
  await assertFails(updateDoc(target, { geographySelection: { ...selected, cityId: '734077' } }));
  const admin = env.authenticatedContext('staff', { admin: true }).firestore();
  await assertFails(updateDoc(doc(admin, 'pins', pinId), { geographySelection: null }));
  await assertSucceeds(updateDoc(target, { title: 'Same place, better title' }));
});


it('consumes a server-verified claim once, only for the approved pin and exact URL list', async () => {
  await seedAlice();
  const client = alice();
  const pinRef = doc(client, 'pins', pinId);
  const claimRef = doc(client, ...claimPath);
  await assertFails(publish(client)); // A forged claim cannot bootstrap approval.
  await seedApproval();
  await assertFails(setDoc(pinRef, pin({ imageIncarnation: incarnation, imageUrls: [imageUrl] })));
  await assertFails(setDoc(claimRef, claim));
  await assertFails(publish(client, anotherPinId));
  await assertFails(publish(client, pinId, { imageUrls: [imageUrl, legacyUrl] }));
  await assertFails(publish(client, pinId, {}, { ...claim, images: [{ uploadId: incarnation, generation: '456' }] }));
  await assertFails(publish(bob(), pinId, { userId: 'bob' }));
  await assertSucceeds(publish(client));
  await assertFails(updateDoc(pinRef, { imageUrls: [] }));
  await assertFails(updateDoc(pinRef, { imageIncarnation: anotherPinId }));
  await assertFails(setDoc(doc(client, 'pins', anotherPinId), pin({ imageUrls: [imageUrl] })));
  await assertFails(updateDoc(claimRef, { images: [] }));
  await assertFails(deleteDoc(claimRef));
  await assertSucceeds(deleteDoc(pinRef));
  await assertFails(publish(client));
  await assertSucceeds(setDoc(pinRef, pin({ imageUrls: [] })));
});

it('keeps approvals, quotas, intents and receipts server-owned and denies expired publication', async () => {
  await seedAlice();
  const client = alice();
  const intentPath = ['pinImageUploadIntents', incarnation];
  for (const path of [approvalPath, intentPath, [...intentPath, 'receipts', incarnation],
    ['pinImageUploadQuotas', 'alice'], ['pinImageCleanupJobs', incarnation]]) {
    await assertFails(setDoc(doc(client, ...path), { userId: 'alice' }));
    await assertFails(getDoc(doc(client, ...path)));
  }
  await seedApproval({ expiresAt: new Date(Date.now() - 60_000) });
  await assertFails(publish(client));
  await seedApproval();
  await env.withSecurityRulesDisabled(context =>
    setDoc(doc(context.firestore(), 'pinImageCleanupJobs', incarnation), { status: 'pending' }));
  await assertFails(publish(client));
});

it('preserves existing legacy pin references while blocking new ones and arbitrary image URLs', async () => {
  await seedAlice();
  const client = alice();
  const existing = doc(client, 'pins', pinId);
  await env.withSecurityRulesDisabled(context =>
    setDoc(doc(context.firestore(), 'pins', pinId), pin({ imageUrls: [legacyUrl] })));
  await assertSucceeds(getDoc(existing));
  await assertSucceeds(updateDoc(existing, { title: 'Edited legacy pin' }));
  await assertFails(updateDoc(existing, { imageUrls: [imageUrl] }));
  await assertFails(setDoc(doc(client, 'pins', anotherPinId), pin({ imageUrls: [legacyUrl] })));
});

it('denies all client writes to legacy and managed Storage namespaces and preserves legacy reads',
  { skip: !process.env.FIREBASE_STORAGE_EMULATOR_HOST }, async () => {
    const paths = ['pins/alice/old.png', 'pin-images/alice/' + pinId + '/' + incarnation + '/' + incarnation,
      'pin-images-v2/alice/' + pinId + '/' + incarnation + '/' + incarnation];
    const bytes = new Uint8Array([1]);
    const metadata = { contentType: 'image/png', customMetadata: {
      protocol: 'server-v1', uploadedBy: 'alice', pinId, incarnation, uploadId: incarnation,
    } };
    for (const path of paths) {
      const own = ref(env.authenticatedContext('alice').storage(), path);
      const other = ref(env.authenticatedContext('bob').storage(), path);
      await assertFails(uploadBytes(own, bytes, metadata));
      await assertFails(uploadBytes(other, bytes, metadata));
      await env.withSecurityRulesDisabled(context => uploadBytes(ref(context.storage(), path), bytes, metadata));
      await assertFails(uploadBytes(own, bytes, metadata));
      await assertFails(deleteObject(own));
      const publicRef = ref(env.unauthenticatedContext().storage(), path);
      if (path.startsWith('pin-images-v2/')) await assertFails(getMetadata(publicRef));
      else await assertSucceeds(getMetadata(publicRef));
    }
  });

it('transitional rules accept published legacy filenames and keep managed publication claim-bound', async () => {
  const config = { projectId };
  const rules = readFileSync('firestore.rules', 'utf8').replaceAll('\r\n', '\n');
  const storageRules = process.env.FIREBASE_STORAGE_EMULATOR_HOST
    ? readFileSync('storage.rules', 'utf8').replaceAll('\r\n', '\n') : undefined;
  const transition = await initializeTestEnvironment({
    ...config, firestore: { rules: makePinImageTransitionRules(rules) },
    ...(storageRules ? { storage: { rules: makePinImageTransitionStorageRules(storageRules) } } : {}),
  });
  try {
    await seedAlice();
    await seedApproval();
    const client = transition.authenticatedContext('alice').firestore();
    const legacy = doc(client, 'pins', anotherPinId);
    for (const url of [imageUrl, legacyUrl.replace('%2Falice', '%2Fbob'), 'https://example.com/test.jpg']) {
      await assertFails(setDoc(legacy, pin({ imageUrls: [url] })));
      await assertFails(setDoc(legacy, pin({ imageUrls: [...Array(19).fill(legacyUrl), url] })));
    }
    const publishedClientUrls = Array.from({ length: 20 }, (_, index) =>
      legacyUrl.replace(`123_${incarnation}_example.png`, `123_photo_${index}.png`));
    await assertFails(setDoc(legacy, pin({ imageUrls: [...publishedClientUrls, legacyUrl] })));
    await assertFails(setDoc(legacy, pin({ imageUrls: [publishedClientUrls.slice(0, 2).join('#')] })));
    await assertFails(setDoc(legacy, pin({ imageUrls: [publishedClientUrls[0], 42] })));
    await assertFails(setDoc(legacy, pin({ imageUrls: [legacyUrl.replace('example.png', 'a'.repeat(1024) + '.png')] })));
    await assertSucceeds(setDoc(doc(client, 'pins', 'publishedClientPin01'), pin({ imageUrls: publishedClientUrls })));
    await assertSucceeds(setDoc(legacy, pin({ imageUrls: [...publishedClientUrls.slice(0, 19), legacyUrl] })));
    await assertSucceeds(publish(client));
    await assertFails(updateDoc(legacy, { imageUrls: [imageUrl] }));
    if (storageRules) {
      const legacyPath = 'pins/alice/123_photo_19.png';
      const ownerStorage = transition.authenticatedContext('alice').storage();
      const legacyObject = ref(ownerStorage, legacyPath);
      const bytes = new Uint8Array([1]);
      const metadata = { contentType: 'image/png' };
      await assertFails(uploadBytes(ref(transition.authenticatedContext('bob').storage(), legacyPath), bytes, metadata));
      await assertSucceeds(uploadBytes(legacyObject, bytes, metadata));
      await assertFails(uploadBytes(legacyObject, bytes, metadata));
      await assertFails(deleteObject(legacyObject));
      await assertFails(uploadBytes(ref(ownerStorage, 'pin-images-v2/alice/' + pinId + '/' + incarnation + '/' + incarnation),
        bytes, metadata));
    }
  } finally {
    await transition.cleanup();
    const restored = await initializeTestEnvironment({
      ...config, firestore: { rules }, ...(storageRules ? { storage: { rules: storageRules } } : {}),
    });
    await restored.cleanup();
  }
});

describe('Profile field allowlist and deletion', () => {
  const adminDb = () => env.authenticatedContext('staff', { admin: true }).firestore();

  it('allows the fields the app edits', async () => {
    await assertSucceeds(createProfile(alice(), profile({
      id: 'alice', displayNameLower: 'alice', photoURL: '', avatarUrl: '', bio: 'Hi',
      updatedAt: new Date().toISOString(),
    })));
    await assertSucceeds(updateDoc(doc(alice(), 'users/alice'), {
      displayName: 'Αλίκη', displayNameLower: 'αλίκη', bio: 'Exploring',
      updatedAt: new Date().toISOString(),
    }));
    await assertSucceeds(updateDoc(doc(alice(), 'users/alice'), {
      photoURL: 'https://example.test/a.png', avatarUrl: 'https://example.test/a.png',
    }));
  });
  it('rejects unknown or server-owned profile fields', async () => {
    await assertFails(createProfile(alice(), profile({ verified: true })));
    await assertFails(createProfile(alice(), profile({ id: 'bob' })));
    await assertSucceeds(createProfile(alice(), profile()));
    for (const change of [{ verified: true }, { countriesCount: 195 }, { citiesCount: 999 },
      { level: 99 }, { avatarUrl: 'x'.repeat(2049) }, { displayNameLower: 'x'.repeat(101) }]) {
      await assertFails(updateDoc(doc(alice(), 'users/alice'), change));
    }
  });
  it('keeps legacy profiles with other value shapes editable', async () => {
    await env.withSecurityRulesDisabled(context => setDoc(doc(context.firestore(), 'users/alice'),
      profile({ updatedAt: new Date('2025-01-01'), countriesCount: 3 })));
    await assertSucceeds(updateDoc(doc(alice(), 'users/alice'), { bio: 'Still editable' }));
  });
  it('blocks direct client deletion of a profile but allows admin', async () => {
    await assertSucceeds(createProfile(alice(), profile()));
    await assertFails(deleteDoc(doc(alice(), 'users/alice')));
    await assertFails(deleteDoc(doc(bob(), 'users/alice')));
    await assertSucceeds(deleteDoc(doc(adminDb(), 'users/alice')));
  });
});

describe('Creation time must be current', () => {
  const offset = ms => new Date(Date.now() + ms).toISOString();
  const day = 24 * 60 * 60 * 1000;

  it('accepts a current ISO string and a server timestamp for pins', async () => {
    await seedAlice();
    await assertSucceeds(setDoc(doc(alice(), 'pins/now'), pin({ createdAt: new Date().toISOString() })));
    await assertSucceeds(setDoc(doc(alice(), 'pins/skewed'), pin({ createdAt: offset(30 * 60 * 1000) })));
    await assertSucceeds(setDoc(doc(alice(), 'pins/server'), pin({ createdAt: serverTimestamp() })));
  });
  it('rejects future, stale or malformed pin creation times', async () => {
    await seedAlice();
    for (const createdAt of [offset(2 * day), offset(-2 * day), '2026-01-01T00:00:00.000Z',
      '2999-12-31T23:59:59.999Z', 'tomorrow', '2026-13-01T00:00:00.000Z', new Date(Date.now() + 2 * day)]) {
      await assertFails(setDoc(doc(alice(), 'pins/bad'), pin({ createdAt })));
    }
  });
  it('keeps existing pins with old creation times editable', async () => {
    await seedAlice();
    await env.withSecurityRulesDisabled(context => setDoc(doc(context.firestore(), 'pins/old'),
      pin({ createdAt: '2025-01-01T00:00:00.000Z' })));
    await assertSucceeds(updateDoc(doc(alice(), 'pins/old'), { title: 'Renamed' }));
  });
  it('rejects backdated or future comments', async () => {
    await seedAlice();
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1'), pin()));
    const comment = createdAt => ({ userId: 'alice', userName: 'Alice', userAvatar: '', text: 'Hi', createdAt });
    await assertFails(setDoc(doc(alice(), 'pins/spot1/comments/future'), comment(offset(2 * day))));
    await assertFails(setDoc(doc(alice(), 'pins/spot1/comments/old'), comment('2026-01-01T00:00:00.000Z')));
    await assertSucceeds(setDoc(doc(alice(), 'pins/spot1/comments/now'), comment(serverTimestamp())));
  });
});

describe('Direct messaging (Phase 1) read-only client access', () => {
  const carol = () => env.authenticatedContext('carol').firestore();
  const cid = 'dm_test_alice_bob';
  const seedMessaging = () => env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    for (const uid of ['alice', 'bob', 'carol']) {
      await setDoc(doc(db, 'users', uid), profile({ uid, username: uid + '_user', usernameLower: uid + '_user' }));
    }
    await setDoc(doc(db, 'conversations', cid), {
      participants: ['alice', 'bob'], schemaVersion: 1, createdAt: new Date(), lastMessageAt: new Date(),
      lastMessageId: 'm1', lastSenderId: 'alice', lastMessagePreview: 'Hi',
    });
    await setDoc(doc(db, 'conversations', cid, 'messages', 'm1'), {
      senderId: 'alice', text: 'Hi', createdAt: new Date(), schemaVersion: 1,
    });
    await setDoc(doc(db, 'conversations', 'dm_test_bob_carol'), {
      participants: ['bob', 'carol'], schemaVersion: 1, createdAt: new Date(), lastMessageAt: new Date(),
    });
    await setDoc(doc(db, 'users/alice/conversationState', cid), {
      unread: 0, hidden: false, otherUid: 'bob', lastMessageAt: new Date(), lastMessagePreview: 'Hi', lastSenderId: 'alice',
    });
    await setDoc(doc(db, 'users/alice/messagingState/inbox'), { unreadConversations: 0, revision: 1 });
    await setDoc(doc(db, 'users/alice/blocks/carol'), { createdAt: new Date() });
    await setDoc(doc(db, 'messagingRate/alice'), { minute: 1 });
    await setDoc(doc(db, 'messagingControl/v1'), { enabled: true });
  });
  const myConversations = (client, uid) => query(collection(client, 'users', uid, 'conversationState'),
    where('hidden', '==', false), orderBy('lastMessageAt', 'desc'));

  it('lets participants read their conversation and messages', async () => {
    await seedMessaging();
    await assertSucceeds(getDoc(doc(alice(), 'conversations', cid)));
    await assertSucceeds(getDoc(doc(bob(), 'conversations', cid)));
    await assertSucceeds(getDoc(doc(alice(), 'conversations', cid, 'messages', 'm1')));
    await assertSucceeds(getDocs(query(collection(bob(), 'conversations', cid, 'messages'), orderBy('createdAt', 'desc'))));
    const list = await assertSucceeds(getDocs(myConversations(alice(), 'alice')));
    assert.deepEqual(list.docs.map(d => d.id), [cid]);
  });
  it('denies non-participants and any listing of conversations', async () => {
    await seedMessaging();
    await assertFails(getDoc(doc(carol(), 'conversations', cid)));
    await assertFails(getDoc(doc(carol(), 'conversations', cid, 'messages', 'm1')));
    await assertFails(getDocs(collection(carol(), 'conversations', cid, 'messages')));
    await assertFails(getDocs(collection(alice(), 'conversations')));
    await assertFails(getDocs(query(collection(alice(), 'conversations'), where('participants', 'array-contains', 'alice'))));
    await assertFails(getDocs(myConversations(bob(), 'alice')));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), 'conversations', cid)));
  });
  it('denies every client write', async () => {
    await seedMessaging();
    await assertFails(setDoc(doc(alice(), 'conversations', 'dm_new'), { participants: ['alice', 'bob'] }));
    await assertFails(updateDoc(doc(alice(), 'conversations', cid), { lastMessagePreview: 'forged' }));
    await assertFails(deleteDoc(doc(alice(), 'conversations', cid)));
    await assertFails(setDoc(doc(alice(), 'conversations', cid, 'messages', 'm2'), {
      senderId: 'alice', text: 'forged', createdAt: serverTimestamp(), schemaVersion: 1,
    }));
    await assertFails(deleteDoc(doc(bob(), 'conversations', cid, 'messages', 'm1')));
    await assertFails(updateDoc(doc(alice(), 'users/alice/conversationState', cid), { unread: 5 }));
    await assertFails(setDoc(doc(alice(), 'users/alice/messagingState/inbox'), { unreadConversations: 0 }));
    await assertFails(setDoc(doc(alice(), 'users/alice/blocks/bob'), { createdAt: serverTimestamp() }));
    await assertFails(deleteDoc(doc(alice(), 'users/alice/blocks/carol')));
    await assertFails(setDoc(doc(alice(), 'messagingRate/alice'), { minute: 0 }));
    await assertFails(setDoc(doc(alice(), 'messagingControl/v1'), { enabled: true }));
  });
  it('keeps per-user messaging state private to its owner', async () => {
    await seedMessaging();
    await assertSucceeds(getDoc(doc(alice(), 'users/alice/conversationState', cid)));
    await assertSucceeds(getDoc(doc(alice(), 'users/alice/messagingState/inbox')));
    await assertSucceeds(getDocs(collection(alice(), 'users/alice/blocks')));
    await assertFails(getDoc(doc(bob(), 'users/alice/conversationState', cid)));
    await assertFails(getDoc(doc(bob(), 'users/alice/messagingState/inbox')));
    await assertFails(getDocs(collection(bob(), 'users/alice/blocks')));
    await assertFails(getDoc(doc(alice(), 'messagingRate/alice')));
    await assertFails(getDoc(doc(alice(), 'messagingControl/v1')));
  });
  it('denies reads while the account is being deleted', async () => {
    await seedMessaging();
    await env.withSecurityRulesDisabled(context =>
      setDoc(doc(context.firestore(), 'accountDeletionLocks/alice'), { createdAt: new Date() }));
    await assertFails(getDoc(doc(alice(), 'conversations', cid)));
    await assertFails(getDoc(doc(alice(), 'conversations', cid, 'messages', 'm1')));
    await assertFails(getDoc(doc(alice(), 'users/alice/messagingState/inbox')));
    await assertSucceeds(getDoc(doc(bob(), 'conversations', cid)));
  });
  it('keeps message reports, the moderation audit and block lookups server-side', async () => {
    await seedMessaging();
    // Message reports are created only by the messagingV1 callable.
    await assertFails(setDoc(doc(alice(), 'reports', 'forged-message-report'), {
      reporterId: 'alice', targetType: 'message', targetId: 'm1', reason: 'spam', createdAt: new Date().toISOString(),
    }));
    await assertFails(getDoc(doc(alice(), 'messagingAudit', 'entry')));
    await assertFails(setDoc(doc(alice(), 'messagingAudit', 'entry'), { action: 'reviewReport' }));
    await assertFails(getDocs(query(collectionGroup(alice(), 'blocks'), where('blockedUid', '==', 'carol'))));
  });
});

describe('Private beta waitlist', () => {
  const setMode = async (mode) => env.withSecurityRulesDisabled(async context => {
    if (mode) await setDoc(doc(context.firestore(), 'platformSettings/signup'), { mode });
    else await deleteDoc(doc(context.firestore(), 'platformSettings/signup'));
  });
  const entry = (overrides = {}) => ({
    uid: 'bob', displayName: 'Bob', requestedUsername: 'bobby', status: 'pending',
    createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z', ...overrides,
  });
  const staff = () => env.authenticatedContext('staff', { admin: true }).firestore();

  it('defaults to the waitlist: no profile without an approved entry', async () => {
    await setMode(null);
    await assertFails(createProfile(bob(), profile({ uid: 'bob', username: 'bobby' })));
    await assertSucceeds(setDoc(doc(bob(), 'waitlist/bob'), entry()));
    await assertFails(createProfile(bob(), profile({ uid: 'bob', username: 'bobby' })));
  });

  it('lets an approved account create its profile and username', async () => {
    await setMode('waitlist');
    await assertSucceeds(setDoc(doc(bob(), 'waitlist/bob'), entry()));
    await assertSucceeds(updateDoc(doc(staff(), 'waitlist/bob'), { status: 'approved', decidedBy: 'staff' }));
    await assertSucceeds(createProfile(bob(), profile({ uid: 'bob', username: 'bobby' })));
  });

  it('prevents self-approval and forged entries', async () => {
    await setMode('waitlist');
    await assertFails(setDoc(doc(bob(), 'waitlist/bob'), entry({ status: 'approved' })));
    await assertFails(setDoc(doc(bob(), 'waitlist/alice'), entry({ uid: 'alice' })));
    await assertSucceeds(setDoc(doc(bob(), 'waitlist/bob'), entry()));
    await assertFails(updateDoc(doc(bob(), 'waitlist/bob'), { status: 'approved' }));
    await assertSucceeds(updateDoc(doc(bob(), 'waitlist/bob'), { displayName: 'Bob B.' }));
  });

  it('keeps entries private to the owner and administrators', async () => {
    await setMode('waitlist');
    await assertSucceeds(setDoc(doc(bob(), 'waitlist/bob'), entry()));
    await assertSucceeds(getDoc(doc(bob(), 'waitlist/bob')));
    await assertFails(getDoc(doc(alice(), 'waitlist/bob')));
    await assertFails(getDocs(collection(alice(), 'waitlist')));
    await assertSucceeds(getDocs(query(collection(staff(), 'waitlist'), where('status', '==', 'pending'))));
  });

  it('refuses new requests while closed but lets approved entries finish', async () => {
    await setMode('waitlist');
    await assertSucceeds(setDoc(doc(bob(), 'waitlist/bob'), entry()));
    await assertSucceeds(updateDoc(doc(staff(), 'waitlist/bob'), { status: 'approved' }));
    await setMode('closed');
    await assertFails(setDoc(doc(env.authenticatedContext('carol').firestore(), 'waitlist/carol'), entry({ uid: 'carol' })));
    await assertSucceeds(createProfile(bob(), profile({ uid: 'bob', username: 'bobby' })));
  });

  it('allows profiles immediately while open', async () => {
    await setMode('open');
    await assertSucceeds(createProfile(bob(), profile({ uid: 'bob', username: 'bobby' })));
  });

  it('keeps existing profiles working in every mode', async () => {
    await seedAlice();
    for (const mode of [null, 'waitlist', 'closed']) {
      await setMode(mode);
      await assertSucceeds(updateDoc(doc(alice(), 'users/alice'), { bio: `mode ${mode}` }));
    }
  });

  it('keeps the sign-up mode publicly readable and admin-writable', async () => {
    await setMode('waitlist');
    await assertSucceeds(getDoc(doc(env.unauthenticatedContext().firestore(), 'platformSettings/signup')));
    await assertFails(setDoc(doc(alice(), 'platformSettings/signup'), { mode: 'open' }));
    await assertSucceeds(setDoc(doc(staff(), 'platformSettings/signup'), { mode: 'closed' }));
    await assertFails(setDoc(doc(staff(), 'platformSettings/signup'), { mode: 'everyone' }));
  });
});
