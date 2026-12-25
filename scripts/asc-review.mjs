// App Store review from GitHub Actions (workflow "iOS App Store review"), with the App Store Connect API key the
// TestFlight build already uses (ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8).
//
//   node scripts/asc-review.mjs check  <version> <build>              what App Store Connect has (read only)
//   node scripts/asc-review.mjs submit <version> <build> "<what's new>"  version + build + notes, sent for review
//   node scripts/asc-review.mjs replace <version> <build> "<what's new>" like submit, but first takes a version that
//        is still WAITING_FOR_REVIEW back from Apple (never one Apple is reviewing) — the review queue starts again
//
// The repository is public, so its logs are too: this prints only states, counts and yes / no — never contact
// details, the reviewer's demo login or any key.
import { createPrivateKey, sign } from 'node:crypto';

const [mode, version, build, whatsNew = ''] = process.argv.slice(2);
const BUNDLE_ID = 'com.gosite.cellmate';
const { ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 } = process.env;
if (!['check', 'submit', 'replace'].includes(mode) || !/^\d+\.\d+\.\d+$/.test(version ?? '') || !/^\d+$/.test(build ?? '')) {
  console.error('usage: asc-review.mjs check|submit|replace <x.y.z> <build> ["what\'s new"]');
  process.exit(2);
}
if (!ASC_KEY_ID || !ASC_ISSUER_ID || !ASC_KEY_P8) {
  console.error('The App Store Connect key secrets are not set');
  process.exit(2);
}

const b64url = (b) => Buffer.from(b).toString('base64url');
function token() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: ASC_KEY_ID, typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: ASC_ISSUER_ID, iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' }));
  const key = createPrivateKey(ASC_KEY_P8.replace(/\\n/g, '\n'));
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64url(sig)}`;
}
const jwt = token();

class AscError extends Error {}
async function api(method, path, body) {
  const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
    method,
    headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    // Apple's error texts name what is missing (no personal data)
    const errs = (json.errors ?? []).map((e) => `${e.code ?? ''}: ${e.title ?? ''} — ${e.detail ?? ''}`).join('\n  ');
    throw new AscError(`${method} ${path.split('?')[0]} → ${res.status}\n  ${errs}`);
  }
  return json;
}
const yes = (v) => (v ? 'yes' : 'NO');

// ---- the app, its versions, the build
const app = (await api('GET', `/v1/apps?filter[bundleId]=${BUNDLE_ID}&limit=1`)).data?.[0];
if (!app) throw new Error(`No app with bundle id ${BUNDLE_ID} in App Store Connect`);
console.log(`App: ${app.attributes.name} (${BUNDLE_ID})`);

let versions = (await api('GET', `/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&limit=20`)).data ?? [];
const stateOf = (v) => v.attributes.appVersionState ?? v.attributes.appStoreState;
console.log('Versions:', versions.length ? versions.map((v) => `${v.attributes.versionString} ${stateOf(v)}`).join(', ') : 'none');
const released = versions.some((v) => ['READY_FOR_SALE', 'READY_FOR_DISTRIBUTION', 'REPLACED_WITH_NEW_VERSION'].includes(stateOf(v)));
console.log(`Ever released on the App Store: ${released ? 'yes' : 'no (this is the first submission)'}`);
const EDITABLE = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY', 'DEVELOPER_ACTION_NEEDED'];
let inReview = versions.find((v) => ['WAITING_FOR_REVIEW', 'IN_REVIEW', 'READY_FOR_REVIEW', 'PENDING_APPLE_RELEASE'].includes(stateOf(v)));
if (inReview) console.log(`Already with Apple: ${inReview.attributes.versionString} (${stateOf(inReview)})`);

const builds = (await api('GET', `/v1/builds?filter[app]=${app.id}&filter[preReleaseVersion.version]=${version}&filter[version]=${build}&limit=1`)).data ?? [];
const b = builds[0];
console.log(`Build ${version} (${build}): ${b ? `${b.attributes.processingState}${b.attributes.expired ? ', EXPIRED' : ''}, encryption question answered: ${yes(b.attributes.usesNonExemptEncryption !== null)}` : 'NOT FOUND'}`);

// ---- what the review needs on the version and the app
let target = versions.find((v) => v.attributes.versionString === version) ?? versions.find((v) => EDITABLE.includes(stateOf(v)));
async function describe(v) {
  console.log(`\nVersion to submit: ${v ? `${v.attributes.versionString} (${stateOf(v)})` : `${version} (to be created)`}`);
  if (!v) return;
  const locs = (await api('GET', `/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations?limit=50`)).data ?? [];
  for (const l of locs) {
    const a = l.attributes;
    const sets = (await api('GET', `/v1/appStoreVersionLocalizations/${l.id}/appScreenshotSets?include=appScreenshots&limit=50`));
    const shots = (sets.data ?? []).map((s) => `${s.attributes.screenshotDisplayType}×${s.relationships?.appScreenshots?.data?.length ?? 0}`);
    console.log(`  ${a.locale}: description ${yes(a.description)}, keywords ${yes(a.keywords)}, support URL ${yes(a.supportUrl)}, what's new ${yes(a.whatsNew)}, screenshots ${shots.join(' ') || 'NONE'}`);
  }
  try {
    const rd = (await api('GET', `/v1/appStoreVersions/${v.id}/appStoreReviewDetail`)).data;
    const r = rd?.attributes ?? {};
    console.log(`  Review contact ${yes(r.contactEmail && r.contactPhone && r.contactFirstName)}, demo login required ${r.demoAccountRequired ? 'yes' : 'no'}, demo login filled ${yes(r.demoAccountName)}, notes ${yes(r.notes)}`);
  } catch (e) {
    console.log('  Review contact / demo login: NOT SET');
  }
  console.log(`  Release after approval: ${v.attributes.releaseType ?? '?'}`);
}
await describe(target);

const infos = (await api('GET', `/v1/apps/${app.id}/appInfos?limit=5`)).data ?? [];
const info = infos.find((i) => !['READY_FOR_SALE', 'READY_FOR_DISTRIBUTION', 'REPLACED_WITH_NEW_VERSION'].includes(i.attributes.appStoreState ?? i.attributes.state)) ?? infos[0];
if (info) {
  const il = (await api('GET', `/v1/appInfos/${info.id}/appInfoLocalizations?limit=50`)).data ?? [];
  for (const l of il) console.log(`  App info ${l.attributes.locale}: name ${yes(l.attributes.name)}, privacy policy URL ${yes(l.attributes.privacyPolicyUrl)}`);
  const cat = await api('GET', `/v1/appInfos/${info.id}/primaryCategory`).catch(() => null);
  console.log(`  Primary category ${yes(cat?.data)}`);
}

if (mode === 'check') process.exit(0);

// ---- submit
if (!b || b.attributes.processingState !== 'VALID') throw new Error(`Build ${version} (${build}) is not ready (${b?.attributes.processingState ?? 'not found'})`);

// replace: a version still waiting in Apple's queue is taken back (its review submission cancelled) so the newer
// build can go instead. One that Apple is already reviewing, or has approved, is never touched.
if (inReview && mode === 'replace') {
  if (stateOf(inReview) !== 'WAITING_FOR_REVIEW') throw new Error(`${inReview.attributes.versionString} is ${stateOf(inReview)}: only a version still waiting can be replaced`);
  const waiting = (await api('GET', `/v1/reviewSubmissions?filter[app]=${app.id}&filter[platform]=IOS&filter[state]=WAITING_FOR_REVIEW&limit=5`)).data ?? [];
  if (!waiting.length) throw new Error('No waiting review submission found to take back');
  for (const s of waiting) await api('PATCH', `/v1/reviewSubmissions/${s.id}`, { data: { type: 'reviewSubmissions', id: s.id, attributes: { canceled: true } } });
  console.log(`\nTook ${inReview.attributes.versionString} back from Apple's queue`);
  // Apple needs a moment to finish the cancel: wait until the version can be edited again (at most 3 minutes)
  const takenBack = inReview.id;
  for (let i = 0; i < 36; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    versions = (await api('GET', `/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&limit=20`)).data ?? [];
    const v = versions.find((x) => x.id === takenBack);
    const busy = (await api('GET', `/v1/reviewSubmissions?filter[app]=${app.id}&filter[platform]=IOS&filter[state]=CANCELING,WAITING_FOR_REVIEW&limit=5`)).data ?? [];
    if (v && EDITABLE.includes(stateOf(v)) && !busy.length) break;
    if (i === 35) throw new Error(`Apple has not finished taking ${inReview.attributes.versionString} back (${v ? stateOf(v) : '?'}) — run replace again in a few minutes`);
  }
  console.log(`${inReview.attributes.versionString} is editable again`);
  inReview = null;
  target = versions.find((v) => v.attributes.versionString === version) ?? versions.find((v) => EDITABLE.includes(stateOf(v)));
}
if (inReview) throw new Error(`${inReview.attributes.versionString} is already with Apple (${stateOf(inReview)}): nothing sent`);

if (!target) {
  target = (await api('POST', '/v1/appStoreVersions', {
    data: { type: 'appStoreVersions', attributes: { platform: 'IOS', versionString: version }, relationships: { app: { data: { type: 'apps', id: app.id } } } },
  })).data;
  console.log(`\nCreated version ${version}`);
} else if (target.attributes.versionString !== version) {
  target = (await api('PATCH', `/v1/appStoreVersions/${target.id}`, { data: { type: 'appStoreVersions', id: target.id, attributes: { versionString: version } } })).data;
  console.log(`\nRenamed the open version to ${version}`);
}
await api('PATCH', `/v1/appStoreVersions/${target.id}/relationships/build`, { data: { type: 'builds', id: b.id } });
console.log(`Build ${build} attached`);

if (released && whatsNew.trim()) {
  const locs = (await api('GET', `/v1/appStoreVersions/${target.id}/appStoreVersionLocalizations?limit=50`)).data ?? [];
  for (const l of locs) {
    await api('PATCH', `/v1/appStoreVersionLocalizations/${l.id}`, { data: { type: 'appStoreVersionLocalizations', id: l.id, attributes: { whatsNew: whatsNew.trim() } } });
  }
  console.log(`What's new set (${locs.length} language${locs.length === 1 ? '' : 's'})`);
} else if (!released) {
  console.log("First release: Apple has no \"What's new\" for it, skipped");
}

// One open review submission per app: reuse it, else start one
const open = (await api('GET', `/v1/reviewSubmissions?filter[app]=${app.id}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES&limit=5`)).data ?? [];
const sub = open[0] ?? (await api('POST', '/v1/reviewSubmissions', {
  data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: app.id } } } },
})).data;
const items = (await api('GET', `/v1/reviewSubmissions/${sub.id}/items?limit=20`)).data ?? [];
if (!items.length) {
  await api('POST', '/v1/reviewSubmissionItems', {
    data: {
      type: 'reviewSubmissionItems',
      relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: sub.id } }, appStoreVersion: { data: { type: 'appStoreVersions', id: target.id } } },
    },
  });
}
const done = (await api('PATCH', `/v1/reviewSubmissions/${sub.id}`, { data: { type: 'reviewSubmissions', id: sub.id, attributes: { submitted: true } } })).data;
console.log(`\nSent to Apple for review: ${version} (${build}) — state ${done.attributes.state}`);
