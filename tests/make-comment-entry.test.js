import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { program } from '../src/lib/cli-core.js';
import '../src/commands/make.js';
import { MakeClient } from '../src/make-client.js';
import { acquireDeployLock } from '../src/make-deploy-lock.js';
import { treeOf } from '../src/make-project.js';
import { commentEntryPageAction, describeCommentEntry, entryFiles, judgeEntry, readAttempt, saveLockKey, writeAttempt } from '../src/make-comment-entry.js';

const sha = letter => letter.repeat(40);
const KEY = 'ScratchKey', THREAD = 'thread-1', ME = 'user-1';
const version = (n, { gitSha = sha('abcdef0123456789'[n]), thread = THREAD, title = `Version ${n}`, id = `id-${n}` } = {}) =>
  ({ id, versionNumber: n, gitSha, chatThreadId: thread, title, createdAt: new Date(1000 * n), favorited: false });

// Make's manual save as the page exposes it: one async function of one options
// object. It asks createVersion for the version, then commits a chat message.
function nativeSave(page) {
  return async function save({ user, changedFiles, chatMessagesNode, chatController, featureType, fileKey, vfs, isGitSourceOfTruth, createVersion }) {
    page.nativeCalls++;
    if (page.beforeCallback) throw new Error('manual edit: migration in progress');
    if (!page.chat.getMessages().length) return;
    let created;
    try { created = await createVersion({ threadId: page.callbackThread ?? chatController.chatSdkState.threadId, title: 'native' }); }
    catch { throw new Error('manual edit: createVersion threw'); }
    if (page.twice) await createVersion({ threadId: chatController.chatSdkState.threadId });
    if (!created?.id || !created.versionNumber) throw new Error('manual edit: created version missing id/versionNumber');
    const commit = { commitContext: "manual_edit", user, changedFiles, chatMessagesNode, featureType, fileKey, vfs, isGitSourceOfTruth };
    if (page.lostBefore) throw new Error('manual edit: db commit failed');
    const land = () => page.append(created, commit);
    if (page.delay) setTimeout(land, page.delay); else land();
    if (page.lostAfter) throw new Error('response lost');
  };
}

// A synthetic Make page: React fibers with the chat, the version list (a hook
// value) and the bundler's module loader.
function makePage({ versions = [version(1), version(2)], entries = [1], pending = [], busy = false, changes, wiring, candidates = 1, native, ...rest } = {}) {
  const page = { nativeCalls: 0, creates: [], versions: [...versions], messages: [], turns: [], busy, pending, ...rest };
  page.append = (made, commit) => {
    const id = `m${page.messages.length}`;
    page.messages.push({ id, userId: commit?.user?.id });
    page.turns.push({ type: 'system', id, changedFiles: commit?.changedFiles, makeVersion: { id: made.id, versionNumber: made.versionNumber, gitSha: made.gitSha } });
  };
  for (const n of entries) {
    const made = versions.find(item => item.versionNumber === n);
    page.messages.push({ id: `a${n}`, userId: null });
    page.turns.push({ type: 'assistant', id: `a${n}`, messagesMetadata: { makeVersion: { id: made.id, versionNumber: n, gitSha: made.gitSha } } });
  }
  page.pagination = { hasMore: false, isLoading: false, loadNextPage() {}, ...rest.pagination };
  page.chat = { chatSdkState: { threadId: THREAD }, chatMessagesNode: { guid: '1:1' }, getMessages: () => page.messages, get pagination() { return page.pagination; } };
  page.workload = { createVersion: async args => {
    page.creates.push(args);
    if (page.createFails) throw new Error('create lost');
    const made = version(page.versions.length + 1);
    page.versions.push(made);
    return { id: made.id, versionNumber: made.versionNumber, gitSha: made.gitSha };
  }, getChangesSinceMakeVersion: async args => { page.changesFrom = args.baseGitSha; return changes === undefined ? { changedFiles: [{ path: 'src/a.ts', addedLines: 3, removedLines: 1 }] } : changes; } };
  const fn = native ?? nativeSave(page);
  const wired = wiring ?? 'buildManualEditSystemMessage: commitAndAppendMessages: getCurrentFileName:';
  page.modules = { 1: () => 'unrelated' };
  for (let n = 0; n < candidates; n++) page.modules[`9${n}`] = new Function(`/* ${wired} */`);
  page.exports = Object.fromEntries(Array.from({ length: candidates }, (_, n) => [`9${n}`, n ? { x: nativeSave(page) } : { x: fn, y: fn, z: () => 'manual edit: created version missing' }]));
  const require = Object.assign(id => page.exports[id], { m: page.modules });
  page.loader = Object.assign([], { push: ([, , runtime]) => runtime(require) });
  page.fibers = () => {
    const baseline = page.baseline ?? page.versions.at(-1)?.gitSha;
    const list = page.lists ?? [{ loading: { isLoaded: true }, favoritedVersions: [], recentVersions: [...page.versions].reverse() }];
    const props = [{ codeFileChanges: { isGitSourceOfTruth: true, hasBaseline: page.versions.length > 0, baselineMakeVersionGitSha: baseline, changedFiles: page.pending.map(path => ({ path })), isLoading: false, error: null } },
      { chatController: page.chat, featureType: 'figmake', messagesForVersionHistory: page.turns, generationInProgress: page.busy }, { workload: page.workload }];
    const fibers = props.map(memoizedProps => ({ memoizedProps, child: null, sibling: null, memoizedState: null }));
    let hook = null;
    for (const value of list) hook = { memoizedState: [value, []], next: hook };
    fibers[2].memoizedState = hook;
    fibers.forEach((fiber, i) => { fiber.child = fibers[i + 1] ?? null; });
    return fibers[0];
  };
  return page;
}

async function onPage(page, run) {
  const prior = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': page.fibers() }] };
  globalThis.window = { INITIAL_OPTIONS: { user_data: { id: ME, name: 'Test Person', oauth_tokens: ['secret'] } }, rspackChunk_figma_web_bundler: page.loader };
  try { return await run(); } finally { Object.assign(globalThis, prior); if (!prior.document) delete globalThis.document; if (!prior.window) delete globalThis.window; }
}

// A real MakeClient whose page calls run against the synthetic page.
function clientOn(page, t, { flats = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'comment-entry-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const warnings = [];
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000, home, warn: line => warnings.push(line) });
  client.fileKey = KEY;
  client._operation = async run => run(Date.now() + 5000);
  client._ensureCode = async () => ({ busy: false, offline: false, readOnly: false });
  client._evaluate = async expression => {
    if (page.dropReply?.(expression)) { await onPage(page, () => (0, eval)(expression)); throw new Error('Make operation timed out.'); }
    return onPage(page, () => (0, eval)(expression));
  };
  client._driftState = async () => ({ state: { mode: 'git', hasBaseline: true, isLoading: false, error: false,
    savedVersion: page.versions.at(-1).gitSha, pendingPaths: [...page.pending], pendingCount: page.pending.length } });
  client._settleTracker = async initial => { page.settled = true; return initial; };
  const durable = client._durable.bind(client);
  client._durable = async (action, deadline) => { const made = await durable(action, deadline); if (action.type === 'save') page.pending = []; return made; };
  const old = new Map([['src/a.ts', { blob: 'o'.repeat(40), mode: '100644' }], ['src/same.ts', { blob: 's'.repeat(40), mode: '100644' }]]);
  const now = new Map([['src/a.ts', { blob: 'n'.repeat(40), mode: '100644' }], ['src/same.ts', { blob: 's'.repeat(40), mode: '100644' }]]);
  client._flatTrees = async commits => commits.map((commit, i) => flats[commit] ?? (i ? old : now));
  return { client, home, warnings };
}

test('a saved version also gets its chat entry, so Make keeps new comments on', async t => {
  const page = makePage({ pending: ['src/a.ts'] });
  const { client, warnings } = clientOn(page, t);
  const saved = await client.saveVersion('Reviewed edit', ['src/a.ts']);
  assert.equal(page.creates.length, 1, 'one version');
  const entry = page.turns.at(-1);
  assert.equal(entry.makeVersion?.id, saved.versionId, `version ${saved.versionNumber} has no chat entry, so Make turns comments off`);
  assert.deepEqual(entry.makeVersion, { id: 'id-3', versionNumber: 3, gitSha: version(3).gitSha });
  assert.equal(page.nativeCalls, 1);
  assert.equal(page.messages.at(-1).userId, ME, 'the entry belongs to the signed-in Figma user');
  assert.deepEqual(entry.changedFiles, [{ path: 'src/a.ts', addedLines: 3, removedLines: 1 }]);
  assert.equal(page.changesFrom, version(2).gitSha, 'line counts compare with the version before the save');
  assert.equal(saved.commentEntry.state, 'present');
  assert.equal(Object.hasOwn(saved.commentEntry, 'fileList'), false);
  assert.deepEqual(warnings, []);
});

test('a checked save (deploy, mode switch, first version) gets its entry too, with the files that really changed', async t => {
  const flat = files => new Map(Object.entries(files).map(([path, blob]) => [path, { mode: '100644', blob }]));
  const before = flat({ 'src/a.ts': sha('1') }), after = flat({ 'src/a.ts': sha('2') });
  const page = makePage({ pending: ['src/a.ts'] });
  const { client } = clientOn(page, t);
  client._flatTrees = async () => [new Map([...after, ['pnpm-lock.yaml', { mode: '100644', blob: sha('3') }]]), before];
  client._sandboxGit = () => ({ head: async () => sha('c'), reaches: async () => true });
  client._fileBridge = async () => ({ dispose: async () => {} });
  let statuses = 0;
  client.projectStatus = async () => {
    const persistence = (await client._driftState()).state;
    return statuses++ ? { persistence, head: persistence.savedVersion, treeSource: 'saved-version', makeFlat: after, workingFlat: after, makeTree: sha('e'), workingTree: sha('e') }
      : { persistence, head: persistence.savedVersion, treeSource: 'saved-version', makeFlat: before, workingFlat: after, makeTree: sha('d'), workingTree: sha('e') };
  };
  const saved = await client.saveCheckedVersion('deploy', ['src/a.ts'], { listed: true });
  assert.equal(saved.commentEntry.state, 'present');
  assert.equal(Object.hasOwn(saved.commentEntry, 'fileList'), false);
  assert.equal(saved.compared, undefined);
  assert.equal(saved.threadId, undefined);
  assert.deepEqual(page.turns.at(-1).changedFiles, [{ path: 'pnpm-lock.yaml' }, { path: 'src/a.ts', addedLines: 3, removedLines: 1 }],
    'the saved trees decide, so a file Make rewrote itself is named too');
  assert.equal(page.creates.length, 1);

  // An override can replace a version whose git objects are gone.
  const lost = makePage({ pending: ['src/a.ts'] });
  const second = clientOn(lost, t).client;
  Object.assign(second, { _sandboxGit: client._sandboxGit, _fileBridge: client._fileBridge, _flatTrees: async () => { throw gone(version(2).gitSha); } });
  let reads = 0;
  second.projectStatus = async () => {
    const persistence = (await second._driftState()).state;
    return { persistence, head: persistence.savedVersion, treeSource: 'saved-version', makeFlat: reads++ ? after : before, workingFlat: after, makeTree: sha('e'), workingTree: sha('e') };
  };
  assert.equal((await second.saveCheckedVersion('deploy', ['src/a.ts'], { listed: true })).commentEntry.state, 'present');
  assert.deepEqual(lost.turns.at(-1).changedFiles, [], 'the save compared with another base, so its list may name unchanged files');
});

// Each of these leaves a good save and says what is wrong with the entry.
const afterSave = [
  ['no function matches', { candidates: 0 }, 'missing', /unsupported Make build: 0 functions/],
  ['two functions match', { candidates: 2 }, 'missing', /unsupported Make build: 2 functions/],
  ['the module wiring changed', { wiring: 'commitAndAppendMessages: getCurrentFileName:' }, 'missing', /unsupported Make build: 0/],
  ['the function takes other arguments', { native: async (user, files) => 'manual edit: created version missing' + user + files }, 'missing', /unsupported Make build: 0/],
  ['Make throws before asking for the version', { beforeCallback: true }, 'missing', /migration in progress/],
  ['Make asks for a version of another chat', { callbackThread: 'other' }, 'missing', /createVersion threw/],
  ['an AI turn runs', { busy: true }, 'missing', /AI turn is running/],
  ['Make fails after it has the version', { lostBefore: true }, 'unknown', /db commit failed/],
];
test('a first save with edited existing files gets its entry only when the saved version is verified', async t => {
  const file = (mode, blob) => ({ mode, blob: sha(blob) });
  const unchanged = ['src/unchanged.ts', file('100644', '4')];
  const from = new Map([['src/App.tsx', file('100755', '1')], unchanged]);
  const read = new Map([['src/App.tsx', file('100644', '2')], unchanged]);
  const kept = new Map([['src/App.tsx', file('100755', '2')], unchanged]);
  for (const [saved, verified] of [[kept, true], [read, false], [new Map([['src/App.tsx', file('100755', '3')], unchanged]), false]]) {
    const page = makePage({ versions: [], entries: [] });
    page.messages.push({ id: 'request', userId: ME });
    const { client } = clientOn(page, t);
    client._driftState = async () => ({ state: { mode: 'git', hasBaseline: page.versions.length > 0, isLoading: false, error: false,
      savedVersion: page.versions.at(-1)?.gitSha ?? null, pendingPaths: [], pendingCount: 0 } });
    client._fileBridge = async () => ({ dispose: async () => {} });
    client._sandboxGit = () => ({ head: async () => sha('9'), reaches: async () => true, commitTree: async () => 'tree', flatten: async () => from });
    client._flatTrees = async commits => commits.map((_, index) => index ? from : saved);
    client.projectStatus = async () => {
      const { state: persistence } = await client._driftState();
      return page.versions.length
        ? { persistence, head: persistence.savedVersion, treeSource: 'saved-version', makeFlat: saved, workingFlat: saved, makeTree: treeOf(saved), workingTree: treeOf(saved) }
        : { persistence, head: sha('9'), treeSource: 'sandbox-head', makeFlat: from, workingFlat: read, makeTree: treeOf(from), workingTree: treeOf(read) };
    };
    const outcome = await client.saveFirstVersion('First', ['src/App.tsx'], { since: sha('9') }).catch(error => error);
    assert.equal(page.creates.length, 1);
    assert.equal(page.nativeCalls, verified ? 1 : 0);
    if (verified) {
      assert.equal(outcome.commentEntry.state, 'present');
      assert.equal(Object.hasOwn(outcome.commentEntry, 'fileList'), false);
      assert.deepEqual([page.turns.length, page.turns[0].makeVersion.id], [1, outcome.versionId]);
      assert.deepEqual(page.turns[0].changedFiles, [{ path: 'src/App.tsx' }, { path: 'src/unchanged.ts' }]);
      assert.equal(page.changesFrom, undefined);
    } else {
      assert.match(outcome.message, /was created but its baseline or tree was not verified/);
      assert.equal(outcome.version.commentEntry.state, 'unknown');
      assert.equal(page.turns.length, 0);
    }
  }
});

for (const [name, options, expected, reason] of afterSave) {
  test(`the save stays good when ${name}`, async t => {
    const page = makePage({ pending: ['src/a.ts'], ...options });
    const { client, home, warnings } = clientOn(page, t);
    client.timeoutMs = 1200;
    const turns = page.turns.length;
    const saved = await client.saveVersion('Edit', ['src/a.ts']);
    assert.equal(saved.versionNumber, 3);
    assert.equal(saved.commentEntry.state, expected);
    assert.match(saved.commentEntry.reason, reason);
    assert.equal(page.creates.length, 1, 'never a second version');
    assert.equal(page.turns.length, turns);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], expected === 'missing' ? /^Saved version 3\. Comments: OFF.*make comments repair --file ScratchKey$/ : /^Saved version 3\. Comments: unknown/);
    if (expected === 'unknown') assert.equal(readAttempt(KEY, home).state, 'unresolved');
  });
}

test('a late entry and a lost answer are confirmed by reading back, with one call', async t => {
  for (const options of [{ delay: 700 }, { lostAfter: true }, { twice: true }, { dropReply: expression => expression.includes('"type":"append"') }]) {
    const page = makePage({ pending: ['src/a.ts'], ...options });
    const { client, home } = clientOn(page, t);
    const saved = await client.saveVersion('Edit', ['src/a.ts']);
    assert.equal(saved.commentEntry.state, 'present');
    assert.equal(page.nativeCalls, 1);
    assert.equal(readAttempt(KEY, home).state, 'present');
  }
});

test('a failed or uncertain save never adds an entry', async t => {
  const page = makePage({ pending: ['src/a.ts'], createFails: true });
  const { client, home } = clientOn(page, t);
  await assert.rejects(client.saveVersion('Edit', ['src/a.ts']), /create lost|uncertain/);
  assert.equal(page.creates.length, 1);
  assert.equal(page.nativeCalls, 0);
  assert.equal(readAttempt(KEY, home), null);

  const unverified = makePage({ pending: ['src/a.ts'] });
  const second = clientOn(unverified, t);
  const durable = second.client._durable;
  second.client._durable = async (...args) => { const made = await durable(...args); unverified.pending = ['src/other.ts']; return made; };
  const failed = await second.client.saveVersion('Edit', ['src/a.ts']).catch(cause => cause);
  assert.equal(failed.version.versionNumber, 3);
  assert.deepEqual({ state: failed.version.commentEntry.state, calls: unverified.nativeCalls, thread: failed.version.threadId }, { state: 'unknown', calls: 0, thread: undefined });
});

test('saves and repairs of one file exclude each other, and an expired lock is taken over', async t => {
  const page = makePage({ pending: ['src/a.ts'] });
  const { client, home } = clientOn(page, t);
  const { releaseDeployLock } = await import('../src/make-deploy-lock.js');
  const held = acquireDeployLock(saveLockKey(KEY), { home });
  await assert.rejects(client.saveVersion('Edit', ['src/a.ts']), error => error.code === 'MAKE_SAVE_LOCKED' && /nothing was saved/.test(error.message));
  await assert.rejects(client.repairCommentEntry({ apply: true }), { code: 'MAKE_SAVE_LOCKED' });
  assert.equal(page.creates.length + page.nativeCalls, 0);
  releaseDeployLock(held);
  // A deploy holds its own lease while it saves: a save inside it still works, a repair does not.
  const deploy = acquireDeployLock(KEY, { home });
  await assert.rejects(client.repairCommentEntry({ apply: true }), /make deploy is running/);
  assert.equal((await client.saveVersion('Edit', ['src/a.ts'])).commentEntry.state, 'present');
  releaseDeployLock(deploy);
  acquireDeployLock(saveLockKey(KEY), { home, leaseMs: 100 });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await client.repairCommentEntry({ apply: true })).applied, false);
});

// Make's sandbox as it is after a restart: the real tree reader over only the
// commits still there.
const gone = commit => new Error(`Make sandbox git object ${commit} is missing.`);
const TREE = new Map([['src/a.ts', { blob: sha('1'), mode: '100644' }]]);
const holding = (client, commits, failure) => {
  delete client._flatTrees;
  client._fileBridge = async () => { if (failure) throw new Error(failure); return { dispose: async () => {} }; };
  client._sandboxGit = () => ({ flatten: async () => TREE,
    commitTree: async commit => { if (!commits.includes(commit)) throw gone(commit); return commit; } });
};

const repairable = (page, t, options) => {
  const made = clientOn(page, t, options);
  const flat = new Map([['src/a.ts', { blob: sha('1'), mode: '100644' }]]);
  made.client.projectStatus = async () => ({ treeSource: 'saved-version', savedMissing: false, persistence: { mode: 'git', hasBaseline: true,
    savedVersion: page.versions.at(-1).gitSha, pendingPaths: [...page.pending], pendingCount: page.pending.length, isLoading: false, error: page.stateError ?? false }, makeFlat: flat, workingFlat: page.edited ? new Map([['src/a.ts', { blob: sha('9'), mode: '100644' }]]) : flat });
  made.client.reloadPage = async () => { page.reloads = (page.reloads ?? 0) + 1; page.onReload?.(); };
  return made;
};

test('repair shows who will be named, then adds one entry for the newest version and nothing else', async t => {
  const page = makePage();
  const { client, home } = repairable(page, t);
  const dry = await client.repairCommentEntry();
  assert.equal(dry.applied, false);
  assert.equal(Object.hasOwn(dry, 'fileList'), false);
  assert.equal(dry.signedInAs, 'Test Person');
  assert.match(dry.summary, /Dry run.*version 2 \(1 changed file\(s\)\).*Test Person, who may not be the one who saved it/);
  assert.deepEqual(dry.changedFiles, [{ path: 'src/a.ts', addedLines: 3, removedLines: 1 }]);
  assert.deepEqual([page.nativeCalls, page.turns.length, readAttempt(KEY, home)], [0, 1, null]);
  assert.equal(JSON.stringify(dry).includes('secret'), false);

  const done = await client.repairCommentEntry({ apply: true });
  assert.equal(done.applied, true);
  assert.equal(Object.hasOwn(done.commentEntry, 'fileList'), false);
  assert.deepEqual(page.turns.at(-1).makeVersion, { id: 'id-2', versionNumber: 2, gitSha: version(2).gitSha });
  const again = await client.repairCommentEntry({ apply: true });
  assert.equal(again.applied, false);
  assert.match(again.summary, /Nothing to do/);
  assert.deepEqual([page.nativeCalls, page.creates.length, page.turns.length], [1, 0, 2]);
});

test('repair leaves out line counts that an unsaved edit would change', async t => {
  const { client } = repairable(makePage({ edited: true }), t);
  assert.deepEqual((await client.repairCommentEntry()).changedFiles, [{ path: 'src/a.ts' }]);
});

test('an attempt without a clear answer is never repeated by itself', async t => {
  const page = makePage({ lostBefore: true });
  const { client, home } = repairable(page, t);
  client.timeoutMs = 1200;
  await assert.rejects(client.repairCommentEntry({ apply: true }), { code: 'MAKE_COMMENTS_NOT_ADDED' });
  assert.equal(readAttempt(KEY, home).state, 'unresolved');
  page.lostBefore = false;
  await assert.rejects(client.repairCommentEntry({ apply: true }), error => error.code === 'MAKE_COMMENTS_UNRESOLVED' && /--retry-unresolved/.test(error.message));
  assert.equal((await client.repairCommentEntry()).earlierAttempt, 'unresolved');
  assert.equal(page.nativeCalls, 1);
  // The reload can show that the first attempt did arrive.
  page.onReload = () => page.append(version(2));
  const arrived = await client.repairCommentEntry({ apply: true, retryUnresolved: true });
  assert.deepEqual([arrived.applied, page.nativeCalls, page.reloads], [false, 1, 1]);
  // A crash right after the record counts as unresolved too; after a reload it is retried once.
  page.onReload = undefined;
  page.turns.pop();
  writeAttempt({ ...readAttempt(KEY, home), state: 'attempted' }, home);
  await assert.rejects(client.repairCommentEntry({ apply: true }), { code: 'MAKE_COMMENTS_UNRESOLVED' });
  assert.equal((await client.repairCommentEntry({ apply: true, retryUnresolved: true })).applied, true);
  assert.deepEqual([page.nativeCalls, page.reloads], [2, 2]);
});

test('repair adds an entry without files when the version before is gone, and says so', async t => {
  for (const options of [{}, { lostAfter: true }, { dropReply: expression => expression.includes('"type":"append"') }]) {
    const page = makePage(options);
    const { client, home } = repairable(page, t);
    holding(client, [version(2).gitSha]);
    const dry = await client.repairCommentEntry();
    assert.deepEqual([dry.applied, dry.changedFiles, dry.fileList, page.nativeCalls, readAttempt(KEY, home)], [false, [], 'none', 0, null]);
    assert.match(dry.summary, /names no files.*version before.*no longer in Make's sandbox/);
    assert.equal(page.changesFrom, undefined, 'Make is not asked for a list against a commit it no longer has');
    const done = await client.repairCommentEntry({ apply: true });
    assert.deepEqual([done.applied, done.commentEntry.state, done.commentEntry.fileList], [true, 'present', 'none']);
    assert.match(done.summary, /names no files.*commenting UI unverified|commenting UI unverified.*names no files/s);
    assert.deepEqual([page.turns.at(-1).makeVersion.id, page.turns.at(-1).changedFiles], ['id-2', []]);
    assert.equal((await client.repairCommentEntry({ apply: true })).applied, false);
    assert.deepEqual([page.nativeCalls, page.creates.length, page.turns.length], [1, 0, 2]);
  }
});

const NOT_GONE = [
  ['the newest commit is missing', [version(1).gitSha]],
  ['both commits are missing', []],
  ['there is no connection', [version(1).gitSha, version(2).gitSha], 'No Make filesystem connection was observed; no files were written.'],
  ['Make changed during the read', [version(1).gitSha, version(2).gitSha], 'Make state changed while reading its git objects.'],
  ['another object of the version before is missing', [version(1).gitSha, version(2).gitSha], `Make sandbox git object ${sha('8')} is missing.`],
];
for (const [name, commits, failure] of NOT_GONE) {
  test(`repair adds nothing when ${name}`, async t => {
    const page = makePage();
    const { client } = repairable(page, t);
    holding(client, commits, failure);
    await assert.rejects(client.repairCommentEntry(), /is missing|connection|state changed/);
    await assert.rejects(client.repairCommentEntry({ apply: true }), { code: 'MAKE_COMMENTS_NOT_ADDED' });
    assert.deepEqual([page.nativeCalls, page.turns.length], [0, 1]);
  });
}

test('repair adds nothing when both versions name the same missing commit', async t => {
  const page = makePage({ versions: [version(1), version(2, { gitSha: version(1).gitSha })] });
  const { client } = repairable(page, t);
  holding(client, []);
  await assert.rejects(client.repairCommentEntry(), /is missing/);
  assert.equal(page.nativeCalls, 0);
});

test('a plain save whose version before is gone gets an entry without files, never the save list as a diff', async t => {
  const page = makePage({ pending: ['src/a.ts'] });
  const { client, warnings } = clientOn(page, t);
  holding(client, [version(3).gitSha]);
  const saved = await client.saveVersion('Edit', ['src/a.ts']);
  assert.deepEqual([saved.commentEntry.state, saved.commentEntry.fileList, page.turns.at(-1).changedFiles, page.creates.length], ['present', 'none', [], 1]);
  assert.match(warnings.join(), /names no files/);

  // A list with a stale pending path, and one that leaves out a file Make never lists.
  for (const list of [{ changedFiles: ['src/a.ts', 'src/stale.ts'] }, { changedFiles: [], unlistedFiles: [{ path: 'AGENTS.md' }] }]) {
    const other = makePage();
    const second = clientOn(other, t).client;
    holding(second, [version(3).gitSha]);
    second._saveVersion = async () => {
      other.versions.push(version(3));
      return { threadId: THREAD, versionId: 'id-3', versionNumber: 3, gitSha: version(3).gitSha, previousGitSha: version(2).gitSha, ...list };
    };
    const result = await second.saveVersion('Edit', ['src/a.ts']);
    assert.deepEqual([result.commentEntry.fileList, other.turns.at(-1).changedFiles, result.changedFiles], ['none', [], list.changedFiles]);
  }
});

test('a save uses a fallback only for the version before, never after another failure', async t => {
  const kinds = { saveVersion: '_saveVersion', saveCheckedVersion: '_saveCheckedVersion' };
  for (const [method, inner] of Object.entries(kinds)) {
    for (const [commits, failure, list] of [[[version(2).gitSha]], [[]], [[version(2).gitSha, version(3).gitSha], 'No Make filesystem connection was observed; no files were written.'],
      [[version(3).gitSha], undefined, 'none']]) {
      const page = makePage();
      const { client } = clientOn(page, t);
      holding(client, commits, failure);
      client[inner] = async () => {
        page.versions.push(version(3));
        return { threadId: THREAD, versionId: 'id-3', versionNumber: 3, gitSha: version(3).gitSha, previousGitSha: version(2).gitSha, changedFiles: ['src/a.ts'] };
      };
      const { commentEntry } = await client[method]('Edit', ['src/a.ts'], { listed: true });
      assert.deepEqual([commentEntry.state, commentEntry.fileList, page.nativeCalls], list ? ['present', list, 1] : ['missing', undefined, 0], `${method} ${commits.length} ${failure}`);
      if (list) {
        assert.deepEqual(page.turns.at(-1).changedFiles, []);
        assert.match(describeCommentEntry(commentEntry, KEY), /names no files/);
      }
    }
  }
});

test('a retry never reloads a tab that may hold unsaved work', async t => {
  for (const [options, reason] of [[{ edited: true }, /src\/a\.ts/], [{ pending: ['src/tab-only.ts'] }, /src\/tab-only\.ts/], [{ stateError: true }, /could not be read/]]) {
    const page = makePage(options);
    const { client, home } = repairable(page, t);
    writeAttempt({ fileKey: KEY, versionId: 'id-2', at: new Date().toISOString(), state: 'unresolved' }, home);
    await assert.rejects(client.repairCommentEntry({ apply: true, retryUnresolved: true }),
      error => error.code === 'MAKE_COMMENTS_UNSAVED' && reason.test(error.message));
    assert.deepEqual([page.reloads, page.nativeCalls, readAttempt(KEY, home).state], [undefined, 0, 'unresolved']);
  }
  // Without the saved version's own tree, projectStatus compares with the sandbox
  // head instead: that says nothing about unsaved work. Real status read here.
  for (const [commits, savedVersion, refused] of [[[sha('9')], version(2).gitSha, true], [[sha('9'), sha('7')], sha('7'), true], [[sha('9'), version(2).gitSha], version(2).gitSha, false]]) {
    const page = makePage();
    const { client, home } = repairable(page, t);
    delete client.projectStatus;
    holding(client, commits);
    const reader = client._sandboxGit();
    client._sandboxGit = () => ({ ...reader, head: async () => sha('9'), headRef: async () => 'ref: refs/heads/main', readFile: async () => null, checkpoint: async () => null });
    const state = { mode: 'git', hasBaseline: true, isLoading: false, error: false, savedVersion, pendingPaths: [], pendingCount: 0 };
    client._driftState = async () => ({ state });
    client.inventoryProject = async () => ({ state, inventory: new Map([['src/a.ts', { blob: sha('1'), sha256: 'x', bytes: 1 }]]), contents: new Map(), batches: 1, excluded: [] });
    writeAttempt({ fileKey: KEY, versionId: 'id-2', at: new Date().toISOString(), state: 'unresolved' }, home);
    const outcome = await client.repairCommentEntry({ apply: true, retryUnresolved: true }).catch(error => error);
    if (refused) assert.deepEqual([outcome.code, page.reloads, page.nativeCalls], ['MAKE_COMMENTS_UNSAVED', undefined, 0]);
    else assert.equal(page.reloads, 1, outcome.message);
  }
  // Unsaved work does not stop a first repair: it reloads nothing.
  const page = makePage({ edited: true });
  const { client } = repairable(page, t);
  assert.equal((await client.repairCommentEntry({ apply: true })).applied, true);
  assert.equal(page.reloads, undefined);
});

test('retry keeps unsaved Make config even when Make lists nothing pending', async t => {
  const page = makePage();
  const { client, home } = repairable(page, t);
  const status = client.projectStatus;
  client.projectStatus = async options => {
    const current = await status(options);
    return { ...current,
      makeFlat: new Map([...current.makeFlat, ['.figma/make/site.json', { blob: sha('1'), mode: '100644' }]]),
      workingFlat: new Map([...current.workingFlat, ['.figma/make/site.json', { blob: sha('2'), mode: '100644' }]]) };
  };
  writeAttempt({ fileKey: KEY, versionId: 'id-2', at: new Date().toISOString(), state: 'unresolved' }, home);
  await assert.rejects(client.repairCommentEntry({ apply: true, retryUnresolved: true }),
    error => error.code === 'MAKE_COMMENTS_UNSAVED' && error.message.includes('.figma/make/site.json'));
  assert.deepEqual([page.reloads, page.nativeCalls, readAttempt(KEY, home).state], [undefined, 0, 'unresolved']);
});

test('an entry that is there is not called proof that commenting works', () => {
  const text = describeCommentEntry({ state: 'present', versionNumber: 4 }, KEY);
  assert.match(text, /entry for version 4/);
  assert.match(text, /commenting UI unverified/);
  assert.doesNotMatch(text, /Comments: on/);
});

test('repair refuses when the page cannot prove the state', async t => {
  const cases = [
    [{ versions: [version(1), version(2, { thread: 'thread-2' })] }, /another Make chat/],
    [{ lists: [] }, /version list is not loaded/],
    [{ pagination: { hasMore: true } }, /not fully loaded/],
    [{ baseline: sha('7') }, /not the version this tab has as saved/],
    [{ versions: [version(1), { ...version(2), createdAt: version(1).createdAt }] }, /share the newest creation time/],
    [{ versions: [version(1), version(2, { gitSha: null })] }, /no git commit/],
  ];
  for (const [options, reason] of cases) {
    const page = makePage(options);
    const { client } = repairable(page, t);
    client.timeoutMs = 600;
    await assert.rejects(client.repairCommentEntry({ apply: true }), error => error.code === 'MAKE_COMMENTS_UNKNOWN' && reason.test(error.message), String(reason));
    assert.equal(page.nativeCalls, 0);
  }
});

test('a long chat is loaded page by page before the entry counts as missing', async t => {
  const page = makePage();
  let pages = 0;
  page.pagination = { hasMore: true, isLoading: false, loadNextPage() { if (++pages === 2) { page.append(version(2)); page.pagination.hasMore = false; } } };
  const { client } = clientOn(page, t);
  assert.equal((await client.commentEntryStatus()).state, 'present');
  assert.equal(pages, 2);
});

test('the entry is matched by its version fields, never by text', () => {
  const target = { threadId: THREAD, versionId: 'id-2', versionNumber: 2, gitSha: sha('c') };
  const read = { threadId: THREAD, newest: target, entries: [], complete: true };
  assert.equal(judgeEntry(read, target).state, 'missing');
  assert.equal(judgeEntry({ ...read, entries: [target] }, target).state, 'present');
  assert.equal(judgeEntry({ ...read, entries: [{ ...target, gitSha: sha('d') }] }, target).state, 'unknown');
  assert.equal(judgeEntry({ ...read, newest: { ...target, versionId: 'id-20' } }, target).state, 'unknown');
  assert.equal(judgeEntry({ ...read, complete: false }, target).state, 'unknown');
  assert.equal(judgeEntry(null, target).state, 'unknown');
});

test('a chat turn that lands between the check and the call stops the entry', async () => {
  const page = makePage();
  const target = { fileKey: KEY, threadId: THREAD, versionId: 'id-2', versionNumber: 2, gitSha: version(2).gitSha };
  page.versions.push(version(3));
  const reply = await onPage(page, () => commentEntryPageAction({ type: 'append', target, actorId: ME, changedFiles: [] }));
  assert.deepEqual([reply.status, page.nativeCalls], ['refused', 0]);
  assert.match(reply.reason, /moved on/);
  const other = makePage();
  assert.match((await onPage(other, () => commentEntryPageAction({ type: 'append', target, actorId: 'user-2', changedFiles: [] }))).reason, /Figma user/);
});

test('changed files come from the saved difference; unknown counts are left out', () => {
  assert.deepEqual(entryFiles(['b.ts', 'a.ts', 'c.png', 'd.ts'], [{ path: '/a.ts', addedLines: 2, removedLines: 0 }, { path: 'b.ts', addedLines: 1 },
    { path: 'c.png', isBinaryFile: true }, { path: 'unrelated.ts', addedLines: 9, removedLines: 9 }]),
  [{ path: 'a.ts', addedLines: 2, removedLines: 0 }, { path: 'b.ts' }, { path: 'c.png', isBinaryFile: true }, { path: 'd.ts' }]);
  assert.match(describeCommentEntry({ state: 'unknown' }, KEY), /make comments status --file ScratchKey$/);
});

// One new saver that calls createVersion by itself would bring the fault back.
test('only the shared save step creates Make versions', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = readdirSync(src, { recursive: true }).map(String).filter(name => name.endsWith('.js'));
  const calling = pattern => files.filter(name => pattern.test(readFileSync(join(src, name), 'utf8'))).sort();
  assert.deepEqual(calling(/\.createVersion\(/), ['make-durable.js']);
  assert.deepEqual(calling(/type: 'save'/), ['make-client.js']);
  const client = readFileSync(join(src, 'make-client.js'), 'utf8');
  for (const name of ['_saveVersion', '_saveCheckedVersion']) {
    assert.equal(client.match(new RegExp(`this\\.${name}\\(`, 'g')).length, 1);
    assert.match(client, new RegExp(`saveWithEntry\\(this, \\(\\) => this\\.${name}\\(`));
  }
});

test('make comments: exit codes, the dry-run default and error codes', async () => {
  const proto = MakeClient.prototype;
  const original = Object.fromEntries(['connect', 'close', 'commentEntryStatus', 'repairCommentEntry'].map(name => [name, proto[name]]));
  const kept = { log: console.log, error: console.error, exitCode: process.exitCode };
  const calls = [];
  let out = '', err = '';
  const comments = program.commands.find(c => c.name() === 'make').commands.find(c => c.name() === 'comments');
  const run = async (...args) => {
    out = err = '';
    process.exitCode = undefined;
    for (const command of comments.commands) for (const key of ['apply', 'retryUnresolved']) command.setOptionValue(key, undefined);
    await program.parseAsync(['node', 'figma-cli', 'make', 'comments', ...args, '--file', KEY], { from: 'node' });
    return process.exitCode ?? 0;
  };
  proto.connect = async function () { this.fileKey = KEY; };
  proto.close = () => {};
  proto.repairCommentEntry = async options => { calls.push(options); return { applied: options.apply }; };
  console.log = line => { out += line; };
  console.error = line => { err += line; };
  try {
    for (const [state, code] of [['present', 0], ['missing', 2], ['unknown', 1]]) {
      proto.commentEntryStatus = async () => ({ state, versionNumber: 2 });
      assert.equal(await run('status'), code);
      assert.equal(JSON.parse(out).commentEntry.state, state);
    }
    assert.equal(await run('repair'), 0);
    assert.equal(await run('repair', '--apply'), 0);
    assert.equal(await run('repair', '--retry-unresolved'), 1);
    assert.match(err, /requires --apply/);
    assert.deepEqual(calls, [{ apply: false, retryUnresolved: false }, { apply: true, retryUnresolved: false }]);
    proto.repairCommentEntry = async () => { throw Object.assign(new Error('not confirmed'), { code: 'MAKE_COMMENTS_NOT_ADDED', commentEntry: { state: 'unknown' } }); };
    assert.equal(await run('repair', '--apply'), 1);
    assert.deepEqual(JSON.parse(err), { error: 'not confirmed', code: 'MAKE_COMMENTS_NOT_ADDED', commentEntry: { state: 'unknown' } });
  } finally {
    Object.assign(proto, original);
    Object.assign(console, { log: kept.log, error: kept.error });
    process.exitCode = kept.exitCode;
  }
});
