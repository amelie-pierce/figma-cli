import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { program } from '../src/lib/cli-core.js';
import { gitBlobSha } from '../src/git-tree.js';
import { MakeClient } from '../src/make-client.js';
import '../src/commands/make.js';
import { compareVendor, digest, driftExitCode, externalReceipt, vendorManifest } from '../src/make-drift.js';
import { makePersistenceState } from '../src/make-persistence.js';

const root = 'src/vendor/atomic-aui';
const gitSha = 'a'.repeat(40);
const clean = { mode: 'git', hasBaseline: true, savedVersion: gitSha, pendingCount: 0, pendingPaths: [], isLoading: false, error: false };
const expected = { 'a.ts': Buffer.from('alpha\n'), 'tokens/generated/.generated': Buffer.from('sentinel\n') };
const manifestBytes = Buffer.from(JSON.stringify({ files: Object.entries(expected).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: digest(bytes) })) }));
const manifest = vendorManifest(manifestBytes, root);
const info = bytes => ({ bytes: bytes.length, sha256: digest(bytes) });
const inventory = additions => new Map(Object.entries({
  ...Object.fromEntries(Object.entries(expected).map(([path, bytes]) => [path, info(bytes)])),
  'VENDOR.json': info(manifestBytes), ...additions,
}));
const compare = (files, more = {}) => compareVendor(manifest, files, {
  manifestFile: files.get('VENDOR.json'), stateBefore: clean, stateAfter: clean, ...more,
});

test('vendor classifications and exit codes include missing, mismatched and extra files', () => {
  const matched = compare(inventory());
  assert.equal(driftExitCode(matched), 0);
  assert.deepEqual(matched.counts, { matched: 2, mismatched: 0, missing: 0, extra: 0 });
  const files = inventory({ 'a.ts': info(Buffer.from('changed')), 'new.ts': info(Buffer.from('extra')) });
  files.delete('tokens/generated/.generated');
  const result = compare(files);
  assert.equal(driftExitCode(result), 1);
  assert.deepEqual(result.counts, { matched: 0, mismatched: 1, missing: 1, extra: 1 });
  assert.deepEqual(Object.fromEntries(result.files.map(file => [file.path, file.status])), {
    'a.ts': 'mismatched', 'new.ts': 'extra', 'tokens/generated/.generated': 'missing',
  });
});

test('pending, missing baseline, mode and changing state fail persistence proof', () => {
  const files = inventory();
  for (const state of [
    { ...clean, pendingCount: 1 }, { ...clean, savedVersion: null },
    { ...clean, mode: 'snapshot' }, { ...clean, isLoading: true }, null,
  ]) assert.equal(driftExitCode(compare(files, { stateAfter: state })), 1);
  assert.match(compare(files, { stateAfter: { ...clean, pendingCount: 1 } }).reasons.join(' '), /pending/);
  assert.match(compare(files, { stateAfter: { ...clean, mode: 'snapshot' } }).reasons.join(' '), /Snapshot/);
  assert.equal(driftExitCode(compare(files, { manifestFile: null })), 1);
});

test('external receipt pins exact file, manifest and saved git revision', () => {
  const bytes = Buffer.from(JSON.stringify({ fileKey: 'ExactKey', manifestSha256: manifest.sha256, savedVersionGitSha: gitSha }));
  const receipt = externalReceipt(bytes, { fileKey: 'ExactKey', manifestSha256: manifest.sha256 });
  assert.equal(driftExitCode(compare(inventory(), { receipt })), 0);
  assert.equal(driftExitCode(compare(inventory(), { receipt, stateAfter: { ...clean, savedVersion: 'b'.repeat(40) } })), 1);
  assert.throws(() => externalReceipt(bytes, { fileKey: 'WrongKey', manifestSha256: manifest.sha256 }), /pin/);
});

test('manifest rejects missing hashes, self entries and ambiguous paths', () => {
  for (const files of [[{ path: 'a.ts', bytes: 1 }],
    [{ path: 'VENDOR.json', bytes: 1, sha256: digest('x') }],
    [{ path: '../a.ts', bytes: 1, sha256: digest('x') }],
    [{ path: 'a.ts', bytes: 1, sha256: digest('x') }, { path: 'A.ts', bytes: 1, sha256: digest('x') }]]) {
    assert.throws(() => vendorManifest(Buffer.from(JSON.stringify({ files })), root));
  }
});

test('mode detection reads bounded React state for git and snapshot modes', () => {
  const previous = globalThis.document;
  const codeFileChanges = { isGitSourceOfTruth: true, hasBaseline: true,
    baselineMakeVersionGitSha: gitSha, changedFiles: [], isLoading: false, error: null };
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': {
    memoizedProps: { codeFileChanges }, memoizedState: null, child: null, sibling: null,
  } }] };
  try {
    assert.deepEqual(makePersistenceState(), { state: clean });
    codeFileChanges.isGitSourceOfTruth = false;
    codeFileChanges.baselineMakeVersionGitSha = null;
    codeFileChanges.changedFiles = [{ path: 'src/App.tsx' }];
    assert.equal(makePersistenceState().state.mode, 'snapshot');
    assert.equal(makePersistenceState().state.pendingCount, 1);
  } finally { globalThis.document = previous; }
});

test('persistence discovery finds direct providers in large trees and rejects disagreements', () => {
  const previous = globalThis.document;
  const state = pending => ({ codeFileChanges: { isGitSourceOfTruth: true, hasBaseline: true,
    baselineMakeVersionGitSha: gitSha, changedFiles: pending ? [{ path: 'src/App.tsx' }] : [], isLoading: false, error: null } });
  const tree = (fillers, props, hooks = null) => {
    let child = { memoizedProps: state(true), memoizedState: null, child: null, sibling: null };
    for (let i = 0; i < fillers; i++) child = { memoizedProps: props(), memoizedState: hooks, child, sibling: null };
    return { memoizedProps: state(false), memoizedState: null, child, sibling: null };
  };
  const longHooks = { memoizedState: null, next: null };
  for (let i = 0, hook = longHooks; i < 100; i++) hook = hook.next = { memoizedState: null, next: null };
  const results = [];
  try {
    for (const root of [tree(0, () => null), tree(50001, () => ({})), tree(100001, () => null), tree(1, () => null, longHooks)]) {
      globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': root }] };
      results.push(makePersistenceState());
    }
  } finally { globalThis.document = previous; }
  assert.deepEqual(results[0].state, { ambiguous: true, count: 2 });
  assert.deepEqual(results[1].state, { ambiguous: true, count: 2 });
  assert.equal(results[2].state, null); // The fiber traversal budget still fails closed.
  assert.deepEqual(results[3].state, { ambiguous: true, count: 2 });
});

test('persistence discovery ignores unrelated deep objects without losing the provider', () => {
  const previous = globalThis.document;
  const codeFileChanges = { isGitSourceOfTruth: true, hasBaseline: true,
    baselineMakeVersionGitSha: gitSha, changedFiles: [], isLoading: false, error: null };
  const list = Array.from({ length: 33 }, () => ({}));
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': {
    memoizedProps: { codeFileChanges, list, nested: { a: { b: { c: { d: {} } } } } },
    memoizedState: null, child: null, sibling: null,
  } }] };
  try {
    assert.deepEqual(makePersistenceState(), { state: clean });
  } finally { globalThis.document = previous; }
});

async function driftWith(scan, status) {
  const fs = new Map([...Object.entries(expected).map(([path, bytes]) => [`${root}/${path}`, bytes]), [`${root}/VENDOR.json`, manifestBytes]]);
  const calls = [];
  const directory = {
    [root]: [{ name: 'a.ts', isFile: true, isDirectory: false },
      { name: 'tokens', isFile: false, isDirectory: true },
      { name: 'VENDOR.json', isFile: true, isDirectory: false }],
    [`${root}/tokens`]: [{ name: 'generated', isFile: false, isDirectory: true }],
    [`${root}/tokens/generated`]: [{ name: '.generated', isFile: true, isDirectory: false }],
  };
  const client = new MakeClient({ transport: { close() {}, send: async () => ({}) }, timeoutMs: 5000 });
  client.fileKey = 'ExactKey';
  client._evaluate = async () => scan;
  client.projectStatus = async options => {
    assert.deepEqual(options, { pendingContent: true });
    if (!status) throw new Error('A clean or unavailable tracker needs no content read.');
    return status;
  };
  client._fileBridge = async () => ({
    dispose: async () => {},
    invoke: async (_fn, [type, data]) => {
      calls.push({ type, data });
      if (type === 'fs/dir/list') {
        const path = data.path.slice(5);
        return { success: true, data: { path: data.path,
          files: directory[path]?.map(file => ({ path: file.name, ...file })) } };
      }
      const bytes = fs.get(data.path.slice(5));
      return { success: !!bytes, data: { path: data.path, encoding: 'base64', content: bytes?.toString('base64') } };
    },
  });
  return { result: await client.drift(manifestBytes, { root }), calls };
}

test('read-only client inventory includes nested dotfiles and never sends writes', async () => {
  const { result, calls } = await driftWith({ state: clean });
  assert.equal(result.ok, true);
  assert.deepEqual(result.scanTruncation, { arrayItems: 0, depth: 0 });
  assert.equal(result.counts.matched, 2);
  assert.ok(result.files.some(file => file.path === 'tokens/generated/.generated' && file.status === 'matched'));
  assert.ok(calls.filter(call => call.type === 'fs/dir/list').every(call => call.data.includeHidden === true));
  assert.ok(calls.every(call => ['fs/dir/list', 'fs/file/read'].includes(call.type)));
});

test('disagreeing codeFileChanges snapshots leave persistence unverified and exit nonzero', async () => {
  const previous = globalThis.document;
  const provider = pending => ({ codeFileChanges: { isGitSourceOfTruth: true, hasBaseline: true,
    baselineMakeVersionGitSha: gitSha, changedFiles: pending ? [{ path: 'src/App.tsx' }] : [], isLoading: false, error: null } });
  globalThis.document = { querySelectorAll: () => [{ '__reactFiber$test': {
    memoizedProps: provider(false), memoizedState: null, sibling: null,
    child: { memoizedProps: provider(true), memoizedState: null, child: null, sibling: null },
  } }] };
  let scan;
  try { scan = makePersistenceState(); } finally { globalThis.document = previous; }
  const { result } = await driftWith(scan);
  assert.equal(result.persistence, null);
  assert.ok(result.reasons.includes('Make saving mode or pending state is unavailable'));
  assert.equal(driftExitCode(result), 1);
});

const listedPath = 'src/App.tsx';
const listed = { ...clean, pendingCount: 1, pendingPaths: [listedPath] };
const savedBlob = gitBlobSha(Buffer.from('export default 1;\n'));
const editedBlob = gitBlobSha(Buffer.from('export default 2;\n'));
const listedStatus = ({ working = savedBlob, vfs = savedBlob, persistence = listed, extra } = {}) => ({
  persistence, treeSource: 'saved-version', savedMissing: false,
  makeFlat: new Map([[listedPath, { blob: savedBlob, mode: '100644' }]]),
  workingFlat: new Map([[listedPath, { blob: working, mode: '100644' }], ...(extra ? [[extra, { blob: editedBlob, mode: '100644' }]] : [])]),
  pendingVfsBlobs: new Map([[listedPath, vfs]]),
});

test('drift accepts a listed path whose own saved, working and client VFS content match', async () => {
  for (const status of [listedStatus(), listedStatus({ extra: 'pnpm-lock.yaml' })]) {
    const { result } = await driftWith({ state: listed }, status);
    assert.equal(result.ok, true);
    assert.equal(driftExitCode(result), 0);
    assert.deepEqual(result.pendingPaths, []);
    assert.deepEqual(result.stalePendingPaths, [listedPath]);
    assert.equal(result.persistence.pendingCount, 1);
  }
});

test('drift still refuses an edited, unverified or moved listed path', async () => {
  for (const status of [
    listedStatus({ working: editedBlob }), listedStatus({ vfs: editedBlob }),
    listedStatus({ vfs: editedBlob, extra: 'pnpm-lock.yaml' }), { ...listedStatus(), treeSource: 'sandbox-head' },
    listedStatus({ persistence: { ...listed, savedVersion: 'b'.repeat(40) } }),
  ]) {
    const { result } = await driftWith({ state: listed }, status);
    assert.equal(driftExitCode(result), 1);
    assert.deepEqual(result.reasons, ['Make has pending changes']);
    assert.deepEqual(result.pendingPaths, [listedPath]);
    assert.deepEqual(result.stalePendingPaths, []);
  }
  const { result: snapshot } = await driftWith({ state: { ...listed, mode: 'snapshot' } });
  assert.equal(driftExitCode(snapshot), 1);
  assert.deepEqual(snapshot.pendingPaths, [listedPath]);
});

test('make drift prints the effective pending count beside the raw tracker count', async t => {
  const home = mkdtempSync(join(tmpdir(), 'figma-cli-make-drift-'));
  const manifestPath = join(home, 'VENDOR.json');
  writeFileSync(manifestPath, manifestBytes);
  const proto = MakeClient.prototype;
  const original = Object.fromEntries(['connect', 'close', 'inventoryVendor', 'projectStatus'].map(name => [name, proto[name]]));
  const saved = { exitCode: process.exitCode, log: console.log, error: console.error };
  const lines = [];
  const run = async status => {
    lines.length = 0;
    process.exitCode = undefined;
    proto.projectStatus = async () => status;
    const command = program.commands.find(c => c.name() === 'make').commands.find(c => c.name() === 'drift');
    command.setOptionValue('json', undefined);
    await program.parseAsync(['node', 'figma-cli', 'make', 'drift', '--file', 'ExactKey', '--manifest', manifestPath], { from: 'node' });
    return { exitCode: process.exitCode, head: lines[0] };
  };
  proto.connect = async function () { this.fileKey = 'ExactKey'; };
  proto.close = () => {};
  proto.inventoryVendor = async () => ({ inventory: inventory(), contents: new Map(), state: listed, batches: 1 });
  console.log = line => lines.push(String(line));
  console.error = line => t.diagnostic(String(line));
  try {
    assert.deepEqual(await run(listedStatus()), { exitCode: 0,
      head: `Make ExactKey: git mode, saved ${gitSha}, pending 0 (raw 1)` });
    assert.deepEqual(await run(listedStatus({ vfs: editedBlob })), { exitCode: 1,
      head: `Make ExactKey: git mode, saved ${gitSha}, pending 1 (raw 1)` });
  } finally {
    Object.assign(proto, original);
    console.log = saved.log;
    console.error = saved.error;
    process.exitCode = saved.exitCode;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a 265-file inventory is split into bounded renderer batches', async () => {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 120000 });
  client.fileKey = 'Scratch';
  const files = Array.from({ length: 265 }, (_, index) => `file-${String(index).padStart(3, '0')}.ts`);
  let batches = 0;
  let calls = 0;
  client._operation = async fn => { batches++; return fn(Date.now() + 120000); };
  client._driftState = async () => ({ state: clean });
  client._fileBridge = async () => ({ dispose: async () => {}, invoke: async (_fn, [type, data]) => {
    calls++;
    assert.equal(type, 'fs/dir/list');
    assert.equal(data.includeHidden, true);
    return { success: true, data: { path: data.path, files: files.map(name => ({ name, path: name, isFile: true, isDirectory: false, size: 1 })) } };
  } });
  client._bridgeReadBytes = async () => { calls++; return Buffer.from('x'); };
  const result = await client.inventoryVendor(root, { batchSize: 24 });
  assert.equal(result.inventory.size, 265);
  assert.equal(batches, 12);
  assert.equal(calls, 266);
});
