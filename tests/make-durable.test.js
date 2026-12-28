import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MakeClient } from '../src/make-client.js';
import { gitBlobSha } from '../src/git-tree.js';
import { classifyPending, savedBaseline } from '../src/make-checkpoint.js';
import { treeOf } from '../src/make-project.js';
import { scratchBaselineProblem } from './live/make-tracker-lag.mjs';
import { makeDurablePageAction, requireExactPending, requireFirstVersionPending, requireGitMode } from '../src/make-durable.js';

// Saves keep a lock and a record in the home folder; never in a real one here.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(tmpdir(), 'make-durable-'));

const hash = text => createHash('sha256').update(text).digest('hex');
const base = 'a'.repeat(40);
const next = 'b'.repeat(40);
const state = (paths = []) => ({ mode: 'git', hasBaseline: true, savedVersion: base,
  pendingCount: paths.length, pendingPaths: paths, isLoading: false, error: false });

const stalePath = 'guidelines/components/contained-image.md';
const releasePath = 'public/atomicaui/7.1.1/manifest.json';
function pendingFixture({ changed = false, missing = false, extra = null, checkpoint = false, vfs = 'saved',
  pending = [stalePath], written = [] } = {}) {
  const blob = gitBlobSha(Buffer.from('saved'));
  const saved = new Map([[stalePath, { blob, mode: '100644' }]]);
  const working = new Map([[stalePath, { blob: changed ? gitBlobSha(Buffer.from('edit')) : blob, mode: '100644' }]]);
  if (missing) saved.delete(stalePath);
  if (extra) working.set(extra, { blob: gitBlobSha(Buffer.from('rewritten')), mode: '100644' });
  for (const path of written) working.set(path, { blob: gitBlobSha(Buffer.from(`release ${path}`)), mode: '100644' });
  return { persistence: { ...state(pending), savedVersion: next }, makeFlat: saved, workingFlat: working,
    makeTree: treeOf(saved), workingTree: treeOf(working), treeSource: 'saved-version', savedMissing: false,
    pendingVfsBlobs: new Map(vfs === null ? [] : [[stalePath, gitBlobSha(Buffer.from(vfs))]]),
    head: checkpoint ? base : next, ...(checkpoint ? { headRef: 'ref: refs/heads/main',
      checkpoint: { sourceCommit: base, activeRef: 'refs/heads/main' } } : {}) };
}

test('a saved pending path is stale only with its own equal saved, working and client VFS content', () => {
  for (const checkpoint of [false, true]) {
    const equal = classifyPending(pendingFixture({ checkpoint }));
    assert.equal(equal.verified, true);
    assert.deepEqual(equal.stalePaths, [stalePath]);
    assert.deepEqual(equal.pendingPaths, []);
  }
  for (const variation of [{ changed: true }, { missing: true }]) {
    const pending = classifyPending(pendingFixture(variation));
    assert.deepEqual([pending.pendingPaths, pending.stalePaths], [[stalePath], []]);
  }
  assert.deepEqual(classifyPending(pendingFixture({ extra: 'pnpm-lock.yaml' })),
    { pendingPaths: [], stalePaths: [stalePath], verified: true }, 'an unlisted lockfile Make rewrote neither proves nor blocks it');
  for (const vfs of ['edit', null]) {
    const unsavedInEditor = classifyPending(pendingFixture({ vfs }));
    assert.deepEqual(unsavedInEditor.pendingPaths, [stalePath], 'a client VFS edit the sandbox has not caught up with stays pending');
    assert.deepEqual(unsavedInEditor.stalePaths, []);
  }
  const absentWorking = pendingFixture();
  absentWorking.workingFlat.delete(stalePath);
  absentWorking.workingTree = treeOf(absentWorking.workingFlat);
  assert.deepEqual(classifyPending(absentWorking).pendingPaths, [stalePath]);
  const missingObject = pendingFixture();
  missingObject.savedMissing = true;
  assert.equal(classifyPending(missingObject).verified, false);
  const modeChanged = pendingFixture();
  modeChanged.workingFlat.get(stalePath).mode = '100755';
  modeChanged.workingTree = treeOf(modeChanged.workingFlat);
  assert.deepEqual(classifyPending(modeChanged).pendingPaths, [stalePath]);
});

test('beside unsaved writes, a stale path is proven by its own saved, working and client VFS content', () => {
  const listed = { pending: [stalePath, releasePath], written: [releasePath] };
  const written = classifyPending(pendingFixture(listed));
  assert.deepEqual(written, { pendingPaths: [releasePath], stalePaths: [stalePath], verified: true });
  assert.deepEqual(classifyPending(pendingFixture({ ...listed, extra: 'pnpm-lock.yaml' })), written);
  assert.deepEqual(classifyPending(pendingFixture({ ...listed, changed: true })),
    { pendingPaths: [stalePath, releasePath], stalePaths: [], verified: true });
  assert.deepEqual(classifyPending(pendingFixture({ ...listed, vfs: 'edit', extra: 'pnpm-lock.yaml' })).pendingPaths, [stalePath, releasePath]);
});

// A write or delete must never click a file in Make's editor: the client's
// select and read paths throw, and the editor is only inspected. `editor` is the
// state of the mounted editor; `content` (a value or a function) is its buffer.
function mountEditor(client, editor, content) {
  const actions = [];
  const deny = async () => { throw new Error('a durable write must not select a file in the editor'); };
  client._select = deny;
  client._read = deny;
  client._editor = async action => {
    actions.push(action.type);
    if (action.type === 'inspect') return typeof editor === 'function' ? editor() : editor;
    if (action.type === 'read-mounted') return { content: typeof content === 'function' ? content() : content };
    throw new Error(`unexpected editor action ${action.type}`);
  };
  return actions;
}

function fakeClient({ original = null, paths = [], post = state(paths), version, status } = {}) {
  const calls = [];
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  client.fileKey = 'ScratchKey';
  // As in production, a second operation is refused while one is running.
  let running = false;
  client._operation = async fn => {
    if (running) throw new Error('A Make operation is already running on this client.');
    running = true;
    try { return await fn(Date.now() + 5000); } finally { running = false; }
  };
  client.projectStatus = options => client._operation(async () => {
    calls.push(['projectStatus', options]);
    return typeof status === 'function' ? status() : status ?? { persistence: post };
  });
  client._ensureCode = async () => ({ busy: false, offline: false, readOnly: false });
  client._driftState = async () => ({ state: post });
  client._sourceTree = async () => [{ kind: 'folder', path: 'src' }];
  client._durableAgreement = async (path, content) => calls.push(['agreement', path, content]);
  client._backup = async (path, content) => { calls.push(['backup', path, content]); return '/private/backup'; };
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._sandboxGit = () => ({ commitTree: async () => 'saved',
    flatten: async () => ({ get: () => original === null ? null : { blob: gitBlobSha(Buffer.from(original)) } }) });
  let current = original;
  const tracked = path => {
    if (!post.hasBaseline || path.split('/').some(part => part.startsWith('.')) ||
        ['AGENTS.md', 'CLAUDE.md', 'pnpm-lock.yaml', 'package-lock.json'].includes(path)) return;
    const pending = new Set(post.pendingPaths);
    if (current === original) pending.delete(path); else pending.add(path);
    post = { ...post, pendingPaths: [...pending].sort(), pendingCount: pending.size };
  };
  client._durable = async action => {
    calls.push([action.type, action.path || action.title]);
    if (action.type === 'read') return { exists: current !== null, content: current };
    if (action.type === 'write') { current = action.content; tracked(action.path); return { accepted: true }; }
    if (action.type === 'delete') { current = null; tracked(action.path); return { accepted: true }; }
    if (action.type === 'save') return version;
  };
  client._bridgeRead = async () => {
    if (current === null) throw new Error('missing');
    return { content: current };
  };
  client._sandboxAbsent = async () => current === null;
  return { client, calls };
}

test('durable operations refuse snapshot mode and unknown baseline', () => {
  assert.throws(() => requireGitMode({ ...state(), mode: 'snapshot' }), /Snapshot-mode/);
  assert.throws(() => requireGitMode({ ...state(), hasBaseline: false }), /unverified/);
});

test('write checks SHA before backing up and writing', async () => {
  const { client, calls } = fakeClient({ original: 'old' });
  await assert.rejects(client.writeDurable('src/App.tsx', 'new', { expectedSha256: hash('other') }), /SHA-256/);
  assert.equal(calls.some(call => call[0] === 'backup' || call[0] === 'write'), false);
});

test('replacement backs up old bytes, invokes VFS and verifies agreement', async () => {
  const { client, calls } = fakeClient({ original: 'old' });
  const result = await client.writeDurable('src/App.tsx', 'new', { expectedSha256: hash('old') });
  assert.equal(result.backupPath, '/private/backup');
  assert.equal(result.sha256, hash('new'));
  assert.deepEqual(calls.filter(call => ['backup', 'write', 'agreement'].includes(call[0])), [
    ['agreement', 'src/App.tsx', 'old'], ['backup', 'src/App.tsx', 'old'],
    ['write', 'src/App.tsx'], ['agreement', 'src/App.tsx', 'new'],
  ]);
});

test('replacement agrees through a mounted editor of the file and never selects', async () => {
  for (const mounted of [true, false]) {
    const { client } = fakeClient({ original: 'old' });
    // Exercise the real agreement path instead of fakeClient's agreement stub.
    client._durableAgreement = MakeClient.prototype._durableAgreement;
    client._sourceTree = async () => [{ kind: 'file', path: 'src/App.tsx' }];
    client._fileBridge = async () => ({ dispose: async () => {} });
    let current = 'old';
    client._driftState = async () => ({ state: state(current === 'old' ? [] : ['src/App.tsx']) });
    client._durable = async action => {
      if (action.type === 'read') return { exists: true, content: current };
      if (action.type === 'write') { current = action.content; return { accepted: true }; }
    };
    client._bridgeRead = async () => ({ content: current });
    const actions = mountEditor(client, { editorCount: 1, editorPath: mounted ? 'src/App.tsx' : 'src/Other.tsx' }, () => current);
    const result = await client.writeDurable('src/App.tsx', 'new', { expectedSha256: hash('old') });
    assert.equal(result.verification, mounted ? 'editor-tree-vfs-sandbox-matched' : 'tree-vfs-sandbox-matched');
    assert.deepEqual(actions.filter(type => type !== 'inspect' && type !== 'read-mounted'), []);
    assert.equal(actions.includes('read-mounted'), mounted);
  }
});

test('new file verifies absence and read-back; delete keeps backup', async () => {
  const added = fakeClient();
  const result = await added.client.writeDurable('src/new.ts', 'hello');
  assert.equal(result.backupPath, null);
  assert.deepEqual(added.calls.filter(call => call[0] === 'agreement'), [
    ['agreement', 'src/new.ts', null], ['agreement', 'src/new.ts', 'hello'],
  ]);
  const removed = fakeClient({ original: 'old' });
  const deletion = await removed.client.deleteDurable('src/old.ts', { expectedSha256: hash('old') });
  assert.equal(deletion.backupPath, '/private/backup');
  assert.ok(removed.calls.some(call => call[0] === 'agreement' && call[2] === null));
});

test('a new durable write authorizes only its own tree insertion after the VFS write', async () => {
  const { client } = fakeClient();
  const beforeEntries = [{ path: 'src', kind: 'folder', level: 1, top: 0 }];
  const beforeRows = [{ name: 'src', kind: 'folder', level: 1, top: 0, height: 32 }];
  let authorization;
  client._durableAgreement = async (_path, content, _deadline, options) => {
    if (content === null) {
      options.treeState.entries = beforeEntries;
      options.treeState.rows = beforeRows;
    } else authorization = options.expectedChange;
    return 'matched';
  };
  await client.writeDurable('src/new.ts', 'hello');
  assert.deepEqual(authorization, { beforeEntries, beforeRows, writtenPath: 'src/new.ts' });
});

test('a durable delete authorizes only its own tree removal after the VFS delete', async () => {
  const { client } = fakeClient({ original: 'old' });
  const beforeEntries = [{ path: 'src', kind: 'folder', level: 1, top: 0 }, { path: 'src/old.ts', kind: 'file', level: 2, top: 32 }];
  const beforeRows = [{ name: 'src', kind: 'folder', level: 1, top: 0, height: 32 },
    { name: 'old.ts', kind: 'file', level: 2, top: 32, height: 32 }];
  let authorization;
  client._durableAgreement = async (_path, content, _deadline, options) => {
    if (content === 'old') {
      options.treeState.entries = beforeEntries;
      options.treeState.rows = beforeRows;
    } else authorization = options.expectedChange;
    return 'matched';
  };
  await client.deleteDurable('src/old.ts', { expectedSha256: hash('old') });
  assert.deepEqual(authorization, { beforeEntries, beforeRows, removedPath: 'src/old.ts' });
});

test('save refuses unrelated pending changes before calling createVersion', async () => {
  const { client, calls } = fakeClient({ paths: ['src/ours.ts', 'src/other.ts'] });
  await assert.rejects(client.saveVersion('Save', ['src/ours.ts']), /unrelated/);
  assert.equal(calls.some(call => call[0] === 'save'), false);
  assert.throws(() => requireExactPending(state(['src/ours.ts']), ['src/ours.ts', 'src/ours.ts']), /unrelated/);
});

test('save records Make version ID, git SHA and expected changed files', async () => {
  const { client, calls } = fakeClient({ paths: ['src/ours.ts'],
    version: { id: 'version-id', versionNumber: 2, gitSha: next } });
  let reads = 0;
  client._driftState = async () => ({ state: reads++ < 1 ? state(['src/ours.ts']) :
    { ...state(), savedVersion: next } });
  const result = await client.saveVersion('Saved', ['src/ours.ts']);
  assert.deepEqual({ id: result.versionId, gitSha: result.gitSha, files: result.changedFiles },
    { id: 'version-id', gitSha: next, files: ['src/ours.ts'] });
  assert.deepEqual(calls.filter(call => call[0] === 'save'), [['save', 'Saved']]);
});

// Make saved the new file and kept listing it (AtomicAUI 7.1.1). The read-back
// leaves the save operation before it inventories content, so the real
// one-operation-at-a-time rule holds.
test('save finishes when a newly saved file remains in Make pending but matches the saved tree', async () => {
  const { client, calls } = fakeClient({ paths: [stalePath], status: () => pendingFixture({ checkpoint: true }),
    version: { id: 'version-id', versionNumber: 4, gitSha: next } });
  let reads = 0;
  client._driftState = async () => ({ state: reads++ === 0 ? state([stalePath]) :
    { ...state([stalePath]), savedVersion: next } });
  const result = await client.saveVersion('Saved', [stalePath]);
  assert.equal(result.verification, 'saved-version-clean-pending');
  assert.equal(result.gitSha, next);
  assert.deepEqual(calls.filter(call => call[0] === 'projectStatus'), [['projectStatus', { pendingContent: true }]]);
});

test('save reports a created version whose kept pending file differs from the saved content', async () => {
  const { client } = fakeClient({ paths: [stalePath], status: () => pendingFixture({ checkpoint: true, vfs: 'edit' }),
    version: { id: 'version-id', versionNumber: 4, gitSha: next } });
  let reads = 0;
  client._driftState = async () => ({ state: reads++ === 0 ? state([stalePath]) :
    { ...state([stalePath]), savedVersion: next } });
  const error = await client.saveVersion('Saved', [stalePath]).catch(cause => cause);
  assert.match(error.message, new RegExp(`version 4 \\(${next}\\) was created.*without a saved-content match`));
  assert.equal(error.version.gitSha, next);
});

// A release writes new files while Make still lists a path it already saved.
function staleSave({ workingP = 'saved', vfsP = 'saved', liveP = vfsP, lockfile = false } = {}) {
  const pending = [stalePath, releasePath];
  const extra = lockfile ? 'pnpm-lock.yaml' : null;
  const before = { ...pendingFixture({ pending, written: [releasePath], changed: workingP !== 'saved', vfs: vfsP, extra }),
    persistence: state(pending) };
  const after = pendingFixture({ written: [releasePath], extra });
  after.makeFlat = new Map(after.workingFlat);
  // createVersion keeps the lockfile Make's install replaced.
  if (extra) after.makeFlat.set(extra, { blob: gitBlobSha(Buffer.from('lockfile before install')), mode: '100644' });
  after.makeTree = treeOf(after.makeFlat);
  let saved = false;
  const { client } = fakeClient({ paths: pending, status: () => (saved ? after : before),
    version: { id: 'version-id', versionNumber: 5, gitSha: next } });
  client._driftState = async () => ({ state: saved ? { ...state([stalePath]), savedVersion: next } : state(pending) });
  const actions = [];
  client._durable = async action => {
    actions.push(action);
    if (action.type === 'read' && action.path === stalePath) {
      if (liveP instanceof Error) throw liveP;
      return { exists: true, content: liveP };
    }
    if (action.type === 'save') { saved = true; return { id: 'version-id', versionNumber: 5, gitSha: next }; }
    throw new Error(`unexpected ${action.type}`);
  };
  return { client, actions };
}

test('a release save sends Make its exact pending list when a listed path is re-verified as saved content', async () => {
  const { client, actions } = staleSave();
  // After the save Make keeps listing the path, as it did after AtomicAUI 7.1.1.
  const result = await client.saveVersion('AtomicAUI 7.1.1 library release', [releasePath]);
  const save = actions.find(action => action.type === 'save');
  assert.deepEqual(save.expectedPaths, [stalePath, releasePath], 'createVersion is sent the list Make shows');
  assert.equal(save.expectedGitSha, base);
  assert.deepEqual(result.changedFiles, [stalePath, releasePath]);
  assert.equal(result.verification, 'saved-version-clean-pending');
  const reads = actions.filter(action => action.type === 'read').map(action => action.path);
  assert.deepEqual(reads, [stalePath], 'the client VFS is read again immediately before createVersion');
  assert.ok(actions.findIndex(action => action.type === 'read') < actions.findIndex(action => action.type === 'save'));
});

test('a release save beside a lockfile Make reinstalled proves the listed path on its own, before and after createVersion', async () => {
  const { client, actions } = staleSave({ lockfile: true });
  const result = await client.saveVersion('AtomicAUI 7.1.1 library release', [releasePath]);
  assert.deepEqual(actions.find(action => action.type === 'save').expectedPaths, [stalePath, releasePath]);
  assert.deepEqual(result.changedFiles, [stalePath, releasePath]);
  assert.equal(result.gitSha, next);
});

test('a listed path edited before the save refuses before createVersion', async () => {
  for (const edit of [{ workingP: 'edit' }, { vfsP: 'edit' }, { liveP: 'edit' }, { workingP: 'edit', lockfile: true },
    { liveP: 'edit', lockfile: true }]) {
    const { client, actions } = staleSave(edit);
    await assert.rejects(client.saveVersion('AtomicAUI 7.1.1 library release', [releasePath]),
      edit.liveP ? /client VFS does not hold the saved content; version refused/ : /unrelated or missing pending changes/);
    assert.equal(actions.some(action => action.type === 'save'), false, JSON.stringify(edit));
  }
});

test('an unreadable listed path refuses before createVersion and is not reported as an edit', async () => {
  const { client, actions } = staleSave({ liveP: new Error(`Make client VFS entry is not a text file: /${stalePath}`) });
  const error = await client.saveVersion('AtomicAUI 7.1.1 library release', [releasePath]).catch(cause => cause);
  assert.match(error.message, /client VFS could not be read for .*contained-image\.md.*not a text file.*version refused/);
  assert.doesNotMatch(error.message, /does not hold the saved content/);
  assert.equal(actions.some(action => action.type === 'save'), false);
});

test('a save whose expected path is unchanged from the saved version proves only the other listed path', async () => {
  const other = 'src/App.tsx';
  const appBlob = gitBlobSha(Buffer.from('app'));
  const listed = [stalePath, other];
  const before = { ...pendingFixture(), persistence: state(listed) };
  before.makeFlat.set(other, { blob: appBlob, mode: '100644' });
  before.workingFlat.set(other, { blob: appBlob, mode: '100644' });
  before.pendingVfsBlobs.set(other, appBlob);
  let saved = false;
  const { client } = fakeClient({ paths: listed, status: before });
  client._driftState = async () => ({ state: saved ? { ...state(), savedVersion: next } : state(listed) });
  const actions = [];
  client._durable = async action => {
    actions.push(action);
    if (action.type === 'read') return { exists: true, content: 'saved' };
    if (action.type === 'save') { saved = true; return { id: 'version-id', versionNumber: 6, gitSha: next }; }
    throw new Error(`unexpected ${action.type}`);
  };
  const result = await client.saveVersion('Save', [other]);
  assert.deepEqual(actions.find(action => action.type === 'save').expectedPaths, listed);
  assert.deepEqual(actions.filter(action => action.type === 'read').map(action => action.path), [stalePath]);
  assert.deepEqual(result.changedFiles, listed);
});

test('save refuses an empty expected set before connecting to Make', () => {
  const { client, calls } = fakeClient();
  assert.throws(() => client.saveVersion('Empty', []), /exact expected changed-file set/);
  assert.equal(calls.length, 0);
});

test('save reports the created version when the clean baseline is not observed', async () => {
  const { client } = fakeClient({ paths: ['src/ours.ts'],
    version: { id: 'version-id', versionNumber: 4, gitSha: next } });
  client._operation = fn => fn(Date.now() + 300);
  const error = await client.saveVersion('Saved', ['src/ours.ts']).catch(cause => cause);
  assert.match(error.message, new RegExp(`version 4 \\(${next}\\) was created`));
  assert.deepEqual({ id: error.version.versionId, gitSha: error.version.gitSha, previous: error.version.previousGitSha },
    { id: 'version-id', gitSha: next, previous: base });
});

test('save keeps polling through transient post-save states', async () => {
  const { client } = fakeClient({ paths: ['src/ours.ts'],
    version: { id: 'version-id', versionNumber: 3, gitSha: next } });
  const states = [state(['src/ours.ts']), { ...state(['src/ours.ts']), isLoading: true }, null,
    { ...state(), savedVersion: null }, { ...state(), savedVersion: next }];
  client._driftState = async () => ({ state: states.length > 1 ? states.shift() : states[0] });
  const result = await client.saveVersion('Saved', ['src/ours.ts']);
  assert.equal(result.verification, 'saved-version-clean-pending');
  assert.equal(result.gitSha, next);
});

test('page action never invokes a save for a VFS read', async () => {
  const prior = globalThis.document;
  let saved = 0;
  const vfs = { writeFile() {}, deleteFile() {}, getFileEntryByPath: () => ({ asyncContents: Promise.resolve('hello') }) };
  const root = { memoizedProps: { vfs, state: { sandbox: { createVersion: () => { saved++; } } },
    chatController: { chatSdkState: { threadId: 'thread' } } }, child: null, sibling: null };
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': root }] };
  try {
    assert.deepEqual(await makeDurablePageAction({ type: 'read', path: 'src/a.ts' }), { exists: true, content: 'hello' });
    assert.equal(saved, 0);
  } finally { globalThis.document = prior; }
});

test('page-side VFS recheck refuses a concurrent change before mutation', async () => {
  const prior = globalThis.document;
  let writes = 0;
  const vfs = { writeFile: async () => { writes++; }, deleteFile: async () => {},
    getFileEntryByPath: () => ({ asyncContents: Promise.resolve('intervening edit') }) };
  const root = { memoizedProps: { vfs }, child: null, sibling: null };
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': root }] };
  try {
    const result = await makeDurablePageAction({ type: 'write', path: 'src/a.ts',
      expectedContent: 'old', content: 'new' });
    assert.match(result.refused, /changed/);
    assert.equal(writes, 0);
  } finally { globalThis.document = prior; }
});

test('read-back waits until VFS, sandbox, tree and editor agree', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'new' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'new' });
  client._sourceTree = async () => [{ kind: 'file', path: 'src/a.ts' }];
  let editorReads = 0;
  mountEditor(client, { editorCount: 1, editorPath: 'src/a.ts' }, () => ++editorReads === 1 ? 'old' : 'new');
  await client._durableAgreement('src/a.ts', 'new', Date.now() + 1000);
  assert.equal(editorReads, 2);
});

test('hidden-file read-back uses VFS and sandbox when Make omits dotfiles from its tree', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'sentinel' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'sentinel' });
  client._sourceTree = async () => [];
  const actions = mountEditor(client, { editorCount: 0 });
  assert.equal(await client._durableAgreement('src/vendor/atomic-aui/tokens/generated/.generated', 'sentinel', Date.now() + 1000),
    'vfs-sandbox-matched');
  assert.deepEqual(actions, [], 'a hidden file never consults the editor');
});

test('a root lockfile, which Make leaves out of its tree, reads back through VFS and sandbox', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'lock' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'lock' });
  client._sourceTree = async () => [];
  const actions = mountEditor(client, { editorCount: 0 });
  assert.equal(await client._durableAgreement('pnpm-lock.yaml', 'lock', Date.now() + 1000), 'vfs-sandbox-matched');
  await assert.rejects(client._durableAgreement('src/pnpm-lock.yaml', 'lock', Date.now() + 300), /tree absent/);
  assert.deepEqual(actions, [], 'a file outside the tree never consults the editor');
});

test('delete read-back requires a successful sandbox directory listing', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: false, content: null });
  client._fileBridge = async () => ({ dispose: async () => {}, invoke: async () => ({
    success: true, data: { path: 'code/src', files: [] },
  }) });
  client._sourceTree = async () => [];
  await client._durableAgreement('src/a.ts', null, Date.now() + 1000);
});

test('page-side save refuses unrelated pending paths before createVersion', async () => {
  const prior = globalThis.document;
  let saved = 0;
  const props = {
    codeFileChanges: { isGitSourceOfTruth: true, hasBaseline: true,
      baselineMakeVersionGitSha: base, changedFiles: [{ path: 'src/ours.ts' }, { path: 'src/other.ts' }],
      isLoading: false, error: null },
    state: { sandbox: { createVersion: async () => { saved++; return { id: 'v', versionNumber: 2, gitSha: next }; } } },
    chatController: { chatSdkState: { threadId: 'thread' } },
  };
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': { memoizedProps: props } }] };
  try {
    const result = await makeDurablePageAction({ type: 'save', title: 'Saved',
      expectedPaths: ['src/ours.ts'], expectedGitSha: base });
    assert.match(result.refused, /pending file set/);
    assert.equal(saved, 0);
    const accepted = await makeDurablePageAction({ type: 'save', title: 'Saved',
      expectedPaths: ['src/ours.ts', 'src/other.ts'], expectedGitSha: base });
    assert.deepEqual(accepted, { threadId: 'thread', id: 'v', versionNumber: 2, gitSha: next });
    assert.equal(saved, 1);
  } finally { globalThis.document = prior; }
});

// Synthetic Make page shapes for the save action. The earlier Make holds its
// workspace client at props.state.sandbox; current Make at props.workload,
// shared by several fibers, beside nested wrappers that only delegate to it.
const pending = { isGitSourceOfTruth: true, hasBaseline: true, baselineMakeVersionGitSha: base,
  changedFiles: [{ path: 'src/a.ts' }], isLoading: false, error: null };
class SyntheticWorkload {
  constructor(calls) { this.calls = calls; this.vfs = {}; }
  async createVersion(args) { this.calls.push(args); return { id: 'v', versionNumber: 2, gitSha: next }; }
}
function fiberChain(propsList) {
  const fibers = propsList.map(memoizedProps => ({ memoizedProps, child: null, sibling: null }));
  fibers.forEach((fiber, index) => { fiber.child = fibers[index + 1] || null; });
  return fibers[0];
}
async function pageSave(propsList) {
  const prior = globalThis.document;
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': fiberChain(propsList) }] };
  try { return await makeDurablePageAction({ type: 'save', title: 'Saved', expectedPaths: ['src/a.ts'], expectedGitSha: base }); }
  finally { globalThis.document = prior; }
}
const chat = threadId => ({ chatController: { chatSdkState: { threadId } } });
function currentMakeProps(workload, wrapperCalls) {
  const wrapper = { createVersion: (...args) => { wrapperCalls.push(args); return workload.createVersion(...args); } };
  return [{ value: { codeFileChanges: pending } }, { value: { access: wrapper } }, { runtime: { chat: wrapper, versions: wrapper } },
    { footerProps: { workload }, workload }, { workload }, chat('thread'), { value: { ...chat('thread'), threadId: 'thread' } }];
}

test('page-side save calls the current Make workload createVersion once with the thread and title', async () => {
  const calls = [], wrapperCalls = [];
  const result = await pageSave(currentMakeProps(new SyntheticWorkload(calls), wrapperCalls));
  assert.deepEqual(result, { threadId: 'thread', id: 'v', versionNumber: 2, gitSha: next });
  assert.deepEqual(calls, [{ threadId: 'thread', title: 'Saved' }]);
  assert.deepEqual(wrapperCalls, [], 'delegating wrappers are never called');
});

test('page-side save still calls the earlier Make state.sandbox createVersion once', async () => {
  const calls = [];
  const sandbox = new SyntheticWorkload(calls);
  assert.deepEqual(await pageSave([{ codeFileChanges: pending, state: { sandbox }, ...chat('thread') }]),
    { threadId: 'thread', id: 'v', versionNumber: 2, gitSha: next });
  assert.deepEqual(calls, [{ threadId: 'thread', title: 'Saved' }]);
  const same = [];
  const shared = new SyntheticWorkload(same);
  await pageSave([{ codeFileChanges: pending, state: { sandbox: shared } }, { workload: shared }, chat('thread')]);
  assert.equal(same.length, 1, 'one client under both holders is one client');
});

test('page-side save refuses an absent or ambiguous version function or thread without calling createVersion', async () => {
  const calls = [];
  const refused = /Make version function or thread is absent or ambiguous/;
  const workload = new SyntheticWorkload(calls);
  await assert.rejects(pageSave([{ codeFileChanges: pending, footerProps: { workload } }, chat('thread')]), refused,
    'a nested wrapper alone is not the workspace client');
  await assert.rejects(pageSave([{ codeFileChanges: pending, workload: {} }, chat('thread')]), refused);
  await assert.rejects(pageSave([{ codeFileChanges: pending, workload }, { workload: new SyntheticWorkload(calls) }, chat('thread')]), refused);
  await assert.rejects(pageSave([{ codeFileChanges: pending, workload }, { state: { sandbox: new SyntheticWorkload(calls) } }, chat('thread')]), refused);
  await assert.rejects(pageSave([{ codeFileChanges: pending, workload }]), refused);
  await assert.rejects(pageSave([{ codeFileChanges: pending, workload }, chat('thread'), chat('other')]), refused);
  assert.deepEqual(calls, []);
});

test('absence read-back lists the nearest existing ancestor of a new directory', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: false, content: null });
  const listed = [];
  client._fileBridge = async () => ({ dispose: async () => {}, invoke: async (_fn, [, data]) => {
    listed.push(data.path);
    // Live Make never answers fs/dir/list for a missing path; the bridge request times out.
    if (data.path !== 'code/src') throw new Error('Make filesystem request timed out; outcome is unknown.');
    return { success: true, data: { path: 'code/src', files: [{ name: 'App.tsx' }] } };
  } });
  client._sourceTree = async () => [];
  await client._durableAgreement('src/components/new/Foo.tsx', null, Date.now() + 1000);
  assert.deepEqual(listed, ['code/src/components/new', 'code/src/components', 'code/src']);
});

// A new-file write's ancestor check lists the tree first; the sandbox absence
// check then starts at the nearest folder that tree shows (R2).
function treeAbsenceClient(answers, tree) {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: false, content: null });
  const listed = [];
  client._fileBridge = async () => ({ dispose: async () => {}, invoke: async (_fn, [, data]) => {
    listed.push(data.path);
    const files = answers[data.path];
    if (!files) throw new Error('Make filesystem request timed out; outcome is unknown.');
    return { success: true, data: { path: data.path, files } };
  } });
  client._sourceTree = async () => tree;
  const treeState = { prefetched: { entries: [], rows: [], tree } };
  return { client, listed, treeState };
}
const folder = path => ({ kind: 'folder', path });

test('absence check starts at the nearest ancestor the tree shows, with no timed-out listing for new folders', async () => {
  const tree = [folder('src'), folder('src/components'), { kind: 'file', path: 'src/App.tsx' }];
  const { client, listed, treeState } = treeAbsenceClient({ 'code/src/components': [{ name: 'Button.tsx' }] }, tree);
  assert.equal(await client._durableAgreement('src/components/a/b/Foo.tsx', null, Date.now() + 1000, { treeState }),
    'tree-vfs-sandbox-delete-matched');
  assert.deepEqual(listed, ['code/src/components']);
});

test('absence check falls back to the walk-up when the tree-proven ancestor cannot be listed', async () => {
  const tree = [folder('src'), folder('src/components')];
  const { client, listed, treeState } = treeAbsenceClient({ 'code/src': [{ name: 'App.tsx' }] }, tree);
  assert.equal(await client._durableAgreement('src/components/a/b/Foo.tsx', null, Date.now() + 1000, { treeState }),
    'tree-vfs-sandbox-delete-matched');
  assert.deepEqual(listed, ['code/src/components', 'code/src/components/a/b', 'code/src/components/a', 'code/src/components',
    'code/src']);
});

test('absence check refuses when the tree-proven ancestor lists the next segment as an entry', async () => {
  const tree = [folder('src'), folder('src/components')];
  const { client, listed, treeState } = treeAbsenceClient({
    'code/src/components': [{ name: 'a' }], 'code/src/components/a': [{ name: 'b' }],
    'code/src/components/a/b': [{ name: 'Foo.tsx' }],
  }, tree);
  await assert.rejects(client._durableAgreement('src/components/a/b/Foo.tsx', null, Date.now() + 300, { treeState }),
    /timed out/);
  assert.deepEqual(listed.slice(0, 2), ['code/src/components', 'code/src/components/a/b']);
  assert.deepEqual([...new Set(listed.slice(2))], ['code/src/components/a/b']);
});

test('absence check refuses an entry only the tree-proven ancestor can list, after the walk-up', async () => {
  const tree = [folder('src'), folder('src/components')];
  const { client, listed } = treeAbsenceClient({ 'code/src/components': [{ name: 'a' }] }, tree);
  assert.equal(await client._sandboxAbsent(await client._fileBridge(), 'src/components/a/b/Foo.tsx', tree), false);
  assert.deepEqual(listed, ['code/src/components', 'code/src/components/a/b', 'code/src/components/a', 'code/src/components']);
});

test('absence check lists a tree-shown parent once, as it does without a tree', async () => {
  const tree = [folder('src'), folder('src/components')];
  const { client, listed, treeState } = treeAbsenceClient({
    'code/src': [{ name: 'components' }], 'code/src/components': [{ name: 'Button.tsx' }],
  }, tree);
  assert.equal(await client._durableAgreement('src/components/New.tsx', null, Date.now() + 1000, { treeState }),
    'tree-vfs-sandbox-delete-matched');
  assert.deepEqual(listed, ['code/src/components']);
});

test('absence check ignores a tree that shows no folder above the parent and keeps today\'s walk-up', async () => {
  const { client, listed } = treeAbsenceClient({ 'code/src': [{ name: 'App.tsx' }] }, []);
  assert.equal(await client._sandboxAbsent(await client._fileBridge(), 'src/x/y/Foo.tsx', [{ kind: 'file', path: 'src/App.tsx' }]), true);
  assert.deepEqual(listed, ['code/src/x/y', 'code/src/x', 'code/src']);
});

test('a missing-folder listing that Make never answers costs at most 5 s per level, not the whole budget', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 120000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: false, content: null });
  const requestTimeouts = [];
  client._fileBridge = async (deadline, { requestTimeoutMs = deadline - Date.now() - 1000 } = {}) => {
    requestTimeouts.push(requestTimeoutMs);
    return { dispose: async () => {}, invoke: async (_fn, [, data]) => {
      if (data.path === 'code/src') return { success: true, data: { path: 'code/src', files: [{ name: 'App.tsx' }] } };
      // Make never answers; the in-page timer rejects after requestTimeoutMs (scaled 1:1000 here).
      await new Promise(resolve => setTimeout(resolve, requestTimeoutMs / 1000));
      throw new Error('Make filesystem request timed out; outcome is unknown.');
    } };
  };
  client._sourceTree = async () => [];
  assert.equal(await client._durableAgreement('src/features/new/Panel.tsx', null, Date.now() + 120000),
    'tree-vfs-sandbox-delete-matched');
  assert.equal(requestTimeouts.length, 1);
  assert.ok(requestTimeouts[0] <= 5000, `absence probe request timeout ${requestTimeouts[0]} must stay short`);
});

test('absence read-back keeps waiting when an existing ancestor cannot be listed deeper', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: false, content: null });
  client._fileBridge = async () => ({ dispose: async () => {}, invoke: async (_fn, [, data]) => (data.path === 'code'
    ? { success: true, data: { path: 'code', files: [{ name: 'src' }] } } : { success: false }) });
  client._sourceTree = async () => [];
  await assert.rejects(client._durableAgreement('src/a.ts', null, Date.now() + 300), /timed out/);
});

test('save-version CLI requires an expected path before connecting', () => {
  const cli = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--port', '1', 'make', 'save-version', '--file', 'ExactKey', '--title', 'Empty'],
    { env: { ...process.env, FIGMA_CLI_NO_UPDATE_CHECK: '1' }, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--expected-path/);
  assert.doesNotMatch(result.stderr, /CDP|port/i);
});

test('a created version survives a focus-emulation cleanup failure', async () => {
  const sent = [];
  const client = new MakeClient({ timeoutMs: 5000, transport: { close() {}, evaluate: async () => true,
    send: async (method, params) => {
      sent.push(params.enabled);
      if (method === 'Emulation.setFocusEmulationEnabled' && params.enabled === false) throw new Error('renderer gone');
      return {};
    } } });
  client.fileKey = 'ScratchKey';
  const saved = { fileKey: 'ScratchKey', versionId: 'version-id', versionNumber: 5, gitSha: next };
  const error = await client._operation(async () => saved).catch(cause => cause);
  assert.match(error.message, /focus emulation could not be disabled.*version 5/);
  assert.equal(error.version, saved);
});

test('page-side save sees a provider that wraps codeFileChanges in value', async () => {
  const prior = globalThis.document;
  let saved = 0;
  const props = {
    value: { codeFileChanges: { isGitSourceOfTruth: true, hasBaseline: true,
      baselineMakeVersionGitSha: base, changedFiles: [{ path: 'src/ours.ts' }], isLoading: false, error: null } },
    state: { sandbox: { createVersion: async () => { saved++; return { id: 'v', versionNumber: 2, gitSha: next }; } } },
    chatController: { chatSdkState: { threadId: 'thread' } },
  };
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': { memoizedProps: props } }] };
  try {
    const result = await makeDurablePageAction({ type: 'save', title: 'Saved', expectedPaths: ['src/ours.ts'], expectedGitSha: base });
    assert.deepEqual(result, { threadId: 'thread', id: 'v', versionNumber: 2, gitSha: next });
    assert.equal(saved, 1);
  } finally { globalThis.document = prior; }
});

test('Markdown read-back accepts VFS, sandbox and tree when Make shows no editor', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: '# Workbench\n' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: '# Workbench\n' });
  client._sourceTree = async () => [{ kind: 'file', path: 'guidelines/workbench.md' }];
  // Make renders Markdown as a preview: the selected file never gets an editor.
  let inspections = 0;
  const actions = mountEditor(client, () => { inspections++; return { editorCount: 0 }; });
  const started = Date.now();
  const verification = await client._durableAgreement('guidelines/workbench.md', '# Workbench\n', Date.now() + 5000);
  assert.equal(verification, 'tree-vfs-sandbox-matched');
  assert.equal(inspections, 1, 'one non-clicking inspect, no editor wait');
  assert.deepEqual(actions, ['inspect']);
  assert.ok(Date.now() - started < 1000, 'no editor wait is spent on a file that is not mounted');
});

test('a file with an editor is still compared through that editor', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'new' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'new' });
  client._sourceTree = async () => [{ kind: 'file', path: 'src/a.ts' }];
  mountEditor(client, { editorCount: 1, editorPath: 'src/a.ts' }, 'new');
  assert.equal(await client._durableAgreement('src/a.ts', 'new', Date.now() + 1000), 'editor-tree-vfs-sandbox-matched');
});

test('an unopened source file accepts matching VFS, sandbox and tree with one inspect and no editor wait', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'export default 1;\n' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'export default 1;\n' });
  client._sourceTree = async () => [{ kind: 'file', path: 'src/App.tsx' }];
  // No editor is mounted: nothing is clicked to open one.
  const actions = mountEditor(client, { editorCount: 0 });
  const started = Date.now();
  assert.equal(await client._durableAgreement('src/App.tsx', 'export default 1;\n', Date.now() + 5000),
    'tree-vfs-sandbox-matched');
  assert.deepEqual(actions, ['inspect'], 'one non-clicking inspect, no editor wait');
  assert.ok(Date.now() - started < 1000, 'no editor wait is spent on a file that is not mounted');
});

test('a mounted editor that disagrees refuses the three-view fallback', async () => {
  const path = 'src/vendor/atomic-aui/lib/datepicker/use-recipe.ts';
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'expected' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'expected' });
  client._sourceTree = async () => [{ kind: 'file', path }];
  mountEditor(client, { editorCount: 1, editorPath: path }, 'different');
  const error = await client._durableAgreement(path, 'expected', Date.now() + 300).catch(cause => cause);
  assert.match(error.message, /editor different/);
});

// Make's code editor shows a CRLF file with LF line endings (an Illustrator
// SVG in a deploy stalled on exactly this until the operation timed out).
const CRLF_SVG = '<svg>\r\n  <path d="M0 0"/>\r\n</svg>\r\n';
function lineEndingClient({ stored = CRLF_SVG, editor = CRLF_SVG.replace(/\r\n/g, '\n') } = {}) {
  const path = 'src/assets/plate.svg';
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: stored });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: stored });
  client._sourceTree = async () => [{ kind: 'file', path }];
  mountEditor(client, { editorCount: 1, editorPath: path }, editor);
  return { client, path };
}

test('a mounted editor that shows a CRLF file with LF line endings agrees when VFS and sandbox hold the exact bytes', async () => {
  const { client, path } = lineEndingClient();
  assert.equal(await client._durableAgreement(path, CRLF_SVG, Date.now() + 1000), 'editor-lf-tree-vfs-sandbox-matched');
  // LF content shown as LF is still an exact match.
  const lf = CRLF_SVG.replace(/\r\n/g, '\n');
  const plain = lineEndingClient({ stored: lf, editor: lf });
  assert.equal(await plain.client._durableAgreement(plain.path, lf, Date.now() + 1000), 'editor-tree-vfs-sandbox-matched');
});

test('an editor view with one real character changed besides line endings still disagrees', async () => {
  const { client, path } = lineEndingClient({ editor: CRLF_SVG.replace(/\r\n/g, '\n').replace('M0 0', 'M0 1') });
  const error = await client._durableAgreement(path, CRLF_SVG, Date.now() + 300).catch(cause => cause);
  assert.match(error.message, /editor different/);
  // The client VFS and sandbox are still compared byte for byte.
  const vfs = lineEndingClient({ stored: CRLF_SVG.replace(/\r\n/g, '\n') });
  await assert.rejects(vfs.client._durableAgreement(vfs.path, CRLF_SVG, Date.now() + 300), /vfs different, sandbox different/);
});

test('a CRLF write whose mounted editor shows LF is confirmed, not left uncertain', async () => {
  const path = 'src/assets/plate.svg';
  const { client } = fakeClient({ original: 'old' });
  client._durableAgreement = MakeClient.prototype._durableAgreement;
  client._sourceTree = async () => [{ kind: 'file', path }];
  client._fileBridge = async () => ({ dispose: async () => {} });
  let current = 'old';
  client._driftState = async () => ({ state: state(current === 'old' ? [] : [path]) });
  client._durable = async action => {
    if (action.type === 'read') return { exists: true, content: current };
    if (action.type === 'write') { current = action.content; return { accepted: true }; }
  };
  client._bridgeRead = async () => ({ content: current });
  mountEditor(client, { editorCount: 1, editorPath: path }, () => current.replace(/\r\n/g, '\n'));
  const result = await client.writeDurableConfirmed(path, CRLF_SVG, { expectedSha256: hash('old') });
  assert.equal(result.verification, 'editor-lf-tree-vfs-sandbox-matched');
  assert.equal(result.sha256, hash(CRLF_SVG));
  assert.equal(current, CRLF_SVG);
  mountEditor(client, { editorCount: 1, editorPath: path }, () => current.replace(/\r\n/g, '\n').replace('M0 0', 'M9 9'));
  current = 'old';
  client.timeoutMs = 600;
  const error = await client.writeDurableConfirmed(path, CRLF_SVG, { expectedSha256: hash('old') }).catch(cause => cause);
  assert.match(error.message, /outcome is uncertain: .*editor different/);
  assert.equal(error.readBack, undefined, 'a real editor difference is not confirmed from VFS and sandbox');
});

test('a sandbox or tree mismatch refuses the missing-editor fallback', async () => {
  const path = 'src/vendor/atomic-aui/lib/datepicker/use-recipe.ts';
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'expected' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'different' });
  client._sourceTree = async () => [{ kind: 'file', path }];
  const actions = mountEditor(client, { editorCount: 0 });
  await assert.rejects(client._durableAgreement(path, 'expected', Date.now() + 300), /sandbox different/);
  client._bridgeRead = async () => ({ content: 'expected' });
  client._sourceTree = async () => [];
  await assert.rejects(client._durableAgreement(path, 'expected', Date.now() + 300), /tree absent/);
  assert.deepEqual(actions, [], 'the editor is not consulted while a view differs');
});

test('an editor that disagreed earlier is not forgotten when the editor later stops showing the file', async () => {
  const path = 'src/vendor/atomic-aui/lib/datepicker/use-recipe.ts';
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'expected' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'expected' });
  client._sourceTree = async () => [{ kind: 'file', path }];
  let inspections = 0;
  mountEditor(client, () => ++inspections === 1
    ? { editorCount: 1, editorPath: path } : { editorCount: 1, editorPath: 'src/App.tsx' }, 'different');
  await assert.rejects(client._durableAgreement(path, 'expected', Date.now() + 300), /editor different/);
  assert.ok(inspections > 1, 'the editor was inspected again after it disagreed');
});

test('an editor that names no path leaves VFS, sandbox and tree as the proof, with or without the vendor flag', async () => {
  const path = 'src/vendor/atomic-aui/lib/drawer/use-recipe.ts';
  for (const flag of [{}, { vendorTreeFallback: true }]) {
    const { client } = fakeClient({ original: 'old' });
    client._durableAgreement = MakeClient.prototype._durableAgreement;
    client._sourceTree = async () => [{ kind: 'file', path }];
    let current = 'old';
    client._driftState = async () => ({ state: state(current === 'old' ? [] : [path]) });
    client._durable = async action => {
      if (action.type === 'read') return { exists: true, content: current };
      if (action.type === 'write') { current = action.content; return { accepted: true }; }
    };
    client._bridgeRead = async () => ({ content: current });
    const actions = mountEditor(client, { editorCount: 1, editorPath: null });
    const result = await client.writeDurable(path, 'vendor bytes', { expectedSha256: hash('old'), ...flag });
    assert.equal(result.verification, 'tree-vfs-sandbox-matched');
    assert.equal(result.sha256, hash('vendor bytes'));
    assert.equal(current, 'vendor bytes');
    assert.deepEqual([...new Set(actions)], ['inspect']);
  }
  // The flag stays limited to the vendored library on both durable entry points.
  const { client } = fakeClient({ original: 'old' });
  assert.throws(() => client.writeDurable('src/App.tsx', 'vendor bytes', { vendorTreeFallback: true }),
    /limited to src\/vendor\/atomic-aui/);
  assert.throws(() => client.deleteDurable('src/App.tsx', { expectedSha256: hash('old'), vendorTreeFallback: true }),
    /limited to src\/vendor\/atomic-aui/);
});

test('a path-less editor does not excuse an unreadable editor of the file or a sandbox mismatch', async () => {
  const path = 'src/vendor/atomic-aui/lib/drawer/use-recipe.ts';
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'vendor bytes' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'vendor bytes' });
  client._sourceTree = async () => [{ kind: 'file', path }];
  // A mounted editor of this very path must still be readable and match.
  client._editor = async action => {
    if (action.type === 'inspect') return { editorCount: 1, editorPath: path };
    throw new Error('Make editor is not mounted for the requested path.');
  };
  await assert.rejects(client._durableAgreement(path, 'vendor bytes', Date.now() + 300), /editor unavailable/);
  mountEditor(client, { editorCount: 1, editorPath: null });
  client._bridgeRead = async () => ({ content: 'different bytes' });
  const error = await client._durableAgreement(path, 'vendor bytes', Date.now() + 300).catch(cause => cause);
  assert.match(error.message, /sandbox different/);
});

test('an editor inspect that fails is reported as editor unavailable, not accepted', async () => {
  const path = 'src/vendor/atomic-aui/lib/drawer/use-recipe.ts';
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'vendor bytes' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'vendor bytes' });
  client._sourceTree = async () => [{ kind: 'file', path }];
  client._editor = async () => { throw new Error('Make editor is temporarily unavailable.'); };
  const error = await client._durableAgreement(path, 'vendor bytes', Date.now() + 300).catch(cause => cause);
  assert.match(error.message, /editor unavailable/);
});

test('immutable release assets use VFS, sandbox and tree without mounting an editor', async () => {
  const path = 'public/atomicaui/7.0.0/files/lib/field/index.ts';
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'release' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'release' });
  client._sourceTree = async () => [{ kind: 'file', path }];
  const actions = mountEditor(client, { editorCount: 1, editorPath: path }, 'stale');
  assert.equal(await client._durableAgreement(path, 'release', Date.now() + 1000, { releaseAsset: true }),
    'tree-vfs-sandbox-release-matched');
  assert.deepEqual(actions, [], 'a release asset never consults the editor');
  await assert.rejects(client._durableAgreement('src/App.tsx', 'release', Date.now() + 1000,
    { releaseAsset: true }), /limited to public/);
  assert.throws(() => client.writeDurable('src/App.tsx', 'release', { releaseAsset: true }), /limited to public/);
});

test('read-back mismatch fails at the deadline and names each view', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = 'ScratchKey';
  client._durable = async () => ({ exists: true, content: 'new' });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async () => ({ content: 'stale' });
  client._sourceTree = async () => [{ kind: 'file', path: 'AGENTS.md' }];
  const actions = mountEditor(client, { editorCount: 0 });
  const started = Date.now();
  const error = await client._durableAgreement('AGENTS.md', 'new', Date.now() + 300).catch(cause => cause);
  assert.match(error.message, /AGENTS\.md timed out before every view agreed \(vfs matched, sandbox different, tree present\)/);
  assert.deepEqual(actions, [], 'the editor is not consulted before VFS and sandbox agree');
  assert.ok(Date.now() - started < 1500);
});

test('new file directly under the project root is refused before any write', async () => {
  const { client, calls } = fakeClient();
  await assert.rejects(client.writeDurable('NOTES.md', 'hello'), /cannot prove NOTES\.md absent/);
  await assert.rejects(client.writeDurable('docs/probe.md', 'hello'), /cannot prove docs\/probe\.md absent/);
  assert.equal(calls.some(call => ['backup', 'write', 'agreement'].includes(call[0])), false);
});

test('exact pending allows only allowlisted unlisted root files to be absent', () => {
  assert.deepEqual(requireExactPending(state(['src/probe.md']), ['src/probe.md', 'AGENTS.md']),
    { listed: ['src/probe.md'], unlisted: ['AGENTS.md'] });
  assert.deepEqual(requireExactPending(state([]), ['CLAUDE.md']), { listed: [], unlisted: ['CLAUDE.md'] });
  // Listed when Make does list it.
  assert.deepEqual(requireExactPending(state(['AGENTS.md']), ['AGENTS.md']), { listed: ['AGENTS.md'], unlisted: [] });
  // Unexpected extras and missing ordinary paths are still refused.
  assert.throws(() => requireExactPending(state(['src/probe.md', 'src/other.ts']), ['src/probe.md', 'AGENTS.md']), /unrelated/);
  assert.throws(() => requireExactPending(state(['AGENTS.md']), ['src/probe.md']), /unrelated/);
  assert.throws(() => requireExactPending(state([]), ['README.md']), /unrelated/);
  assert.throws(() => requireExactPending(state([]), ['docs/AGENTS.md']), /unrelated/);
});

function unlistedClient({ after = 'agents v2' } = {}) {
  const fake = fakeClient({ original: 'agents v2', paths: ['src/probe.md'],
    version: { id: 'version-id', versionNumber: 15, gitSha: next } });
  let reads = 0;
  fake.client._driftState = async () => ({ state: reads++ < 1 ? state(['src/probe.md']) : { ...state(), savedVersion: next } });
  let saved = false;
  const durable = fake.client._durable;
  fake.client._durable = async action => {
    if (action.type === 'save') { saved = true; assert.deepEqual(action.expectedPaths, ['src/probe.md']); }
    if (action.type === 'read' && saved) return { exists: true, content: after };
    return durable(action);
  };
  fake.client._fileBridge = async () => ({ dispose: async () => {} });
  fake.client._bridgeRead = async () => ({ content: saved ? after : 'agents v2' });
  return fake;
}

test('save-version saves an unlisted root file and verifies it by a post-save read', async () => {
  const { client } = unlistedClient();
  const result = await client.saveVersion('Saved', ['src/probe.md', 'AGENTS.md']);
  assert.deepEqual(result.changedFiles, ['src/probe.md']);
  assert.deepEqual(result.unlistedFiles, [{ path: 'AGENTS.md', sha256: hash('agents v2') }]);
  assert.equal(result.verification, 'saved-version-clean-pending; unlisted-post-save-read-matched');
});

test('save-version reports the version when an unlisted file differs after the save', async () => {
  const { client } = unlistedClient({ after: 'changed' });
  const error = await client.saveVersion('Saved', ['src/probe.md', 'AGENTS.md']).catch(cause => cause);
  assert.match(error.message, /version 15 .* was created .* unlisted files changed across the save: AGENTS\.md\. Do not retry/);
  assert.equal(error.version.versionId, 'version-id');
});

// --first-version: a git-mode file that Make has never saved.
const head = 'c'.repeat(40);
const blank = () => ({ mode: 'git', hasBaseline: false, savedVersion: null,
  pendingCount: 0, pendingPaths: [], isLoading: false, error: false });
const flat = entries => new Map(Object.entries(entries).map(([path, blob]) => [path, { mode: '100644', blob }]));
const since = 'f'.repeat(40);
const sinceFlat = flat({ 'src/App.tsx': '1'.repeat(40), 'package.json': '2'.repeat(40) });

test('first-version gate accepts only a clean no-baseline git file', () => {
  assert.equal(requireGitMode(blank(), { firstVersion: true }).hasBaseline, false);
  assert.throws(() => requireGitMode(state(), { firstVersion: true }), /already has a saved version; --first-version refused/);
  assert.throws(() => requireGitMode({ ...state(), hasBaseline: false }, { firstVersion: true }), /already has a saved version/);
  assert.throws(() => requireGitMode({ ...blank(), isLoading: true }, { firstVersion: true }), /no-baseline state is unverified/);
  assert.throws(() => requireGitMode({ ...blank(), pendingPaths: ['src/a.ts'] }, { firstVersion: true }), /no-baseline state is unverified/);
  assert.throws(() => requireGitMode({ ...blank(), mode: 'snapshot' }, { firstVersion: true }), /Snapshot-mode/);
  assert.throws(() => requireGitMode(blank()), /no saved version; pass --first-version/);
});

test('override gate accepts only the pinned saved pointer in git mode', () => {
  const pin = { savedVersion: base, head };
  const broken = { ...state(), hasBaseline: false, error: true };
  assert.equal(requireGitMode(broken, { overrideMake: pin }), broken);
  assert.equal(requireGitMode(state(['src/edit.ts']), { overrideMake: pin }).savedVersion, base);
  for (const bad of [{ ...broken, savedVersion: next }, { ...broken, isLoading: true },
    { ...broken, pendingPaths: null }, { ...broken, mode: 'snapshot' },
    { ...broken, error: false }, { ...state(), error: true }]) {
    assert.throws(() => requireGitMode(bad, { overrideMake: pin }));
  }
  assert.throws(() => requireGitMode(broken), /unverified/);
});

test('override write checks the sandbox head before the VFS mutation', async () => {
  const broken = { ...state(), hasBaseline: false, error: true };
  const { client, calls } = fakeClient({ original: 'old', post: broken });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._sandboxGit = () => ({ head: async () => next, reaches: async () => false });
  await assert.rejects(client.writeDurable('src/App.tsx', 'new', {
    expectedSha256: hash('old'), overrideMake: { savedVersion: base, head },
  }), /sandbox head is not an ancestor/);
  assert.equal(calls.some(call => call[0] === 'write'), false);
});

test('page-side override save requires the pinned pointer and unchanged pending set', async () => {
  const prior = globalThis.document;
  let calls = 0;
  const changes = { isGitSourceOfTruth: true, hasBaseline: false,
    baselineMakeVersionGitSha: base, changedFiles: [], isLoading: false, error: new Error('stale') };
  const props = { codeFileChanges: changes,
    state: { sandbox: { createVersion: async () => { calls++; return { id: 'v', versionNumber: 2, gitSha: next }; } } },
    chatController: { chatSdkState: { threadId: 'thread' } } };
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': { memoizedProps: props } }] };
  const action = { type: 'save', title: 'Override', expectedPaths: [], expectedGitSha: base,
    overrideMake: { savedVersion: base, head } };
  try {
    assert.deepEqual(await makeDurablePageAction(action), { threadId: 'thread', id: 'v', versionNumber: 2, gitSha: next });
    changes.changedFiles = [{ path: 'src/other.ts' }];
    assert.match((await makeDurablePageAction(action)).refused, /pending file set/);
    changes.changedFiles = [];
    changes.baselineMakeVersionGitSha = next;
    assert.match((await makeDurablePageAction(action)).refused, /pending file set/);
    changes.baselineMakeVersionGitSha = base;
    changes.isLoading = true;
    assert.match((await makeDurablePageAction(action)).refused, /pending file set/);
    assert.equal(calls, 1);
    globalThis.document = { querySelectorAll: () => [] };
    await assert.rejects(makeDurablePageAction(action), /Make React state is unavailable/);
    assert.deepEqual(await makeDurablePageAction({ ...action,
      protectedFiles: [{ path: '.figma-cli/project.json', expectedContent: 'reviewed' }] }),
    { refused: 'Make page state is unavailable before createVersion.' });
    assert.equal(calls, 1);
  } finally { globalThis.document = prior; }
});

test('override save uses page state read after protected content', async () => {
  const prior = globalThis.document;
  const path = '.figma-cli/project.json';
  const action = { type: 'save', title: 'Override', expectedPaths: [],
    overrideMake: { savedVersion: base, head }, protectedFiles: [{ path, expectedContent: 'reviewed' }] };
  const run = async change => {
    let releaseRead;
    let readStarted;
    let created = 0;
    let scans = 0;
    const holdRead = new Promise(resolve => { releaseRead = resolve; });
    const started = new Promise(resolve => { readStarted = resolve; });
    const changes = { isGitSourceOfTruth: true, hasBaseline: true, baselineMakeVersionGitSha: base,
      changedFiles: [], isLoading: false, error: null };
    const vfs = { writeFile() {}, deleteFile() {}, fetchEntry: async () => {
      readStarted();
      await holdRead;
      return { asyncContents: Promise.resolve('reviewed') };
    } };
    const props = { codeFileChanges: changes, vfs,
      state: { sandbox: { createVersion: async () => { created++; return { id: 'v', versionNumber: 2, gitSha: next }; } } },
      chatController: { chatSdkState: { threadId: 'thread' } } };
    globalThis.document = { querySelectorAll: () => {
      scans++;
      return [{ '__reactFiber$test': { memoizedProps: props } }];
    } };
    const saving = makeDurablePageAction(action);
    await started;
    change(props, changes);
    releaseRead();
    return { result: await saving, created, scans };
  };
  try {
    for (const change of [
      (_props, changes) => { changes.baselineMakeVersionGitSha = next; },
      (_props, changes) => { changes.changedFiles = [{ path: 'src/other.ts' }]; },
    ]) {
      const { result, created, scans } = await run(change);
      assert.match(result.refused, /version or pending file set changed/);
      assert.equal(created, 0);
      assert.equal(scans, 2);
    }
    const replaced = await run(props => { props.vfs = { writeFile() {}, deleteFile() {} }; });
    assert.match(replaced.result.refused, /client VFS changed/);
    assert.equal(replaced.created, 0);
    assert.equal(replaced.scans, 2);
    for (const change of [
      props => { props.state.sandbox = null; },
      props => { props.chatController.chatSdkState.threadId = null; },
    ]) {
      const { result, created, scans } = await run(change);
      assert.match(result.refused, /version function or thread is absent or ambiguous/);
      assert.equal(created, 0);
      assert.equal(scans, 2);
    }
    const unchanged = await run(() => {});
    assert.equal(unchanged.result.gitSha, next);
    assert.equal(unchanged.created, 1);
    assert.equal(unchanged.scans, 2);
  } finally { globalThis.document = prior; }
});

test('first-version pending set is the exact working-copy difference from the --since commit', () => {
  const working = flat({ 'src/App.tsx': '1'.repeat(40), 'package.json': '2'.repeat(40), 'src/probe.ts': '3'.repeat(40) });
  assert.deepEqual(requireFirstVersionPending(sinceFlat, working, ['src/probe.ts']), ['src/probe.ts']);
  assert.throws(() => requireFirstVersionPending(sinceFlat, working, ['src/other.ts']), /unrelated or missing/);
  assert.throws(() => requireFirstVersionPending(sinceFlat, working, ['src/probe.ts', 'src/probe.ts']), /unrelated or missing/);
  const edited = flat({ 'src/App.tsx': '4'.repeat(40), 'src/probe.ts': '3'.repeat(40) });
  assert.throws(() => requireFirstVersionPending(sinceFlat, edited, ['src/probe.ts']),
    /found \["package.json","src\/App.tsx","src\/probe.ts"\]/);
  assert.throws(() => requireFirstVersionPending(sinceFlat, sinceFlat, ['src/probe.ts']), /found \[\]/);
});

function firstVersionClient({ statuses, version = { id: 'version-id', versionNumber: 1, gitSha: next }, drift } = {}) {
  const { client, calls } = fakeClient({ post: blank(), version });
  const queue = [...statuses];
  client.projectStatus = async () => { calls.push(['status']); return queue.length > 1 ? queue.shift() : queue[0]; };
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._sandboxGit = () => ({ head: async () => head, reaches: async (from, to) => from === head && [since, head].includes(to),
    commitTree: async sha => { assert.ok([since, head].includes(sha)); return 'tree'; }, flatten: async () => sinceFlat });
  const durable = client._durable;
  client._durable = async action => { if (action.type === 'save') calls.push(['first', action.firstVersion, action.expectedPaths]); return durable(action); };
  const states = drift ?? [blank(), { ...state(), savedVersion: next }];
  client._driftState = async () => ({ state: states.length > 1 ? states.shift() : states[0] });
  return { client, calls };
}
const working = flat({ 'src/App.tsx': '1'.repeat(40), 'package.json': '2'.repeat(40), 'src/probe.ts': '3'.repeat(40) });
const beforeStatus = (overrides = {}) => ({ persistence: blank(), head, treeSource: 'sandbox-head', makeFlat: working,
  workingFlat: working, workingTree: treeOf(working), makeTree: 'e'.repeat(40), ...overrides });
const afterStatus = (tree = treeOf(working)) => ({ persistence: { ...state(), savedVersion: next }, head: next,
  treeSource: 'saved-version', makeFlat: working, workingFlat: working, makeTree: tree, workingTree: tree });
const savedAs = flat => ({ ...afterStatus(treeOf(flat)), makeFlat: flat, workingFlat: flat });

test('first version saves the checked working tree and verifies the new baseline and tree', async () => {
  const { client, calls } = firstVersionClient({ statuses: [beforeStatus(), afterStatus()] });
  const result = await client.saveFirstVersion('First', ['src/probe.ts'], { since });
  assert.deepEqual(calls.filter(call => call[0] === 'first'), [['first', true, []]]);
  assert.deepEqual({ first: result.firstVersion, sha: result.gitSha, previous: result.previousGitSha, since: result.since,
    head: result.sandboxHead, files: result.changedFiles, tree: result.tree, verification: result.verification },
  { first: true, sha: next, previous: null, since, head, files: ['src/probe.ts'], tree: treeOf(working),
    verification: 'first-version-clean-baseline; saved-tree-matched' });
});

test('first version refuses a file that already has a baseline before createVersion', async () => {
  const { client, calls } = firstVersionClient({ statuses: [beforeStatus({ persistence: state(), treeSource: 'saved-version' })] });
  await assert.rejects(client.saveFirstVersion('First', ['src/probe.ts'], { since }), /already has a saved version; --first-version refused/);
  assert.equal(calls.some(call => call[0] === 'first'), false);
});

test('first version refuses a bad --since, an unexpected pending set or a moved HEAD before createVersion', async () => {
  const unrelated = firstVersionClient({ statuses: [beforeStatus()] });
  await assert.rejects(unrelated.client.saveFirstVersion('First', ['src/App.tsx'], { since }), /unrelated or missing/);
  await assert.rejects(unrelated.client.saveFirstVersion('First', ['src/probe.ts']), /requires --since/);
  await assert.rejects(unrelated.client.saveFirstVersion('First', ['src/probe.ts'], { since: base }), /not in the sandbox history/);
  await assert.rejects(unrelated.client.saveFirstVersion('First', [], { since }), /exact expected changed-file set/);
  assert.equal(unrelated.calls.some(call => call[0] === 'first'), false);
  const moved = firstVersionClient({ statuses: [beforeStatus()] });
  const reader = moved.client._sandboxGit();
  moved.client._sandboxGit = () => ({ ...reader, head: async () => base });
  await assert.rejects(moved.client.saveFirstVersion('First', ['src/probe.ts'], { since }), /HEAD changed/);
  assert.equal(moved.calls.some(call => call[0] === 'first'), false);
});

test('first version reports the created version when the saved tree differs', async () => {
  const { client } = firstVersionClient({ statuses: [beforeStatus(), afterStatus('f'.repeat(40))] });
  const error = await client.saveFirstVersion('First', ['src/probe.ts'], { since }).catch(cause => cause);
  assert.match(error.message, /version 1 .* was created .* saved tree f{40} differs .*Do not retry/);
  assert.equal(error.version.versionId, 'version-id');
  assert.equal(error.version.firstVersion, true);
});

test('durable write honours --first-version in both directions', async () => {
  const blankFile = fakeClient({ post: blank() });
  await assert.rejects(blankFile.client.writeDurable('src/new.ts', 'hello'), /--first-version/);
  const written = await blankFile.client.writeDurable('src/new.ts', 'hello', { firstVersion: true });
  assert.equal(written.persistence, 'pending-version');
  const saved = fakeClient();
  await assert.rejects(saved.client.writeDurable('src/new.ts', 'hello', { firstVersion: true }), /already has a saved version/);
  await assert.rejects(saved.client.deleteDurable('src/old.ts', { expectedSha256: hash('old'), firstVersion: true }), /already has a saved version/);
  assert.equal(saved.calls.some(call => call[0] === 'write' || call[0] === 'delete'), false);
});

test('page-side first-version save requires Make to report no baseline', async () => {
  const prior = globalThis.document;
  let saved = 0;
  const changes = { isGitSourceOfTruth: true, hasBaseline: false, changedFiles: [], isLoading: false, error: null };
  const props = { codeFileChanges: changes,
    state: { sandbox: { createVersion: async () => { saved++; return { id: 'v', versionNumber: 1, gitSha: next }; } } },
    chatController: { chatSdkState: { threadId: 'thread' } } };
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': { memoizedProps: props } }] };
  const action = { type: 'save', firstVersion: true, title: 'First', expectedPaths: [], expectedGitSha: null };
  try {
    assert.deepEqual(await makeDurablePageAction(action), { threadId: 'thread', id: 'v', versionNumber: 1, gitSha: next });
    Object.assign(changes, { hasBaseline: true, baselineMakeVersionGitSha: next });
    assert.match((await makeDurablePageAction(action)).refused, /pending file set/);
    assert.match((await makeDurablePageAction({ ...action, firstVersion: false })).refused, /pending file set/);
    assert.equal(saved, 1);
  } finally { globalThis.document = prior; }
});

// A checked version with a baseline: Make lists nothing under a dot folder such
// as .figma-cli/, so the working copy's difference from the saved tree is the check.
function checkedClient({ before, after = savedAs(markerWorking), drift = [state(), { ...state(), savedVersion: next }] } = {}) {
  const { client, calls } = firstVersionClient({ statuses: [before, { ...after, persistence: { ...state(), savedVersion: next } }],
    version: { id: 'version-id', versionNumber: 9, gitSha: next }, drift });
  const durable = client._durable;
  client._durable = async action => { if (action.type === 'save') calls.push(['action', action]); return durable(action); };
  return { client, calls };
}
const markerWorking = new Map([...sinceFlat, ['.figma-cli/project.json', { mode: '100644', blob: '3'.repeat(40) }]]);
const savedStatus = (overrides = {}) => ({ persistence: state(), head, treeSource: 'saved-version', makeFlat: sinceFlat,
  workingFlat: markerWorking, workingTree: 'd'.repeat(40), makeTree: 'e'.repeat(40), ...overrides });

test('real checked save carries LMA checkpoint additions through tracker, page guard and post-save baseline', async () => {
  const lma = JSON.parse(readFileSync(new URL('./fixtures/make-checkpoint-states.json', import.meta.url)))[1];
  const planned = 'src/new.ts';
  const adds = flat(Object.fromEntries(lma.pendingPaths.map(path => [path, gitBlobSha(Buffer.from(path))])));
  const savedFlat = new Map([...sinceFlat, ...adds]);
  const workingFlat = new Map([...savedFlat, [planned, { mode: '100644', blob: gitBlobSha(Buffer.from('planned')) }]]);
  const pending = [...lma.pendingPaths, planned].sort();
  const checkpoint = { activeRef: 'refs/heads/main', sourceCommit: head };
  const before = savedStatus({ persistence: state(pending), headRef: 'ref: refs/heads/main', checkpoint,
    headFlat: sinceFlat, makeFlat: savedFlat, workingFlat, workingTree: 'd'.repeat(40) });
  const after = { ...before, persistence: { ...state(pending), savedVersion: next }, makeFlat: workingFlat, workingTree: 'd'.repeat(40),
    makeTree: 'd'.repeat(40) };
  const { client, calls } = checkedClient({ before, after, drift: [before.persistence, after.persistence] });
  const queue = [before, after];
  client.projectStatus = async () => queue.length > 1 ? queue.shift() : queue[0];
  let settled;
  client._settleTracker = async (current, expected) => { settled = expected; return current; };
  const result = await client.saveCheckedVersion('Deploy', [planned], { listed: true });
  assert.deepEqual(settled, pending);
  assert.deepEqual(calls.find(call => call[0] === 'action')[1].expectedPaths, pending);
  assert.equal(result.verification, 'saved-version-clean-baseline; saved-content-matched');

  const action = calls.find(call => call[0] === 'action')[1];
  const prior = globalThis.document;
  let created = 0;
  const changes = { isGitSourceOfTruth: true, hasBaseline: true, baselineMakeVersionGitSha: base,
    changedFiles: pending.map(path => ({ path })), isLoading: false, error: null };
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': { memoizedProps: {
    codeFileChanges: changes, state: { sandbox: { createVersion: async () => { created++; return { id: 'v', versionNumber: 9, gitSha: next }; } } },
    chatController: { chatSdkState: { threadId: 'thread' } },
  } } }] };
  try {
    assert.equal((await makeDurablePageAction(action)).gitSha, next);
    changes.changedFiles = changes.changedFiles.slice(1);
    assert.match((await makeDurablePageAction(action)).refused, /pending file set/);
    assert.equal(created, 1);
  } finally { globalThis.document = prior; }

  const changed = { ...before, workingFlat: new Map(before.workingFlat) };
  changed.workingFlat.set(lma.pendingPaths[0], { mode: '100644', blob: gitBlobSha(Buffer.from('human edit')) });
  const refused = checkedClient({ before: changed });
  refused.client._settleTracker = async (current, expected) => current;
  await assert.rejects(refused.client.saveCheckedVersion('Deploy', [planned], { listed: true }), /other pending changes/);
  assert.equal(refused.calls.some(call => call[0] === 'action'), false);

  const moved = checkedClient({ before: { ...before, head: 'e'.repeat(40) } });
  let movedSettle;
  moved.client._settleTracker = async (current, expected) => { movedSettle = expected; return current; };
  await assert.rejects(moved.client.saveCheckedVersion('Deploy', [planned], { listed: true }), /other pending changes/);
  assert.deepEqual(movedSettle, [planned]);
  assert.equal(moved.calls.some(call => call[0] === 'action'), false);
});

test('settle expects a saved checkpoint addition that is a nested dot file Make keeps listing', async () => {
  const dotAdd = 'src/vendor/atomic-aui/tokens/generated/.generated';
  const planned = 'src/new.ts';
  const savedFlat = new Map([...sinceFlat, ...flat({ [dotAdd]: '4'.repeat(40) })]);
  const workingFlat = new Map([...savedFlat, ...flat({ [planned]: '5'.repeat(40) })]);
  const listed = state([planned, dotAdd]);
  const status = savedStatus({ persistence: listed, headRef: 'ref: refs/heads/main',
    checkpoint: { activeRef: 'refs/heads/main', sourceCommit: head }, headFlat: sinceFlat, makeFlat: savedFlat, workingFlat });
  const { client } = fakeClient({ post: listed });
  client._operation = fn => fn(Date.now() + 1000);
  assert.equal(await client.settleCheckedStatus(status, { plannedPaths: [planned] }), status);
});

test('a checked version saves an unlisted path against the saved tree and verifies the tree', async () => {
  const { client, calls } = checkedClient({ before: savedStatus() });
  const result = await client.saveCheckedVersion('Mode', ['.figma-cli/project.json']);
  const [, action] = calls.find(call => call[0] === 'action');
  assert.deepEqual({ first: action.firstVersion, paths: action.expectedPaths, sha: action.expectedGitSha }, { first: undefined, paths: [], sha: base });
  assert.deepEqual({ previous: result.previousGitSha, files: result.changedFiles, tree: result.tree, verification: result.verification },
    { previous: base, files: ['.figma-cli/project.json'], tree: treeOf(markerWorking), verification: 'saved-version-clean-baseline; saved-tree-matched' });
});

test('post-save waits within its deadline for the pending tracker to clear', async () => {
  const before = savedStatus();
  const clean = savedAs(markerWorking);
  const stale = { ...clean, persistence: { ...clean.persistence, pendingPaths: ['src/App.tsx'], pendingCount: 1 } };
  const { client } = checkedClient({ before, after: clean });
  const statuses = [before, stale, clean];
  let reads = 0;
  client.projectStatus = async () => { reads++; return statuses.length > 1 ? statuses.shift() : statuses[0]; };
  const result = await client.saveCheckedVersion('Mode', ['.figma-cli/project.json']);
  assert.equal(reads, 3);
  assert.equal(result.verification, 'saved-version-clean-baseline; saved-tree-matched');
});

test('post-save names the unsaved paths Make still lists at its deadline and reads with normal budgets', async () => {
  const before = savedStatus();
  const clean = savedAs(markerWorking);
  const edited = { ...clean, persistence: { ...clean.persistence, pendingPaths: ['src/App.tsx'], pendingCount: 1 } };
  const { client } = checkedClient({ before, after: edited });
  client.timeoutMs = 300;
  const deadlines = [];
  const statuses = [before, edited];
  client.projectStatus = async () => { deadlines.push(client.deadline); return statuses.length > 1 ? statuses.shift() : statuses[0]; };
  const error = await client.saveCheckedVersion('Mode', ['.figma-cli/project.json']).catch(cause => cause);
  assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
  assert.match(error.message, /was created .*1 unsaved change\(s\) \["src\/App\.tsx"\]/);
  assert.equal(error.version.gitSha, next);
  assert.ok(deadlines.length > 2);
  assert.ok(deadlines.every(value => value === Infinity));
});

test('a created checkpoint save without metadata fails closed with its version and code', async () => {
  const { client } = checkedClient({ before: savedStatus(), after: { ...afterStatus(), head } });
  const error = await client.saveCheckedVersion('Mode', ['.figma-cli/project.json']).catch(cause => cause);
  assert.equal(error.code, 'DEPLOY_CHECKPOINT_METADATA');
  assert.equal(error.version.gitSha, next);
});

test('a checked version refuses listed pending files, other unsaved paths or a missing baseline before createVersion', async () => {
  const listed = checkedClient({ before: savedStatus({ persistence: state(['src/App.tsx']) }) });
  await assert.rejects(listed.client.saveCheckedVersion('Mode', ['.figma-cli/project.json']), /other pending changes/);
  const other = checkedClient({ before: savedStatus({ workingFlat: new Map([...markerWorking, ['src/x.ts', { mode: '100644', blob: '4'.repeat(40) }]]) }) });
  await assert.rejects(other.client.saveCheckedVersion('Mode', ['.figma-cli/project.json']), /unrelated or missing/);
  const headBase = checkedClient({ before: savedStatus({ treeSource: 'sandbox-head' }) });
  await assert.rejects(headBase.client.saveCheckedVersion('Mode', ['.figma-cli/project.json']), /saved version was not the comparison base/);
  for (const { calls } of [listed, other, headBase]) assert.equal(calls.some(call => call[0] === 'action'), false);
});

test('a deploy save (listed) passes exactly Make\'s listed paths and still checks every path as a tree', async () => {
  const edited = new Map([...markerWorking, ['src/App.tsx', { mode: '100644', blob: '5'.repeat(40) }],
    ['.figma/make/site.json', { mode: '100644', blob: '6'.repeat(40) }]]);
  const pending = state(['src/App.tsx']);
  const { client, calls } = checkedClient({ before: savedStatus({ persistence: pending, workingFlat: edited }),
    drift: [pending, pending, { ...state(), savedVersion: next }] });
  const queue = [savedStatus({ persistence: pending, workingFlat: edited }), { ...afterStatus(), makeFlat: edited, workingFlat: edited }];
  client.projectStatus = async () => (queue.length > 1 ? queue.shift() : queue[0]);
  const result = await client.saveCheckedVersion('deploy abc1234', ['src/App.tsx', '.figma-cli/project.json'], { listed: true, makeManaged: true });
  const [, action] = calls.find(call => call[0] === 'action');
  assert.deepEqual(action.expectedPaths, ['src/App.tsx']);
  assert.equal(Object.hasOwn(action, 'protectedFiles'), false);
  assert.deepEqual(result.changedFiles, ['.figma-cli/project.json', 'src/App.tsx']);
  assert.equal(result.verification, 'saved-version-clean-baseline; saved-content-matched');
  const stray = checkedClient({ before: savedStatus({ persistence: state(['src/App.tsx', 'src/x.ts']), workingFlat: edited }) });
  await assert.rejects(stray.client.saveCheckedVersion('deploy', ['src/App.tsx', '.figma-cli/project.json'], { listed: true }), { code: 'MAKE_TRACKER_CHANGED' });
  assert.equal(stray.calls.some(call => call[0] === 'action'), false);
});

// The RWS shape: the deploy changed package.json, vite.config.ts and tsconfig.json.
// Make lists the first two as pending but not tsconfig.json.
const rwsBase = new Map([...markerWorking, ['tsconfig.json', { mode: '100644', blob: '8'.repeat(40) }], ['vite.config.ts', { mode: '100644', blob: '9'.repeat(40) }]]);
const rwsWorking = new Map([...rwsBase, ['package.json', { mode: '100644', blob: '5'.repeat(40) }],
  ['tsconfig.json', { mode: '100644', blob: '6'.repeat(40) }], ['vite.config.ts', { mode: '100644', blob: '7'.repeat(40) }]]);
const rwsPlan = new Map([['package.json', hash('pkg')], ['tsconfig.json', hash('ts')], ['vite.config.ts', hash('vite')]]);
const rwsPaths = [...rwsPlan.keys()];
const rwsPending = ['package.json', 'vite.config.ts'];
const rwsStatus = (sha = {}, pendingPaths = rwsPending) => savedStatus({ persistence: state(pendingPaths), makeFlat: rwsBase, workingFlat: rwsWorking,
  workingSha256: new Map([...rwsPlan, ...Object.entries(sha)]) });
// Paths the inventory never reads: planned content is confirmed through the client VFS.
const hiddenPlan = new Map([['.gitignore', hash('ignore')], ['pnpm-lock.yaml', hash('lock')]]);
function rwsSave({ sha, pending = rwsPending, drift, plannedContent = rwsPlan, vfs } = {}) {
  const status = rwsStatus(sha, pending);
  const { client, calls } = checkedClient({ before: status, drift: drift ?? [state(pending), state(pending), state(pending), { ...state(), savedVersion: next }] });
  client._operation = fn => fn(Date.now() + 250);
  if (vfs) {
    const durable = client._durable;
    client._durable = async action => {
      if (action.type !== 'read') return durable(action);
      const held = vfs[action.path];
      if (held instanceof Error) throw held;
      return held === undefined ? { exists: false, content: null } : { exists: true, content: held };
    };
  }
  const queue = [status, { ...afterStatus(), makeFlat: rwsWorking, workingFlat: rwsWorking }];
  client.projectStatus = async () => (queue.length > 1 ? queue.shift() : queue[0]);
  const opts = { listed: true, verifiedContent: rwsPlan, landedContent: rwsPlan, plannedContent };
  return { calls, save: client.saveCheckedVersion('deploy', rwsPaths, opts) };
}

test('a deploy save settles on what Make lists: listed package.json and vite.config.ts, unlisted tsconfig.json at its plan hash', async () => {
  const { save, calls } = rwsSave();
  const result = await save;
  assert.deepEqual(calls.find(call => call[0] === 'action')[1].expectedPaths, rwsPending);
  assert.equal(result.verification, 'saved-version-clean-baseline; saved-content-matched');
});

test('a planned path Make lists but the blob comparison does not expect is accepted only at its plan hash', async () => {
  // vite.config.ts holds the saved blob in the working copy, yet Make lists it.
  const same = new Map([...rwsWorking, ['vite.config.ts', rwsBase.get('vite.config.ts')]]);
  const status = savedStatus({ persistence: state(rwsPending), makeFlat: rwsBase, workingFlat: same, workingSha256: rwsPlan });
  const settle = landedContent => {
    const { client } = checkedClient({ before: status, drift: [state(rwsPending)] });
    client._operation = fn => fn(Date.now() + 180);
    return client.settleCheckedStatus(status, { plannedPaths: rwsPaths, verifiedContent: rwsPlan, landedContent });
  };
  assert.equal(await settle(rwsPlan), status);
  await assert.rejects(settle(new Map([...rwsPlan, ['vite.config.ts', hash('other')]])), { code: 'MAKE_TRACKER_UNSETTLED' });
  await assert.rejects(settle(undefined), { code: 'MAKE_TRACKER_UNSETTLED' });
});

test('a deploy save confirms dot files and the lockfile by reading them from Make, and names any it cannot confirm', async () => {
  const plannedContent = new Map([...rwsPlan, ...hiddenPlan]);
  const held = { '.gitignore': 'ignore', 'pnpm-lock.yaml': 'lock' };
  const ok = rwsSave({ plannedContent, vfs: held });
  await ok.save;
  assert.equal(ok.calls.some(call => call[0] === 'action'), true);
  const differs = rwsSave({ plannedContent, vfs: { ...held, 'pnpm-lock.yaml': 'other' } });
  await assert.rejects(differs.save, /differs from the plan.*pnpm-lock\.yaml/);
  const absent = rwsSave({ plannedContent, vfs: { 'pnpm-lock.yaml': 'lock' } });
  await assert.rejects(absent.save, /differs from the plan.*\.gitignore/);
  const unreadable = rwsSave({ plannedContent, vfs: { ...held, '.gitignore': new Error('Make source file is missing') } });
  await assert.rejects(unreadable.save, /could not read back \["\.gitignore"\]/);
  for (const { calls } of [differs, absent, unreadable]) assert.equal(calls.some(call => call[0] === 'action'), false);
});

test('a deploy save refuses a foreign pending path, a version change and content that differs from the plan', async () => {
  const foreign = rwsSave({ pending: [...rwsPending, 'src/x.ts'], drift: [state([...rwsPending, 'src/x.ts'])] });
  await assert.rejects(foreign.save);
  const moved = rwsSave({ drift: [{ ...state(rwsPending), savedVersion: next }] });
  await assert.rejects(moved.save, { code: 'MAKE_TRACKER_CHANGED' });
  const movedLate = rwsSave({ drift: [state(rwsPending), { ...state(rwsPending), savedVersion: next }] });
  await assert.rejects(movedLate.save, /Make state changed before the version/);
  // A listed path whose content differs from the plan.
  const listedWrong = rwsSave({ sha: { 'vite.config.ts': hash('other') } });
  await assert.rejects(listedWrong.save, /differs from the plan.*vite\.config\.ts/);
  // An unlisted path whose content differs from the plan: never confirmed, never skipped.
  const unlistedWrong = rwsSave({ sha: { 'tsconfig.json': hash('other') } });
  await assert.rejects(unlistedWrong.save, { code: 'MAKE_TRACKER_UNSETTLED' });
  // Even when the tracker lists nothing wrong, the plan hash is read from Make before the save.
  const missing = rwsSave({ plannedContent: new Map([...rwsPlan, ['src/gone.ts', null], ['src/new.ts', hash('new')]]) });
  await assert.rejects(missing.save, /differs from the plan.*src\/new\.ts/);
  for (const { calls } of [foreign, moved, movedLate, listedWrong, unlistedWrong, missing]) assert.equal(calls.some(call => call[0] === 'action'), false);
});

test('a deploy resume save waits for a lagging tracker, but refuses foreign pending paths', async () => {
  const edited = new Map([...markerWorking, ['src/App.tsx', { mode: '100644', blob: '5'.repeat(40) }]]);
  const listed = state(['src/App.tsx']);
  const run = (drift, fresh = savedStatus({ persistence: listed, workingFlat: edited })) => {
    const { client, calls } = checkedClient({ before: savedStatus({ persistence: state(), workingFlat: edited }), drift });
    const queue = [savedStatus({ persistence: state(), workingFlat: edited }), fresh, { ...afterStatus(), makeFlat: edited, workingFlat: edited }];
    client.projectStatus = async () => (queue.length > 1 ? queue.shift() : queue[0]);
    return { calls, save: client.saveCheckedVersion('deploy abc1234', ['src/App.tsx', '.figma-cli/project.json'], { listed: true }) };
  };
  const lagging = run([state(), state(), listed, listed, { ...state(), savedVersion: next }]);
  await lagging.save;
  assert.deepEqual(lagging.calls.find(call => call[0] === 'action')[1].expectedPaths, ['src/App.tsx']);
  const lockfile = new Map([...edited, ['pnpm-lock.yaml', { mode: '100644', blob: '7'.repeat(40) }]]);
  const rewritten = run([state(), listed], savedStatus({ persistence: listed, workingFlat: lockfile, workingTree: 'f'.repeat(40) }));
  await assert.rejects(rewritten.save, { code: 'MAKE_CONTENT_CHANGED' });
  assert.equal(rewritten.calls.some(call => call[0] === 'action'), false);
  const foreign = run([state(), state(['src/App.tsx', 'src/x.ts'])]);
  await assert.rejects(foreign.save, /changed/);
  assert.equal(foreign.calls.some(call => call[0] === 'action'), false);
  const moved = run([state(), { ...state(['src/App.tsx']), savedVersion: next }]);
  await assert.rejects(moved.save, /changed/);
  assert.equal(moved.calls.some(call => call[0] === 'action'), false);
});

test('an override without the saved commit object derives Make\'s pending list from its recovered saved inventory', async () => {
  const missing = { commitTree: async sha => { throw new Error(`Make sandbox git object ${sha} is missing.`); },
    head: async () => head, reaches: async () => true };
  const pin = { savedVersion: base, head, savedFiles: [{ path: 'src/App.tsx', sha256: hash('old') }] };
  const { client } = fakeClient({ original: 'old' });
  client._sandboxGit = () => missing;
  const written = await client.writeDurable('src/App.tsx', 'new', { expectedSha256: hash('old'), overrideMake: pin });
  assert.equal(written.persistence, 'pending-version');
  const restored = await client.writeDurable('src/App.tsx', 'old', { expectedSha256: hash('new'), overrideMake: pin });
  assert.equal(restored.persistence, 'pending-version');
  const unpinned = fakeClient({ original: 'old' });
  unpinned.client._sandboxGit = () => missing;
  await assert.rejects(unpinned.client.writeDurable('src/App.tsx', 'new', { expectedSha256: hash('old'),
    overrideMake: { savedVersion: base, head } }), /is missing/);
  assert.equal(unpinned.calls.some(call => call[0] === 'write'), false);

  const edited = new Map([...markerWorking, ['src/App.tsx', { mode: '100644', blob: '5'.repeat(40) }]]);
  const status = savedStatus({ persistence: state(), workingFlat: edited, treeSource: 'sandbox-head',
    workingSha256: new Map([['src/App.tsx', hash('new')]]) });
  const savedFiles = [{ path: 'src/App.tsx', sha256: hash('old') }, { path: 'package.json', blob: '2'.repeat(40) }];
  const settle = drift => {
    const { client } = checkedClient({ before: status, drift });
    client.projectStatus = async () => ({ ...status, persistence: state(['src/App.tsx']) });
    return client.settleCheckedStatus(status, { overrideMake: { ...pin, savedFiles } });
  };
  assert.deepEqual((await settle([state(), state(['src/App.tsx'])])).persistence.pendingPaths, ['src/App.tsx']);
  await assert.rejects(settle([state(['src/App.tsx', 'src/x.ts'])]), { code: 'MAKE_TRACKER_CHANGED' });
  await assert.rejects(settle([{ ...state(['src/App.tsx']), savedVersion: next }]), { code: 'MAKE_TRACKER_CHANGED' });
});

test('the live tracker runner refuses a scratch file with any unsaved content, listed or not', () => {
  const clean = savedStatus({ workingFlat: sinceFlat });
  assert.equal(scratchBaselineProblem(clean), null);
  assert.match(scratchBaselineProblem(savedStatus({ workingFlat: new Map([...sinceFlat, ['AGENTS.md', { mode: '100644', blob: '9'.repeat(40) }]]) })),
    /unsaved content \["AGENTS\.md"\]/);
  assert.match(scratchBaselineProblem(savedStatus({ persistence: state(['src/benchmark/04.txt']), workingFlat: sinceFlat })), /pending changes/);
  assert.match(scratchBaselineProblem(savedStatus({ workingFlat: sinceFlat, treeSource: 'sandbox-head' })), /no readable saved version/);
});

// The tracker settles only after one loading poll; `during` then changes
// what the client VFS or the sandbox holds.
function settlingClient(during) {
  const fake = fakeClient({ original: 'old' });
  const { client } = fake;
  const durable = client._durable;
  const drift = client._driftState;
  const views = { vfs: undefined, sandbox: undefined };
  let mutated = false;
  let waited = false;
  client._durable = async action => {
    if (action.type === 'write' || action.type === 'delete') mutated = true;
    if (action.type === 'read' && views.vfs !== undefined) return { exists: views.vfs !== null, content: views.vfs };
    return durable(action);
  };
  const bridgeRead = client._bridgeRead;
  client._bridgeRead = async (bridge, path) => {
    if (views.sandbox === undefined) return bridgeRead(bridge, path);
    if (views.sandbox === null) throw new Error('missing');
    return { content: views.sandbox };
  };
  const absent = client._sandboxAbsent;
  client._sandboxAbsent = async (bridge, path) => (views.sandbox === undefined ? absent(bridge, path) : views.sandbox === null);
  client._driftState = async deadline => {
    const result = await drift(deadline);
    if (!mutated || waited) return result;
    waited = true;
    during(views);
    return { state: { ...result.state, isLoading: true } };
  };
  return fake;
}

test('a confirmed mutation that waited for the tracker fails when Make changes the VFS or the sandbox, without mutating again', async () => {
  const cases = [
    ['pnpm-lock.yaml', 'new', views => { views.vfs = 'regenerated by Make'; }],
    ['pnpm-lock.yaml', 'new', views => { views.sandbox = 'regenerated by Make'; }],
    ['src/App.tsx', 'new', views => { views.sandbox = 'regenerated by Make'; }],
    ['src/old.ts', null, views => { views.sandbox = 'recreated by Make'; }],
    ['src/old.ts', null, views => { views.vfs = 'recreated by Make'; }],
  ];
  for (const [path, content, during] of cases) {
    const { client, calls } = settlingClient(during);
    const error = await (content === null
      ? client.deleteDurable(path, { expectedSha256: hash('old') })
      : client.writeDurable(path, content, { expectedSha256: hash('old') })).catch(cause => cause);
    assert.equal(error.code, 'MAKE_CONTENT_CHANGED', `${path} ${during}`);
    assert.ok(content === null ? error.confirmedDelete : error.confirmedWrite);
    assert.equal(calls.filter(call => ['write', 'delete'].includes(call[0])).length, 1);
  }
  const kept = settlingClient(() => {});
  assert.equal((await kept.client.writeDurable('pnpm-lock.yaml', 'new', { expectedSha256: hash('old') })).sha256, hash('new'));
  const gone = settlingClient(() => {});
  assert.equal((await gone.client.deleteDurable('src/old.ts', { expectedSha256: hash('old') })).verification, 'tree-vfs-sandbox-delete-matched');
});

test('settling a checked status waits for a lagging listed path, but refuses foreign or version changes', async () => {
  const edited = new Map([...markerWorking, ['src/App.tsx', { mode: '100644', blob: '5'.repeat(40) }]]);
  const status = savedStatus({ persistence: state(), workingFlat: edited });
  const run = (drift, fresh = { ...status, persistence: state(['src/App.tsx']) }) => {
    const { client } = checkedClient({ before: status, drift });
    client.projectStatus = async () => fresh;
    return client.settleCheckedStatus(status);
  };
  assert.deepEqual((await run([state(), state(), state(['src/App.tsx'])])).persistence.pendingPaths, ['src/App.tsx']);
  await assert.rejects(run([state(), state(['src/App.tsx'])], { ...status, persistence: state(['src/App.tsx']), workingTree: 'f'.repeat(40) }),
    { code: 'MAKE_CONTENT_CHANGED' });
  await assert.rejects(run([state(['src/App.tsx', 'src/x.ts'])]), { code: 'MAKE_TRACKER_CHANGED' });
  await assert.rejects(run([{ ...state(['src/App.tsx']), savedVersion: next }]), { code: 'MAKE_TRACKER_CHANGED' });
  const headBase = savedStatus({ persistence: state(), workingFlat: edited, treeSource: 'sandbox-head' });
  assert.equal(await checkedClient({ before: headBase, drift: [state(['src/x.ts'])] }).client.settleCheckedStatus(headBase), headBase);
});

test('settling a deploy status includes planned dot files but omits dot folders in saved and override inventories', async () => {
  const planned = 'src/vendor/atomic-aui/tokens/generated/.generated';
  const unrelated = 'src/other/.local';
  const workingFlat = new Map([...markerWorking,
    [planned, { mode: '100644', blob: '5'.repeat(40) }],
    [unrelated, { mode: '100644', blob: '6'.repeat(40) }]]);
  const pending = state([planned]);
  const status = savedStatus({ persistence: pending, workingFlat });
  const { client } = checkedClient({ before: status, drift: [pending] });
  const plannedPaths = [planned, '.figma-cli/project.json'];
  assert.equal(await client.settleCheckedStatus(status, { plannedPaths }), status);
  const overrideStatus = { ...status, treeSource: 'sandbox-head', workingSha256: new Map() };
  const overrideMake = { savedVersion: base, head,
    savedFiles: [...sinceFlat].map(([path, item]) => ({ path, blob: item.blob })) };
  const override = checkedClient({ before: overrideStatus, drift: [pending] });
  assert.equal(await override.client.settleCheckedStatus(overrideStatus, { overrideMake, plannedPaths }), overrideStatus);
});

test('a deploy save keeps a planned dot file in the final pending check', async () => {
  const planned = 'src/vendor/atomic-aui/tokens/generated/.generated';
  const edited = new Map([...markerWorking, [planned, { mode: '100644', blob: '5'.repeat(40) }]]);
  const pending = state([planned]);
  const before = savedStatus({ persistence: pending, workingFlat: edited });
  const { client, calls } = checkedClient({ before, drift: [pending, pending, { ...state(), savedVersion: next }] });
  const queue = [before, { ...afterStatus(), makeFlat: edited, workingFlat: edited }];
  client.projectStatus = async () => (queue.length > 1 ? queue.shift() : queue[0]);
  const result = await client.saveCheckedVersion('deploy', [planned, '.figma-cli/project.json'], { listed: true });
  assert.deepEqual(calls.find(call => call[0] === 'action')[1].expectedPaths, [planned]);
  assert.deepEqual(result.changedFiles, ['.figma-cli/project.json', planned]);
});

test('a deploy save accepts a saved file mode Make kept, but not different content', async () => {
  const edited = new Map([...markerWorking, ['src/App.tsx', { mode: '100644', blob: '5'.repeat(40) }]]);
  const pending = state(['src/App.tsx']);
  const kept = new Map([...edited, ['src/App.tsx', { mode: '100755', blob: '5'.repeat(40) }]]);
  const run = after => {
    const { client } = checkedClient({ before: savedStatus({ persistence: pending, workingFlat: edited }), drift: [pending, pending, { ...state(), savedVersion: next }] });
    const queue = [savedStatus({ persistence: pending, workingFlat: edited }), after];
    client.projectStatus = async () => (queue.length > 1 ? queue.shift() : queue[0]);
    return client.saveCheckedVersion('deploy', ['src/App.tsx', '.figma-cli/project.json'], { listed: true });
  };
  const ok = await run({ ...afterStatus('f'.repeat(40)), makeFlat: kept, workingFlat: kept });
  assert.deepEqual(ok.modeOnly, ['src/App.tsx']);
  const wrong = new Map([...edited, ['src/App.tsx', { mode: '100644', blob: '6'.repeat(40) }]]);
  const error = await run({ ...afterStatus('f'.repeat(40)), makeFlat: wrong, workingFlat: wrong }).catch(cause => cause);
  assert.match(error.message, /version 9 .* differs from the checked working tree.*Do not retry/);
});

test('override save binds sandbox head and exact working-copy diff before createVersion', async () => {
  const broken = { ...state(), hasBaseline: false, error: true };
  const advancedHead = '9'.repeat(40);
  const edited = new Map([...markerWorking, ['src/App.tsx', { mode: '100644', blob: '5'.repeat(40) }]]);
  const before = savedStatus({ persistence: broken, head: advancedHead, treeSource: 'sandbox-head', workingFlat: edited });
  const { client, calls } = checkedClient({ before, drift: [broken, { ...state(), savedVersion: next }] });
  client._sandboxGit = () => ({ head: async () => advancedHead,
    reaches: async (from, to) => from === advancedHead && to === head,
    commitTree: async sha => { assert.equal(sha, head); return 'recorded-tree'; },
    flatten: async () => sinceFlat });
  const queue = [before, { ...afterStatus(), makeFlat: edited, workingFlat: edited }];
  client.projectStatus = async () => (queue.length > 1 ? queue.shift() : queue[0]);
  const pin = { savedVersion: base, head, expectedDiff: ['.figma-cli/project.json', 'src/App.tsx'],
    allowedPaths: ['.figma-cli/project.json', 'src/App.tsx'] };
  const result = await client.saveCheckedVersion('Override', pin.allowedPaths, { listed: true, overrideMake: pin });
  assert.equal(result.gitSha, next);
  const action = calls.find(call => call[0] === 'action')[1];
  assert.equal(action.overrideMake.savedVersion, base);
  assert.deepEqual(action.expectedPaths, []);
  const moved = checkedClient({ before: { ...before, head: next }, drift: [broken] });
  moved.client._sandboxGit = () => ({ reaches: async () => false });
  await assert.rejects(moved.client.saveCheckedVersion('Override', pin.allowedPaths,
    { listed: true, overrideMake: pin }), /sandbox head is not an ancestor/);
  assert.equal(moved.calls.some(call => call[0] === 'action'), false);
  const wrong = checkedClient({ before, drift: [broken] });
  wrong.client._sandboxGit = client._sandboxGit;
  await assert.rejects(wrong.client.saveCheckedVersion('Override', pin.allowedPaths,
    { listed: true, overrideMake: { ...pin, expectedDiff: ['src/App.tsx'] } }), /unrelated or missing/);
  assert.equal(wrong.calls.some(call => call[0] === 'action'), false);
  const managed = checkedClient({ before: { ...before, workingFlat: new Map([...edited,
    ['.figma/make/site.json', { mode: '100644', blob: '6'.repeat(40) }]]) }, drift: [broken] });
  managed.client._sandboxGit = client._sandboxGit;
  await assert.rejects(managed.client.saveCheckedVersion('Override', pin.allowedPaths,
    { listed: true, overrideMake: pin }), /unrelated or missing.*\.figma\/make\/site\.json/);
  assert.equal(managed.calls.some(call => call[0] === 'action'), false);
});

// The set of differing paths is the same whatever a protected path now holds
// when the sandbox commit is older, so its reviewed content is checked too.
test('override save refuses protected content that changed after review before createVersion', async () => {
  const entry = digit => ({ mode: '100644', blob: digit.repeat(40) });
  const edited = new Map([...sinceFlat, ['src/App.tsx', entry('5')]]);
  const run = async (path, reviewed, held, clientHeld = held, { lateHeld, binary = false, pageGone = false, clientGone = false, threadGone = false, createFails = false } = {}) => {
    const headFlat = new Map([...sinceFlat, [path, entry('6')]]);
    const pin = { savedVersion: base, head, expectedDiff: [path, 'src/App.tsx'], allowedPaths: ['src/App.tsx'] };
    const workingFlat = held === null ? edited : new Map([...edited, [path, { mode: '100644', blob: gitBlobSha(Buffer.from(held)) }]]);
    const pending = state(['src/App.tsx']);
    const before = savedStatus({ persistence: pending, makeFlat: headFlat, workingFlat,
      workingSha256: new Map(held === null ? [] : [[path, hash(held)]]),
      workingText: new Map(binary ? [[path, false]] : []) });
    const { client, calls } = checkedClient({ before, drift: [pending, { ...state(), savedVersion: next }] });
    client._sandboxGit = () => ({ head: async () => head, reaches: async () => true, commitTree: async () => 'recorded-tree', flatten: async () => headFlat });
    client._settleTracker = async current => current;
    const durable = client._durable;
    const reads = [];
    let pageCreated = 0;
    client._durable = async action => {
      if (action.type === 'read') {
        reads.push(action.path);
        if (clientHeld instanceof Error) throw clientHeld;
        return { exists: clientHeld !== null, content: clientHeld };
      }
      if (action.type !== 'save' || lateHeld === undefined) return durable(action);
      calls.push(['action', action]);
      const vfs = { writeFile() {}, deleteFile() {}, fetchEntry: async () => {
        if (pageGone) globalThis.document = { querySelectorAll: () => [] };
        if (clientGone) props.state.sandbox = null;
        if (threadGone) props.chatController.chatSdkState.threadId = null;
        if (lateHeld instanceof Error) throw lateHeld;
        return lateHeld === null ? null : { asyncContents: Promise.resolve(lateHeld) };
      } };
      const props = { codeFileChanges: { isGitSourceOfTruth: true, hasBaseline: true,
        baselineMakeVersionGitSha: base, changedFiles: [{ path: 'src/App.tsx' }], isLoading: false, error: null },
      vfs, state: { sandbox: { createVersion: async () => {
        pageCreated++;
        if (createFails) throw new Error('save failed');
        return { id: 'version-id', versionNumber: 9, gitSha: next };
      } } },
      chatController: { chatSdkState: { threadId: 'thread' } } };
      const previous = globalThis.document;
      globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': { memoizedProps: props } }] };
      try { return await makeDurablePageAction(action); }
      finally { globalThis.document = previous; }
    };
    const queue = [before, { ...afterStatus(), makeFlat: workingFlat, workingFlat }];
    client.projectStatus = async () => (queue.length > 1 ? queue.shift() : queue[0]);
    const result = await client.saveCheckedVersion('Override', pin.allowedPaths, { listed: true, overrideMake: pin,
      plannedContent: new Map([[path, reviewed === null ? null : hash(reviewed)]]) }).catch(cause => cause);
    return { result, reads, created: lateHeld === undefined ? calls.filter(call => call[0] === 'action').length : pageCreated,
      saveAction: calls.find(call => call[0] === 'action')?.[1] };
  };
  for (const path of ['.figma/make/config.json', '.figma-cli/project.json']) {
    for (const [reviewed, held, clientHeld] of [
      ['config2', 'config3', 'config3'], ['config2', null, null], [null, 'config3', 'config3'],
      ['config2', 'config2', 'config3'], ['config2', 'config2', null], [null, null, 'config3'],
    ]) {
      const { result, reads, created } = await run(path, reviewed, held, clientHeld);
      assert.match(result.message, /differs from the plan.*version refused/, `${path}: ${reviewed} -> ${held}, ${clientHeld}`);
      assert.equal(created, 0, path);
      assert.deepEqual(reads, [path]);
    }
    for (const same of ['config2', null]) {
      const { result, reads, created } = await run(path, same, same);
      assert.equal(result.verification, 'saved-version-clean-baseline; saved-content-matched', `${path}: ${same}`);
      assert.equal(created, 1);
      assert.deepEqual(reads, [path]);
    }
    const unreadable = await run(path, 'config2', 'config2', new Error('read failed'));
    assert.match(unreadable.result.message, /could not read back.*version refused/);
    assert.equal(unreadable.created, 0);
    for (const [reviewed, lateHeld] of [
      ['config2', 'config3'], ['config2', null], [null, 'config3'],
      ['config2', new Error('read failed')],
    ]) {
      const { result, created, saveAction } = await run(path, reviewed, reviewed, reviewed, { lateHeld });
      assert.match(result.message, /before createVersion/, path);
      assert.equal(created, 0, path);
      assert.deepEqual(saveAction.protectedFiles, [{ path, expectedContent: reviewed }]);
    }
    const unchanged = await run(path, 'config2', 'config2', 'config2', { lateHeld: 'config2' });
    assert.equal(unchanged.result.verification, 'saved-version-clean-baseline; saved-content-matched');
    assert.equal(unchanged.created, 1);
    const vanished = await run(path, 'config2', 'config2', 'config2', { lateHeld: 'config2', pageGone: true });
    assert.match(vanished.result.message, /page state is unavailable before createVersion/);
    assert.equal(vanished.result.createVersionCalled, undefined);
    assert.equal(vanished.created, 0);
    for (const gone of [{ clientGone: true }, { threadGone: true }]) {
      const missing = await run(path, 'config2', 'config2', 'config2', { lateHeld: 'config2', ...gone });
      assert.match(missing.result.message, /version function or thread is absent or ambiguous/);
      assert.equal(missing.result.createVersionCalled, undefined);
      assert.equal(missing.created, 0);
    }
  }
  const failedVersion = await run('.figma-cli/project.json', 'config2', 'config2', 'config2',
    { lateHeld: 'config2', createFails: true });
  assert.equal(failedVersion.result.createVersionCalled, true);
  assert.equal(failedVersion.created, 1);
  const binaryPath = '.figma/make/icon.png';
  const binary = await run(binaryPath, 'binary', 'binary', new Error('text read forbidden'), { binary: true });
  assert.equal(binary.result.verification, 'saved-version-clean-baseline; saved-content-matched');
  assert.equal(binary.created, 1);
  assert.deepEqual(binary.reads, []);
  assert.deepEqual(binary.saveAction.protectedFiles, []);
  const changedBinary = await run(binaryPath, 'binary', 'changed', new Error('text read forbidden'), { binary: true });
  assert.match(changedBinary.result.message, /differs from the plan.*version refused/);
  assert.equal(changedBinary.created, 0);
  assert.deepEqual(changedBinary.reads, []);
});

// The working-copy inventory never reads .npmrc, and listing exposes no file
// mode: neither a tracked .npmrc nor an executable bit is an override change.
test('override save ignores an uninventoried .npmrc and a mode-only difference from the sandbox head', async () => {
  const broken = { ...state(), hasBaseline: false, error: true };
  const advancedHead = '9'.repeat(40);
  const headFlat = new Map([...sinceFlat, ['.npmrc', { mode: '100644', blob: '6'.repeat(40) }],
    ['scripts/run.sh', { mode: '100755', blob: '7'.repeat(40) }]]);
  const edited = new Map([...markerWorking, ['src/App.tsx', { mode: '100644', blob: '5'.repeat(40) }],
    ['scripts/run.sh', { mode: '100644', blob: '7'.repeat(40) }]]);
  const savedAfter = new Map([...headFlat, ...edited, ['scripts/run.sh', { mode: '100755', blob: '7'.repeat(40) }]]);
  const before = savedStatus({ persistence: broken, head: advancedHead, treeSource: 'sandbox-head', workingFlat: edited });
  const { client, calls } = checkedClient({ before, drift: [broken, { ...state(), savedVersion: next }] });
  client._sandboxGit = () => ({ head: async () => advancedHead,
    reaches: async (from, to) => from === advancedHead && to === head,
    commitTree: async () => 'recorded-tree', flatten: async () => headFlat });
  const queue = [before, { ...afterStatus(), makeFlat: savedAfter, workingFlat: edited }];
  client.projectStatus = async () => (queue.length > 1 ? queue.shift() : queue[0]);
  const pin = { savedVersion: base, head, expectedDiff: ['.figma-cli/project.json', 'src/App.tsx'],
    allowedPaths: ['.figma-cli/project.json', 'src/App.tsx'] };
  const result = await client.saveCheckedVersion('Override', pin.allowedPaths, { listed: true, overrideMake: pin });
  assert.equal(result.gitSha, next);
  assert.deepEqual(result.changedFiles, ['.figma-cli/project.json', 'src/App.tsx']);
  assert.ok(calls.some(call => call[0] === 'action'));
  // A real content change outside the reviewed diff still refuses.
  const changed = new Map([...edited, ['scripts/run.sh', { mode: '100644', blob: '8'.repeat(40) }]]);
  const other = checkedClient({ before: { ...before, workingFlat: changed }, drift: [broken] });
  other.client._sandboxGit = client._sandboxGit;
  await assert.rejects(other.client.saveCheckedVersion('Override', pin.allowedPaths,
    { listed: true, overrideMake: pin }), /unrelated or missing.*scripts\/run\.sh/);
  assert.equal(other.calls.some(call => call[0] === 'action'), false);
});

test('project status exposes the sandbox head inventory when it differs from the saved pointer', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  client.fileKey = 'ScratchKey';
  client._operation = fn => fn(Date.now() + 5000);
  client._driftState = async () => ({ state: state() });
  client._evaluate = async () => ({ generationInProgress: false });
  client._fileBridge = async () => ({ dispose: async () => {} });
  const saved = flat({ 'src/App.tsx': '1'.repeat(40) });
  const current = flat({ 'src/App.tsx': '1'.repeat(40), 'src/new.ts': '2'.repeat(40) });
  client._sandboxGit = () => ({ head: async () => head, headRef: async () => 'ref: refs/heads/main', checkpoint: async () => null,
    commitTree: async rev => rev === base ? 'saved' : 'current',
    flatten: async tree => tree === 'saved' ? saved : current, readFile: async () => null });
  client.inventoryProject = async ({ tracked }) => {
    assert.ok(tracked.includes('src/new.ts'));
    return { state: state(), inventory: new Map([['src/App.tsx', { blob: '1'.repeat(40), sha256: hash('app') }],
      ['src/new.ts', { blob: '2'.repeat(40), sha256: hash('new') }]]), contents: new Map(), excluded: [], batches: 1 };
  };
  const status = await client.projectStatus();
  assert.equal(status.makeFlat.has('src/new.ts'), false);
  assert.equal(status.headFlat.has('src/new.ts'), true);
  assert.equal(status.workingFlat.has('src/new.ts'), true);
});

test('project status compares a saved checkpoint blob with the working file', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  client.fileKey = 'ScratchKey';
  client._operation = fn => fn(Date.now() + 5000);
  const pending = state(['src/new.ts']);
  client._driftState = async () => ({ state: pending });
  client._evaluate = async () => ({ generationInProgress: false });
  client._fileBridge = async () => ({ dispose: async () => {} });
  const bytes = Buffer.from('new\n');
  const blob = gitBlobSha(bytes);
  client._sandboxGit = () => ({ head: async () => head, headRef: async () => 'ref: refs/heads/main',
    checkpoint: async () => ({ activeRef: 'refs/heads/main', sourceCommit: head }),
    commitTree: async rev => rev === base ? 'saved' : 'source',
    flatten: async tree => tree === 'saved' ? new Map([['src/new.ts', { mode: '100644', blob }]]) : new Map(),
    readFile: async () => null, object: async () => ({ type: 'blob', content: bytes }) });
  client.inventoryProject = async () => ({ state: pending,
    inventory: new Map([['src/new.ts', { blob, sha256: hash(bytes) }]]), contents: new Map(), excluded: [], batches: 1 });
  const status = await client.projectStatus();
  assert.equal(status.makeFlat.get('src/new.ts').blob, status.workingFlat.get('src/new.ts').blob);
  assert.equal(status.workingSha256.get('src/new.ts'), hash(bytes));
  assert.equal(savedBaseline(status).ok, true);
});

test('project status reads the client VFS blob of each listed path whose saved and working blobs match', async () => {
  // Git's blob ID: SHA-1 of "blob <length>\0" and the bytes.
  const blob = text => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const listed = state(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  const saved = flat({ 'src/a.ts': blob('a\n'), 'src/b.ts': blob('b\n'), 'src/c.ts': blob('c\n') });
  // The sandbox head is a checkpoint source commit whose blobs differ from the saved version.
  const headTree = flat({ 'src/a.ts': blob('older a\n'), 'src/b.ts': blob('b\n'), 'src/c.ts': blob('c edit\n') });
  const working = new Map([['src/a.ts', { blob: blob('a\n') }], ['src/b.ts', { blob: blob('b\n') }], ['src/c.ts', { blob: blob('c edit\n') }]]);
  const vfs = { 'src/a.ts': 'a\n', 'src/b.ts': 'b typed in the editor\n', 'src/c.ts': 'c edit\n' };
  const run = async ({ moveOnRead = false } = {}) => {
    const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
    client.fileKey = 'ScratchKey';
    client._operation = fn => fn(Date.now() + 5000);
    let moved = false;
    const reads = [];
    client._driftState = async () => ({ state: moved ? { ...listed, savedVersion: next } : listed });
    client._evaluate = async () => ({ generationInProgress: false });
    client._fileBridge = async () => ({ dispose: async () => {} });
    client._sandboxGit = () => ({ head: async () => head, headRef: async () => 'ref: refs/heads/main',
      checkpoint: async () => ({ activeRef: 'refs/heads/main', sourceCommit: head }),
      commitTree: async rev => rev === base ? 'saved' : 'head',
      flatten: async tree => tree === 'saved' ? saved : headTree, readFile: async () => null });
    client.inventoryProject = async () => ({ state: listed, inventory: working, contents: new Map(), excluded: [], batches: 1 });
    client._bridgeRead = async () => { throw new Error('pending content comes from the client VFS, not the sandbox'); };
    client._durable = async action => {
      assert.equal(action.type, 'read');
      reads.push(action.path);
      moved = moveOnRead;
      return { exists: true, content: vfs[action.path] };
    };
    return { status: await client.projectStatus({ pendingContent: true }), reads };
  };
  const { status, reads } = await run();
  assert.deepEqual(reads, ['src/a.ts', 'src/b.ts'], 'a path whose working blob differs from the saved one is never read');
  assert.deepEqual(status.pendingVfsBlobs, new Map([['src/a.ts', blob('a\n')], ['src/b.ts', blob('b typed in the editor\n')]]));
  assert.deepEqual(classifyPending(status), { pendingPaths: ['src/b.ts', 'src/c.ts'], stalePaths: ['src/a.ts'], verified: true });
  await assert.rejects(run({ moveOnRead: true }), /Make state changed while reading pending content/);
});

test('saved inventory keeps protected blob IDs without reading their contents', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  client.fileKey = 'ScratchKey';
  client._operation = fn => fn(Date.now() + 5000);
  client._driftState = async () => ({ state: state() });
  client._evaluate = async () => ({ generationInProgress: false });
  client._fileBridge = async () => ({ dispose: async () => {} });
  const npmrcBlob = '3'.repeat(40);
  const appBlob = '4'.repeat(40);
  const saved = flat({ '.npmrc': npmrcBlob, 'src/App.tsx': appBlob });
  const read = [];
  client._sandboxGit = () => ({ head: async () => head, headRef: async () => 'ref: refs/heads/main', checkpoint: async () => null,
    commitTree: async () => 'saved',
    flatten: async () => saved, readFile: async () => null,
    object: async blob => {
      read.push(blob);
      if (blob === npmrcBlob) throw new Error('Protected .npmrc blob was read');
      return { type: 'blob', content: Buffer.from('app') };
    } });
  client.inventoryProject = async () => ({ state: state(), inventory: new Map([
    ['src/App.tsx', { blob: appBlob, sha256: hash('app') }]]), contents: new Map(), excluded: ['.npmrc'], batches: 1 });
  const status = await client.projectStatus({ savedInventory: true, savedProtected: path => path === '.npmrc' });
  assert.deepEqual(read, [appBlob]);
  assert.equal(status.savedBlobs.get('.npmrc'), npmrcBlob);
  assert.equal(status.savedSha256.get('src/App.tsx'), hash('app'));
  assert.equal(status.savedSha256.has('.npmrc'), false);
});

test('reload waits for a new document and its Make state', async () => {
  const sent = [];
  const client = new MakeClient({ transport: { close() {}, send: async method => { sent.push(method); return {}; } }, timeoutMs: 5000 });
  client.fileKey = 'ScratchKey';
  client._operation = fn => fn(Date.now() + 5000);
  const answers = [true, false, new Error('Execution context was destroyed.'), true];
  client._evaluate = async () => { const next = answers.shift(); if (next instanceof Error) throw next; return next; };
  client._driftState = async () => ({ state: state() });
  const result = await client.reloadPage();
  assert.deepEqual(sent, ['Page.reload']);
  assert.equal(answers.length, 0);
  assert.equal(result.persistence.savedVersion, base);
});

test('durable CDP calls use the operation budget while saves keep ordinary waits', async () => {
  const seen = [];
  const client = new MakeClient({ transport: { timeoutMs: 5000, close() {}, send: async () => ({}),
    evaluate: async (expression, options) => { seen.push(options.timeoutMs); return { exists: false }; } }, timeoutMs: 120000 });
  client.fileKey = 'ScratchKey';
  await client._operation(async deadline => {
    seen.length = 0;
    await client._durable({ type: 'write', path: 'src/big.scss', content: 'x'.repeat(377 * 1024), expectedContent: null }, deadline);
    await client._durable({ type: 'write', path: 'src/small.ts', content: 'x', expectedContent: null }, deadline);
    await client._durable({ type: 'read', path: 'src/big.scss' }, deadline);
    await client._durable({ type: 'write', path: 'src/big.scss', content: 'x'.repeat(2 * 1024 * 1024), expectedContent: null }, Date.now() + 30000);
    await client._treeTransport(deadline).evaluate('true');
    await client._editor({ type: 'inspect' }, deadline);
  }, { durable: true });
  assert.ok(seen[0] > 110000 && seen[0] <= 120000, `large write: ${seen[0]}`);
  assert.ok(seen[1] > 110000 && seen[1] <= 120000, `small write: ${seen[1]}`);
  assert.ok(seen[2] > 110000 && seen[2] <= 120000, `read waits up to the deadline: ${seen[2]}`);
  assert.ok(seen[3] <= 30000, `capped by the deadline: ${seen[3]}`);
  assert.ok(seen[4] > 110000 && seen[4] <= 120000, `tree read-back: ${seen[4]}`);
  assert.ok(seen[5] > 110000 && seen[5] <= 120000, `editor read-back: ${seen[5]}`);
  await client._operation(async deadline => {
    seen.length = 0;
    await client._durable({ type: 'save', title: 'Version', expectedPaths: ['src/small.ts'] }, deadline);
    await client._treeTransport(deadline).evaluate('true');
  });
  assert.equal(seen.length, 2);
  assert.ok(seen.every(wait => wait >= 5000 && wait < 30000), `ordinary waits: ${seen}`);
});

test('a slow fake Make page completes a durable write within its operation deadline', async () => {
  let calls = 0;
  const client = new MakeClient({ transport: { close() {}, send: async () => ({}), timeoutMs: 5000,
    evaluate: async (_expression, { timeoutMs }) => {
      if (++calls === 1) return { accepted: true };
      assert.ok(timeoutMs >= 28000);
      await new Promise(resolve => setTimeout(resolve, 10500));
      return { accepted: true };
    } }, timeoutMs: 30000 });
  client.fileKey = 'ScratchKey';
  assert.deepEqual(await client._operation(deadline => client._durable({ type: 'write', path: 'src/App.tsx', content: 'x', expectedContent: null }, deadline), { durable: true }),
    { accepted: true });
});

test('a hung fake Make page stops at the operation deadline', async () => {
  let calls = 0;
  const client = new MakeClient({ transport: { close() {}, send: async () => ({}), timeoutMs: 0,
    evaluate: () => ++calls === 1 ? { accepted: true } : new Promise(() => {}) }, timeoutMs: 1500 });
  client.fileKey = 'ScratchKey';
  const started = Date.now();
  await assert.rejects(client._operation(deadline => client._durable({ type: 'write', path: 'src/App.tsx', content: 'x', expectedContent: null }, deadline), { durable: true }),
    /Make operation timed out/);
  assert.ok(Date.now() - started < 5000);
});

test('durable write and delete keep the busy-page wait through preflight and read-back', async () => {
  const { client } = fakeClient({ original: 'old' });
  client._operation = async (fn, options) => {
    assert.deepEqual(options, { durable: true });
    return fn(Date.now() + 30000);
  };
  await client.writeDurable('src/App.tsx', 'new', { expectedSha256: hash('old') });
  await client.deleteDurable('src/App.tsx', { expectedSha256: hash('new') });

  const waits = [];
  const scoped = new MakeClient({ transport: { close() {}, timeoutMs: 5000,
    send: async () => ({}), evaluate: async (_expression, { timeoutMs }) => {
      waits.push(timeoutMs);
      return { codeReady: true, needsFilesTab: false, state: state(), editorCount: 1, content: 'new' };
    } }, timeoutMs: 30000 });
  scoped.fileKey = 'ScratchKey';
  await scoped._operation(async deadline => {
    await scoped._ensureCode(deadline);
    await scoped._driftState(deadline);
    await scoped._treeTransport(deadline).evaluate('true');
    await scoped._editor({ type: 'inspect' }, deadline);
  }, { durable: true });
  assert.ok(waits.every(wait => wait >= 28000), `durable waits: ${waits}`);
  assert.equal(scoped._durableOperation, false);
});

// A deep existing file whose post-write read-back outlives the operation
// deadline although Make accepted the bytes.
function uncertainClient({ sandbox = current => current, refuse = false, observed } = {}) {
  const fake = fakeClient({ original: 'old' });
  const { client, calls } = fake;
  client._durableAgreement = async (path, content) => {
    calls.push(['agreement', path, content]);
    if (content === 'new') {
      throw Object.assign(new Error(`Make read-back for ${path} timed out before every view agreed (vfs matched, editor unavailable)`), { observed });
    }
  };
  if (refuse) {
    const durable = client._durable;
    client._durable = async action => action.type === 'write' ? (calls.push(['write', action.path]), { refused: 'Make source changed.' }) : durable(action);
  }
  client._fileBridge = async () => ({ dispose: async () => { calls.push(['dispose']); } });
  client._bridgeRead = async (_bridge, path) => {
    calls.push(['sandbox', path]);
    const { content } = await client._durable({ type: 'read', path });
    return { content: sandbox(content) };
  };
  return fake;
}

test('an uncertain write is read back once and confirmed when VFS and sandbox hold the target bytes', async () => {
  const path = 'src/vendor/atomic-aui/lib/table/table-row.tsx';
  const { client, calls } = uncertainClient();
  await assert.rejects(client.writeDurable(path, 'new', { expectedSha256: hash('old') }), /outcome is uncertain/);
  const confirmed = uncertainClient();
  const result = await confirmed.client.writeDurableConfirmed(path, 'new', { expectedSha256: hash('old') });
  assert.equal(result.verification, 'vfs-sandbox-matched-after-uncertain-write');
  assert.equal(result.changed, true);
  assert.equal(result.sha256, hash('new'));
  assert.equal(result.beforeSha256, hash('old'));
  assert.equal(result.backupPath, '/private/backup');
  assert.equal(result.persistence, 'pending-version');
  assert.match(result.uncertainCause, /timed out before every view agreed/);
  assert.equal(confirmed.calls.filter(call => call[0] === 'write').length, 1);
  // The fake sandbox read reads the fake VFS, hence the inner 'read'.
  assert.deepEqual(confirmed.calls.slice(-4), [['read', path], ['sandbox', path], ['read', path], ['dispose']]);
  assert.equal(calls.some(call => call[0] === 'sandbox'), false);
});

test('an uncertain write whose read-back differs keeps the error and reports what was read', async () => {
  const path = 'src/vendor/atomic-aui/lib/list/list.tsx';
  const { client, calls } = uncertainClient({ sandbox: () => 'old' });
  const error = await client.writeDurableConfirmed(path, 'new', { expectedSha256: hash('old') }).catch(cause => cause);
  assert.match(error.message, /outcome is uncertain: .*Read-back after it: client VFS matched, sandbox different\./);
  assert.deepEqual({ vfs: error.readBack.vfs, sandbox: error.readBack.sandbox, sandboxSha256: error.readBack.sandboxSha256,
    targetSha256: error.readBack.targetSha256 }, { vfs: 'matched', sandbox: 'different', sandboxSha256: hash('old'), targetSha256: hash('new') });
  assert.equal(error.backupPath, '/private/backup');
  assert.equal(calls.filter(call => call[0] === 'write').length, 1);
});

test('an uncertain write whose mounted editor or rendered tree disagreed keeps the error without confirming', async () => {
  for (const observed of [{ vfs: 'matched', sandbox: 'matched', tree: 'present', editor: 'different' },
    { vfs: 'matched', sandbox: 'matched', tree: 'absent' }]) {
    const { client, calls } = uncertainClient({ observed });
    const error = await client.writeDurableConfirmed('src/App.tsx', 'new', { expectedSha256: hash('old') }).catch(cause => cause);
    assert.ok(error instanceof Error, JSON.stringify(observed));
    assert.match(error.message, /outcome is uncertain: .*timed out before every view agreed/);
    assert.deepEqual(error.uncertainWrite.observed, observed);
    assert.equal(calls.filter(call => call[0] === 'write').length, 1);
  }
  const unanswered = uncertainClient({ observed: { vfs: 'matched', sandbox: 'matched', tree: 'present', editor: 'unavailable' } });
  const result = await unanswered.client.writeDurableConfirmed('src/App.tsx', 'new', { expectedSha256: hash('old') });
  assert.equal(result.verification, 'vfs-sandbox-matched-after-uncertain-write');
  assert.equal('observed' in result, false);
});

test('a write the page refused is not read back as if it might have landed', async () => {
  const { client, calls } = uncertainClient({ refuse: true });
  const error = await client.writeDurableConfirmed('src/App.tsx', 'new', { expectedSha256: hash('old') }).catch(cause => cause);
  assert.match(error.message, /Make source changed/);
  assert.equal(error.readBack, undefined);
  assert.equal(calls.some(call => call[0] === 'sandbox'), false);
});

test('a failed read-back after an uncertain write is reported with the original error', async () => {
  const { client, calls } = uncertainClient();
  const bridge = client._fileBridge;
  client._fileBridge = async () => {
    if (calls.some(([type]) => type === 'write')) throw new Error('No Make filesystem connection was observed');
    return bridge();
  };
  await assert.rejects(client.writeDurableConfirmed('src/App.tsx', 'new', { expectedSha256: hash('old') }),
    /outcome is uncertain: .*The read-back after it also failed: No Make filesystem connection/);
});

test('a new file\'s pre-write absence check reuses the ancestor check\'s tree listing', async () => {
  const path = 'public/atomicaui/7.0.2/manifest.json';
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  client.fileKey = 'ScratchKey';
  client._operation = fn => fn(Date.now() + 5000);
  client._ensureCode = async () => ({ busy: false, offline: false, readOnly: false });
  client._driftState = async () => ({ state: state(current === null ? [] : [path]) });
  client._sandboxGit = () => ({ commitTree: async () => 'saved', flatten: async () => new Map() });
  let current = null;
  const listings = [];
  const entries = () => [{ kind: 'folder', path: 'public' }, { kind: 'folder', path: 'public/atomicaui' },
    ...(current === null ? [] : [{ kind: 'folder', path: 'public/atomicaui/7.0.2' }, { kind: 'file', path }])];
  client._sourceTree = async (_deadline, expectedChange, onSnapshot) => {
    listings.push(current === null ? 'before' : 'after');
    if (current !== null) assert.equal(expectedChange.beforeEntries.length, 2);
    const list = entries();
    onSnapshot?.({ entries: list, rows: list.map(entry => ({ name: entry.path })) });
    return list;
  };
  client._durable = async action => {
    if (action.type === 'read') return { exists: current !== null, content: current };
    if (action.type === 'write') { current = action.content; return { accepted: true }; }
  };
  client._fileBridge = async () => ({ dispose: async () => {}, invoke: async (_fn, [, data]) => {
    const names = { code: ['public'], 'code/public': ['atomicaui'], 'code/public/atomicaui': current === null ? [] : ['7.0.2'] }[data.path];
    if (!names) throw new Error('Make filesystem request timed out; outcome is unknown.');
    return { success: true, data: { path: data.path, files: names.map(name => ({ name })) } };
  } });
  client._bridgeRead = async () => ({ content: current });
  const result = await client.writeDurable(path, '{}', { releaseAsset: true });
  assert.equal(result.verification, 'tree-vfs-sandbox-release-matched');
  assert.deepEqual(listings, ['before', 'after']);
});

test('several sandbox files are read in one operation without listing the file tree', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  client.fileKey = 'ScratchKey';
  let operations = 0;
  client._operation = fn => { operations++; return fn(Date.now() + 5000); };
  client._sourceTree = async () => { throw new Error('the tree must not be listed'); };
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async (_bridge, path) => ({ content: `bytes of ${path}` });
  const files = await client.readRemoteFiles(['package.json', 'public/atomicaui/latest.json']);
  assert.equal(operations, 1);
  assert.deepEqual([...files.keys()], ['package.json', 'public/atomicaui/latest.json']);
  assert.equal(files.get('package.json').sha256, hash('bytes of package.json'));
  const slow = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  slow.fileKey = 'ScratchKey';
  slow._operation = fn => fn(Date.now() + 5000);
  let active = 0, peak = 0, activeAtDispose = null;
  const failing = new Set();
  slow._fileBridge = async () => ({ dispose: async () => { activeAtDispose = active; } });
  slow._bridgeRead = async (_bridge, path) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, path.endsWith('0') ? 20 : 2));
    active--;
    if (failing.has(path)) throw new Error(`read failed: ${path}`);
    return { content: `bytes of ${path}` };
  };
  const names = Array.from({ length: 12 }, (_, i) => `src/f${i}`);
  const many = await slow.readRemoteFiles(names);
  assert.deepEqual([...many.keys()], names);
  assert.equal(many.get('src/f3').sha256, hash('bytes of src/f3'));
  assert.equal(peak, 8);
  assert.equal(activeAtDispose, 0);
  // src/f1 fails first in time, but a one-at-a-time loop would stop at src/f0.
  activeAtDispose = null;
  failing.add('src/f0').add('src/f1');
  await assert.rejects(slow.readRemoteFiles(names), /read failed: src\/f0/);
  assert.equal(activeAtDispose, 0);
  assert.throws(() => client.readRemoteFiles([]), /1–64/);
  assert.throws(() => client.readRemoteFiles(['../escape']), /path/i);
});

test('make write still accepts --vendor-tree-fallback', () => {
  const cli = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'make', 'write', '--help'],
    { env: { ...process.env, FIGMA_CLI_NO_UPDATE_CHECK: '1' }, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--vendor-tree-fallback/);
});

// Model the observed split: content read-back succeeds while changedFiles
// still describes the prior tree and isLoading remains false.
function laggingClient(options = {}) {
  const fake = fakeClient(options);
  const { client } = fake;
  const readState = client._driftState;
  const durable = client._durable;
  let prior, remaining = 0;
  const samples = [];
  client._durable = async action => {
    if (['write', 'delete'].includes(action.type)) {
      prior = (await readState()).state;
      remaining = 3;
    }
    return durable(action);
  };
  client._driftState = async () => {
    const result = remaining-- > 0 ? { state: prior } : await readState();
    samples.push(result.state);
    return result;
  };
  return { ...fake, samples };
}

test('confirmed serial writes wait for pending tracker latency without repeating a mutation', async () => {
  const { client, calls, samples } = laggingClient({ original: 'saved' });
  await client.writeDurable('src/a.ts', 'first', { expectedSha256: hash('saved') });
  assert.deepEqual(samples.at(-1).pendingPaths, ['src/a.ts']);
  await client.writeDurable('src/a.ts', 'second', { expectedSha256: hash('first') });
  assert.equal(calls.filter(([type]) => type === 'write').length, 2);
  assert.ok(samples.filter(sample => sample.pendingCount === 0 && !sample.isLoading).length >= 3);
});

test('restoring saved bytes waits for pending removal, and delete waits for its pending change', async () => {
  const { client, samples } = laggingClient({ original: 'saved' });
  await client.writeDurable('src/a.ts', 'edit', { expectedSha256: hash('saved') });
  await client.writeDurable('src/a.ts', 'saved', { expectedSha256: hash('edit') });
  assert.deepEqual(samples.at(-1).pendingPaths, []);
  await client.deleteDurable('src/a.ts', { expectedSha256: hash('saved') });
  assert.deepEqual(samples.at(-1).pendingPaths, ['src/a.ts']);
});

test('save from a fresh client waits for exactly its expected paths before createVersion', async () => {
  const { client, calls } = fakeClient({ version: { id: 'v', versionNumber: 3, gitSha: next } });
  let reads = 0;
  client._driftState = async () => ({ state: calls.some(([type]) => type === 'save')
    ? { ...state(), savedVersion: next } : state(++reads < 4 ? [] : ['src/a.ts']) });
  const saved = await client.saveVersion('Lagged', ['src/a.ts']);
  assert.deepEqual(saved.changedFiles, ['src/a.ts']);
  assert.equal(reads, 4);
  assert.equal(calls.filter(([type]) => type === 'save').length, 1);
});

test('tracker settlement refuses foreign pending changes and baseline movement before saving', async () => {
  for (const changed of [state(['src/foreign.ts']), { ...state(['src/a.ts']), savedVersion: next }]) {
    const { client, calls } = fakeClient();
    let reads = 0;
    client._driftState = async () => ({ state: reads++ ? changed : state() });
    await assert.rejects(client.saveVersion('Refuse', ['src/a.ts']), { code: 'MAKE_TRACKER_CHANGED' });
    assert.equal(calls.some(([type]) => type === 'save'), false);
  }
});

test('missing pending paths time out without a save or a second write', async () => {
  const { client, calls } = fakeClient({ original: 'old' });
  client._operation = fn => fn(Date.now() + 180);
  client._driftState = async () => ({ state: state() });
  const error = await client.writeDurableConfirmed('src/a.ts', 'new', { expectedSha256: hash('old') }).catch(error => error);
  assert.equal(error.code, 'MAKE_TRACKER_UNSETTLED');
  assert.equal(error.confirmedWrite.sha256, hash('new'));
  assert.equal(calls.filter(([type]) => type === 'write').length, 1);
  await assert.rejects(client.saveVersion('Missing', ['src/a.ts']), { code: 'MAKE_TRACKER_UNSETTLED' });
  assert.equal(calls.some(([type]) => type === 'save'), false);
});

test('a tracker change unrelated to the confirmed write is never reconciled into success', async () => {
  const { client, calls } = fakeClient({ original: 'old' });
  client._driftState = async () => ({ state: state(calls.some(([type]) => type === 'write')
    ? ['src/a.ts', 'src/foreign.ts'] : []) });
  await assert.rejects(client.writeDurableConfirmed('src/a.ts', 'new', { expectedSha256: hash('old') }), { code: 'MAKE_TRACKER_CHANGED' });
  assert.equal(calls.filter(([type]) => type === 'write').length, 1);
});

test('settling a checked status accepts an unlisted planned path only at its verified content hash', async () => {
  const edited = new Map([...markerWorking, ['tsconfig.json', { mode: '100644', blob: '5'.repeat(40) }]]);
  const status = savedStatus({ persistence: state(), workingFlat: edited, workingSha256: new Map([['tsconfig.json', hash('main')]]) });
  const settle = verifiedContent => {
    const { client } = checkedClient({ before: status });
    client._operation = fn => fn(Date.now() + 180);
    client._driftState = async () => ({ state: state() });
    return client.settleCheckedStatus(status, { plannedPaths: ['tsconfig.json'], verifiedContent });
  };
  // Make never lists tsconfig.json, yet the working copy holds exactly main's bytes.
  assert.equal(await settle(new Map([['tsconfig.json', hash('main')]])), status);
  // A differing hash, an unrecorded path or no hash keeps the path required.
  await assert.rejects(settle(new Map([['tsconfig.json', hash('other')]])), { code: 'MAKE_TRACKER_UNSETTLED' });
  await assert.rejects(settle(new Map([['src/other.ts', hash('main')]])), { code: 'MAKE_TRACKER_UNSETTLED' });
  await assert.rejects(settle(undefined), { code: 'MAKE_TRACKER_UNSETTLED' });
  // Another pending path is still refused: the exact-pending rule holds.
  const { client } = checkedClient({ before: status, drift: [state(['src/x.ts'])] });
  await assert.rejects(client.settleCheckedStatus(status, { plannedPaths: ['tsconfig.json'],
    verifiedContent: new Map([['tsconfig.json', hash('main')]]) }), { code: 'MAKE_TRACKER_CHANGED' });
});


test('checked save opted into Make-managed config accepts its differences but refuses mixed unrelated edits', async () => {
  const managed = '.figma/make/site.json';
  const working = new Map([...markerWorking, [managed, { mode: '100644', blob: '8'.repeat(40) }]]);
  const good = checkedClient({ before: savedStatus({ workingFlat: working }), after: savedAs(working) });
  const result = await good.client.saveCheckedVersion('Mode', ['.figma-cli/project.json'], { makeManaged: true });
  assert.deepEqual(result.changedFiles, ['.figma-cli/project.json']);
  const other = checkedClient({ before: savedStatus({ workingFlat: new Map([...working, ['src/other.ts', { mode: '100644', blob: '9'.repeat(40) }]]) }) });
  await assert.rejects(other.client.saveCheckedVersion('Mode', ['.figma-cli/project.json'], { makeManaged: true }),
    error => error.message.includes('src/other.ts') && !error.message.includes(managed));
  assert.equal(other.calls.some(call => call[0] === 'action'), false);
  const strict = checkedClient({ before: savedStatus({ workingFlat: working }) });
  await assert.rejects(strict.client.saveCheckedVersion('Mode', ['.figma-cli/project.json']), /unrelated or missing.*\.figma\/make\/site\.json/);
  assert.equal(strict.calls.some(call => call[0] === 'action'), false);
});

test('save-version --first-version saves an expected Make-managed path and refuses an unexpected one', async () => {
  const managed = '.figma/make/site.json';
  const withManaged = new Map([...sinceFlat, [managed, { mode: '100644', blob: '6'.repeat(40) }]]);
  const { client } = firstVersionClient({ statuses: [beforeStatus({ workingFlat: withManaged }), savedAs(withManaged)] });
  const result = await client.saveFirstVersion('First', [managed], { since });
  assert.deepEqual(result.changedFiles, [managed]);
  const unexpected = firstVersionClient({ statuses: [beforeStatus({ workingFlat: new Map([...withManaged, ['src/probe.ts', { mode: '100644', blob: '3'.repeat(40) }]]) })] });
  await assert.rejects(unexpected.client.saveFirstVersion('First', ['src/probe.ts'], { since }), /unrelated or missing.*\.figma\/make\/site\.json/);
  assert.equal(unexpected.calls.some(call => call[0] === 'first'), false);
});

// Make's listing shows no file modes, so every changed file is read as 100644,
// but Make keeps an existing file's mode (live saves, 2026-12-28).
const executable = '100755';
const site = '.figma/make/site.json';
const withModes = (contents, modes) => new Map(Object.entries(contents).map(([path, digit]) => [path, { mode: modes[path] ?? '100644', blob: digit.repeat(40) }]));
const baseModes = { 'src/App.tsx': executable, 'package.json': executable, [site]: executable };
const firstBase = withModes({ 'src/App.tsx': '1', 'package.json': '2', [site]: '7' }, baseModes);
const edited = { 'src/App.tsx': '4', 'package.json': '2', [site]: '6', 'src/new.ts': '3' };
const firstSave = async (saved, { fresh = saved, from = firstBase, read = withModes(edited, { 'package.json': executable }) } = {}) => {
  const { client } = firstVersionClient({ statuses: [
    beforeStatus({ makeFlat: from, workingFlat: read, workingTree: treeOf(read) }),
    { ...savedAs(saved), workingFlat: fresh, workingTree: treeOf(fresh) }] });
  const reader = client._sandboxGit();
  client._sandboxGit = () => ({ ...reader, flatten: async () => from });
  return client.saveFirstVersion('First', [site, 'src/App.tsx', 'src/new.ts'], { since });
};

test('a first save is verified when edited files keep their mode and new files are 100644, and names the misread modes', async () => {
  const kept = withModes(edited, baseModes);
  const result = await firstSave(kept);
  assert.deepEqual(result.modeOnly, [site, 'src/App.tsx']);
  assert.deepEqual([result.tree, result.verification], [treeOf(kept), 'first-version-clean-baseline; saved-tree-matched']);
  // A file that has always been 100644 stays so, and nothing was misread.
  const plain = withModes(edited, {});
  const all = await firstSave(plain, { from: withModes({ 'src/App.tsx': '1', 'package.json': '2', [site]: '7' }, {}), read: plain });
  assert.deepEqual([all.tree, all.modeOnly], [treeOf(plain), undefined]);
});

test('a first save with any other difference stays unverified', async () => {
  const kept = withModes(edited, baseModes);
  const change = (path, entry) => new Map([...kept, [path, entry]]);
  for (const [name, saved, fresh] of [
    ['every edited file lowered to 100644', withModes(edited, { 'package.json': executable })],
    ['one edited file lowered to 100644', change('src/App.tsx', { mode: '100644', blob: '4'.repeat(40) })],
    ['other content in the page file', change('src/App.tsx', { mode: executable, blob: '8'.repeat(40) })],
    ['other content in the site settings', change(site, { mode: executable, blob: '8'.repeat(40) })],
    ['a new file that is not 100644', change('src/new.ts', { mode: executable, blob: '3'.repeat(40) })],
    ['an unchanged file with another mode', change('package.json', { mode: '100644', blob: '2'.repeat(40) })],
    ['an extra file', change('.figma/make/dev.json', { mode: executable, blob: '9'.repeat(40) })],
    ['a missing file', new Map([...kept].filter(([path]) => path !== 'src/new.ts'))],
    ['a working copy that moved on', kept, change('src/new.ts', { mode: '100644', blob: '8'.repeat(40) })],
  ]) {
    await assert.rejects(firstSave(saved, { fresh }), error => error.version?.versionNumber === 1 &&
      error.message.includes(`saved tree ${treeOf(saved)} differs from the checked working tree ${treeOf(kept)}`), name);
  }
});

test('make mode team and solo use the same rule when the site settings changed too', async () => {
  const marker = '.figma-cli/project.json';
  const plain = new Map([...sinceFlat, [site, { mode: executable, blob: '7'.repeat(40) }]]);
  const team = new Map([...plain, [marker, markerWorking.get(marker)]]);
  for (const [from, to] of [[plain, team], [team, plain]]) {
    const read = new Map([...to, [site, { mode: '100644', blob: '6'.repeat(40) }]]);
    const kept = new Map([...to, [site, { mode: executable, blob: '6'.repeat(40) }]]);
    const save = saved => checkedClient({ before: savedStatus({ makeFlat: from, workingFlat: read, workingTree: treeOf(read) }),
      after: savedAs(saved) })
      .client.saveCheckedVersion('Mode', [marker], { makeManaged: true });
    assert.deepEqual((await save(kept)).modeOnly, [site]);
    await assert.rejects(save(read), /differs from the checked working tree/);
  }
});

test('a checked save reports the created version when focus-emulation cleanup fails after createVersion', async () => {
  const { client, calls } = checkedClient({ before: savedStatus() });
  let disables = 0;
  client.transport = { close() {}, evaluate: async () => true, send: async (method, params) => {
    if (method === 'Emulation.setFocusEmulationEnabled' && params.enabled === false && disables++ === 0) throw new Error('renderer gone');
    return {};
  } };
  client._operation = MakeClient.prototype._operation;
  const error = await client.saveCheckedVersion('Mode', ['.figma-cli/project.json']).catch(cause => cause);
  assert.equal(calls.filter(call => call[0] === 'action').length, 1);
  assert.match(error.message, /focus emulation could not be disabled/);
  assert.deepEqual([error.version?.versionId, error.version?.versionNumber, error.version?.gitSha], ['version-id', 9, next]);
});
