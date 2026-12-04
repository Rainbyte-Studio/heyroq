/**
 * Release manifest: a read-only snapshot of what is live in production next to
 * what the repository contains, so a partial release (for example a frontend
 * that shipped without its Firestore rules) is visible straight away.
 *
 * Usage (Cloud Shell, from a clean clone of the commit you are releasing):
 *   node scripts/release-manifest.mjs [--out=docs/releases/<date>.json] [--check] [--require-frontend]
 *
 * It reads, and never writes:
 *   - Firestore rules released for the named database, and Storage rules
 *   - Firestore composite indexes of the named database
 *   - Cloud Functions (Gen 1 and Gen 2) with revisions and update times
 *   - the heyroq.com entry bundle and its Last-Modified header
 * and compares them with firestore.rules, storage.rules, firestore.indexes.json
 * and the exports of functions/lib/index.js at the current commit.
 *
 * Auth: `gcloud auth print-access-token` (the operator's own credentials).
 * --check exits 1 when any comparison reports drift. Prints no emails or uids.
 * See docs/RELEASE_MANIFEST.md.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PROJECT_ID = 'rainbyte-studio';
export const DATABASE_ID = 'ai-studio-heyroq-1fe92aa9-dbc6-4461-813f-e3a63d7e92a3';
export const STORAGE_BUCKET = 'rainbyte-studio.firebasestorage.app';
export const SITE_URL = 'https://heyroq.com/';
/** Deployed functions that are intentionally not built from functions/lib (see docs/RELEASE_MANIFEST.md). */
export const KNOWN_OUT_OF_REPO_FUNCTIONS = ['onAuthUserDeleted'];

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

/** Function names exported by the compiled functions entry point (tsc's `exports.a = exports.b = void 0;` header). */
export function exportedFunctionNames(libIndexSource) {
  const header = libIndexSource.split('\n').find(line => /^exports\.\w+ = exports\./.test(line));
  if (!header) throw new Error('Could not find the exports header in functions/lib/index.js');
  return [...header.matchAll(/exports\.(\w+) =/g)]
    .map(match => match[1])
    .filter(name => !/^[A-Z0-9_]+$/.test(name))
    .sort();
}

/** Stable signature for one composite index, from either firestore.indexes.json or the Admin API. */
export function indexSignature(index, collectionGroup = index.collectionGroup) {
  const fields = (index.fields || [])
    .filter(field => field.fieldPath !== '__name__')
    .map(field => `${field.fieldPath}:${field.order || field.arrayConfig || field.vectorConfig && 'VECTOR' || '?'}`);
  return [collectionGroup, index.queryScope || 'COLLECTION', index.density || '-', ...fields].join('|');
}

/** Collection group from an Admin API index name: projects/p/databases/d/collectionGroups/<group>/indexes/<id>. */
export const collectionGroupOf = name => name.split('/collectionGroups/')[1]?.split('/')[0];

export function compareIndexes(localIndexes, liveIndexes) {
  const local = new Set(localIndexes.map(index => indexSignature(index)));
  const live = new Map(liveIndexes.map(index => [indexSignature(index, collectionGroupOf(index.name)), index.state]));
  const missingLive = [...local].filter(signature => !live.has(signature)).sort();
  const extraLive = [...live.keys()].filter(signature => !local.has(signature)).sort();
  const notReady = [...live].filter(([, state]) => state !== 'READY').map(([signature, state]) => `${signature} (${state})`);
  return { local: local.size, live: live.size, missingLive, extraLive, notReady, inSync: !missingLive.length && !extraLive.length && !notReady.length };
}

/** Summarises the v2 functions list (covers Gen 1 and Gen 2) and compares it with the repo exports. */
export function compareFunctions(repoNames, liveFunctions, knownOutOfRepo = KNOWN_OUT_OF_REPO_FUNCTIONS) {
  const live = liveFunctions.map(fn => ({
    name: fn.name.split('/').pop(),
    region: fn.name.split('/locations/')[1]?.split('/')[0],
    environment: fn.environment || 'GEN_1',
    state: fn.state || null,
    revision: fn.serviceConfig?.revision || null,
    updateTime: fn.updateTime || null,
    versionLabel: fn.labels?.['heyroq-version'] || null,
  })).sort((a, b) => a.name.localeCompare(b.name));
  const liveNames = new Set(live.map(fn => fn.name));
  const missingLive = repoNames.filter(name => !liveNames.has(name));
  const extraLive = [...liveNames].filter(name => !repoNames.includes(name));
  const unexpectedExtra = extraLive.filter(name => !knownOutOfRepo.includes(name));
  const notActive = live.filter(fn => fn.environment === 'GEN_2' && fn.state !== 'ACTIVE').map(fn => fn.name);
  return { repo: repoNames.length, live: live.length, missingLive, extraLive, unexpectedExtra, notActive, functions: live,
    inSync: !missingLive.length && !unexpectedExtra.length && !notActive.length };
}

/** Version stamped into index.html by vite.config.ts (null for builds published before 0.2.0-beta.2). */
export function servedVersion(html) {
  return html.match(/<meta\s+name="heyroq-version"\s+content="([^"]+)"/)?.[1] || null;
}

/** Label value a function deploy should carry: `--update-labels=heyroq-version=<this>`. */
export const versionLabel = version => version.toLowerCase().replace(/[^a-z0-9_-]/g, '-');

/** Finds the hashed entry bundle (/assets/index-<hash>.js) in the served index.html. */
export function entryBundle(html) {
  return html.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/)?.[1] || null;
}

/** Pulls the rules text out of a Firebase Rules API ruleset. */
export const rulesetText = ruleset => (ruleset.source?.files || []).map(file => file.content).join('\n');

/** Whitespace-insensitive form: the Console editor can re-indent rules without changing them. */
export const normalizeRules = text => text.replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean).join('\n');

export function compareRules(localText, liveRuleset, release) {
  const live = rulesetText(liveRuleset);
  const exactMatch = sha256(localText) === sha256(live);
  return { release: release.name, ruleset: release.rulesetName.split('/').pop(), releasedAt: release.updateTime,
    localSha256: sha256(localText), liveSha256: sha256(live), exactMatch,
    inSync: exactMatch || normalizeRules(localText) === normalizeRules(live) };
}

function accessToken() {
  return execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
}

async function getJson(url, token) {
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}`, 'x-goog-user-project': PROJECT_ID } });
  if (!response.ok) throw new Error(`${response.status} ${url.split('?')[0]}`);
  return response.json();
}

async function listAll(url, token, key) {
  const items = [];
  let pageToken = '';
  do {
    const page = await getJson(url + (url.includes('?') ? '&' : '?') + (pageToken ? `pageToken=${pageToken}` : ''), token);
    items.push(...(page[key] || []));
    pageToken = page.nextPageToken || '';
  } while (pageToken);
  return items;
}

async function liveRules(releaseName, token) {
  const base = `https://firebaserules.googleapis.com/v1/projects/${PROJECT_ID}`;
  const release = await getJson(`${base}/releases/${releaseName}`, token);
  const ruleset = await getJson(`https://firebaserules.googleapis.com/v1/${release.rulesetName}`, token);
  return { release, ruleset };
}

function git(args) {
  try { return execFileSync('git', args, { cwd: ROOT_DIR, encoding: 'utf8' }).trim(); } catch { return null; }
}

export async function buildManifest({ token = accessToken(), read = file => readFileSync(path.join(ROOT_DIR, file), 'utf8') } = {}) {
  const repoVersion = JSON.parse(read('package.json')).version;
  const firestore = await liveRules(`cloud.firestore/${DATABASE_ID}`, token);
  const storage = await liveRules(`firebase.storage/${STORAGE_BUCKET}`, token);
  const indexes = await listAll(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/collectionGroups/-/indexes`, token, 'indexes');
  const functions = await listAll(
    `https://cloudfunctions.googleapis.com/v2/projects/${PROJECT_ID}/locations/-/functions`, token, 'functions');
  const site = await fetch(SITE_URL, { headers: { 'cache-control': 'no-cache' } });
  const html = await site.text();
  const bundle = entryBundle(html);
  const bundleHead = bundle ? await fetch(new URL(`/assets/${bundle}`, SITE_URL), { method: 'HEAD' }) : null;

  const manifest = {
    schema: 'heyroq.release-manifest/v1',
    capturedAt: new Date().toISOString(),
    repo: { commit: git(['rev-parse', 'HEAD']), dirty: Boolean(git(['status', '--porcelain'])), version: repoVersion },
    firestoreRules: compareRules(read('firestore.rules'), firestore.ruleset, firestore.release),
    storageRules: compareRules(read('storage.rules'), storage.ruleset, storage.release),
    firestoreIndexes: compareIndexes(JSON.parse(read('firestore.indexes.json')).indexes, indexes),
    functions: compareFunctions(exportedFunctionNames(read('functions/lib/index.js')), functions),
    frontend: { url: SITE_URL, status: site.status, version: servedVersion(html), current: servedVersion(html) === repoVersion, entryBundle: bundle,
      lastModified: bundleHead?.headers.get('last-modified') || site.headers.get('last-modified') || null,
      note: 'Published from AI Studio without a git commit; the heyroq-version meta tag identifies the version.' },
  };
  manifest.functions.versionLabelExpected = versionLabel(repoVersion);
  manifest.inSync = ['firestoreRules', 'storageRules', 'firestoreIndexes', 'functions'].every(key => manifest[key].inSync);
  return manifest;
}

export function summary(manifest) {
  const mark = ok => (ok ? 'OK   ' : 'DRIFT');
  const ws = rules => (rules.inSync && !rules.exactMatch ? '  (whitespace differs only)' : '');
  const fr = manifest.firestoreRules, sr = manifest.storageRules, ix = manifest.firestoreIndexes, fn = manifest.functions;
  return [
    `Release manifest ${manifest.capturedAt}  repo v${manifest.repo.version} ${manifest.repo.commit?.slice(0, 7) || '?'}${manifest.repo.dirty ? ' (dirty)' : ''}`,
    `${mark(fr.inSync)} Firestore rules  live ${fr.liveSha256.slice(0, 12)} repo ${fr.localSha256.slice(0, 12)}  released ${fr.releasedAt}${ws(fr)}`,
    `${mark(sr.inSync)} Storage rules    live ${sr.liveSha256.slice(0, 12)} repo ${sr.localSha256.slice(0, 12)}  released ${sr.releasedAt}${ws(sr)}`,
    `${mark(ix.inSync)} Indexes          live ${ix.live} repo ${ix.local}  missing ${ix.missingLive.length} extra ${ix.extraLive.length} not-ready ${ix.notReady.length}`,
    `${mark(fn.inSync)} Functions        live ${fn.live} repo ${fn.repo}  missing ${fn.missingLive.join(',') || '-'}  extra ${fn.extraLive.join(',') || '-'}`,
    `${manifest.frontend.current ? 'OK   ' : 'BEHIND'} Frontend         v${manifest.frontend.version || '? (no version tag)'}  repo v${manifest.repo.version}  ${manifest.frontend.entryBundle || '?'}  last-modified ${manifest.frontend.lastModified || '?'}`,
    `      Function labels  ${fn.functions.filter(f => f.versionLabel === fn.versionLabelExpected).length}/${fn.functions.length} carry heyroq-version=${fn.versionLabelExpected}`,
    manifest.inSync ? 'All compared components match the repository.' : 'Drift found: do not call this release complete.',
  ].join('\n');
}

async function main(argv) {
  const out = argv.find(arg => arg.startsWith('--out='))?.slice(6);
  const manifest = await buildManifest();
  console.log(summary(manifest));
  if (out) {
    mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Wrote ${out}`);
  }
  const frontendRequired = argv.includes('--require-frontend');
  if (argv.includes('--check') && (!manifest.inSync || (frontendRequired && !manifest.frontend.current))) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 2; });
}
