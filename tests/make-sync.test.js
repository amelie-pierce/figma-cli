import { batchThrough } from './make-batch-fake.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { applySync, exportDelta, parsePackage, parseRequest, planSync, syncReceipt, validatePlanDigest, writeApplyOutputs } from '../src/make-sync.js';
import { compareVendor, digest, vendorManifest, verifyGeneratedManifest } from '../src/make-drift.js';
import { MakeClient } from '../src/make-client.js';
import { contentPending } from '../src/make-checkpoint.js';
import { gitBlobSha } from '../src/git-tree.js';

const root = 'src/vendor/atomic-aui';
const path = `${root}/lib/Button.tsx`;
const commit = 'a'.repeat(40);
const saved = 'b'.repeat(40);
const info = bytes => bytes == null ? null : { bytes: bytes.length, sha256: digest(bytes) };
const text = value => Buffer.from(value);
const state = { mode: 'git', hasBaseline: true, savedVersion: saved, pendingCount: 0,
  pendingPaths: [], isLoading: false, error: false };

function generation(files) {
  const rows = [...files].map(([name, bytes]) => ({ path: name, ...info(bytes) }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const tree = { fileCount: rows.length, bytes: rows.reduce((n, f) => n + f.bytes, 0),
    digest: digest(rows.map(f => `${f.path}\t${f.bytes}\t${f.sha256}\n`).join('')) };
  return text(`${JSON.stringify({ schema: 'atomic-cli/generated-manifest@1', tree, files: rows })}\n`);
}

function fixture({ base = 'base', make = base, workspace = 'next', choice, direction = 'workspace-to-make' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'make-sync-'));
  const tokens = new Map([['.generated', text('sentinel\n')], ['splash-bootstrap.js', text('splash\n')]]);
  const generationBytes = generation(tokens);
  const baseline = new Map([
    ['lib/Button.tsx', base == null ? null : text(base)],
    ['tokens/generated/.generated', tokens.get('.generated')],
    ['tokens/generated/splash-bootstrap.js', tokens.get('splash-bootstrap.js')],
    ['tokens/generated.manifest.json', generationBytes],
  ].filter(([, bytes]) => bytes));
  const baselineBytes = text(JSON.stringify({ source: { repository: 'example/repo', path: 'modules/design/atomic-aui/src',
    commit: 'e'.repeat(40), commitDate: '2026-10-12T00:00:00Z' },
  files: [...baseline].map(([name, bytes]) => ({ path: name, ...info(bytes) })) }));
  const contents = new Map([...baseline]);
  if (make == null) contents.delete('lib/Button.tsx'); else contents.set('lib/Button.tsx', text(make));
  contents.set('VENDOR.json', baselineBytes);
  const inventory = new Map([...contents].map(([name, bytes]) => [name, { path: name, ...info(bytes) }]));
  if (workspace != null) {
    const absolute = join(directory, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, workspace);
  }
  const packageData = { manifest: { source: { commit }, generationManifest: { sha256: digest(generationBytes) },
    tree: { digest: 'c'.repeat(64) } }, files: tokens, sha256: 'd'.repeat(64) };
  const request = { schema: 'figma-cli/make-sync-request@1', fileKey: 'Scratch', who: 'Engineer',
    requestId: 'request-1', requestedAt: '2026-10-13T00:00:00.000Z', direction, workspaceCommit: commit,
    files: [{ path, baselineSha256: info(baseline.get('lib/Button.tsx'))?.sha256 ?? null,
      workspaceSha256: workspace == null ? null : digest(workspace), dependencies: [] }],
    choices: choice ? { [path]: choice } : {} };
  const args = { request, requestSha256: digest(JSON.stringify(request)), packageData, baselineBytes,
    candidateDir: directory, generationManifestBytes: null, inventory, contents, state, fileKey: 'Scratch' };
  return { args, directory, dispose: () => rmSync(directory, { recursive: true, force: true }) };
}

test('source-only plan records hashes, diff, scope and digest', () => {
  const f = fixture();
  try {
    const { plan } = planSync(f.args);
    assert.equal(plan.actions[0].kind, 'source-only');
    assert.equal(plan.actions[0].operation, 'write');
    assert.equal(plan.actions[0].before.sha256, digest('base'));
    assert.equal(plan.actions[0].after.sha256, digest('next'));
    assert.deepEqual(plan.actions[0].diff.added, ['next']);
    assert.deepEqual(plan.unresolved, []);
    validatePlanDigest(plan);
    assert.throws(() => validatePlanDigest({ ...plan, makeVersion: '0'.repeat(40) }), /digest mismatch/);
  } finally { f.dispose(); }
});

test('workspace VENDOR candidate pins the new source commit and exact reviewed inventory', () => {
  const f = fixture();
  try {
    const baseline = JSON.parse(f.args.baselineBytes);
    const candidate = { ...baseline, source: { ...baseline.source, commit, commitDate: '2026-10-15T00:00:00Z' },
      files: baseline.files.map(file => file.path === 'lib/Button.tsx' ? { ...file, ...info(text('next')) } : file) };
    const bytes = text(`${JSON.stringify(candidate)}\n`);
    const location = join(f.directory, root, 'VENDOR.json');
    writeFileSync(location, bytes);
    assert.deepEqual(planSync(f.args).vendorBytes, bytes);
    writeFileSync(location, `${JSON.stringify({ ...candidate, source: { ...candidate.source, repository: 'other/repo' } })}\n`);
    assert.throws(() => planSync(f.args), /metadata differs/);
  } finally { f.dispose(); }
});

test('scoped sync ignores a stale or broader workspace VENDOR candidate', () => {
  const f = fixture();
  try {
    const baseline = JSON.parse(f.args.baselineBytes);
    const location = join(f.directory, root, 'VENDOR.json');
    const computed = (() => { const g = fixture(); try { return planSync(g.args).vendorBytes; } finally { g.dispose(); } })();
    writeFileSync(location, f.args.baselineBytes);
    assert.deepEqual(planSync(f.args).vendorBytes, computed);
    const broader = { ...baseline, source: { ...baseline.source, commit, commitDate: '2026-10-15T00:00:00Z' },
      files: baseline.files.map(file => file.path === 'lib/Button.tsx' ? { ...file, ...info(text('next')) }
        : file.path === 'tokens/generated/.generated' ? { ...file, ...info(text('other')) } : file) };
    writeFileSync(location, `${JSON.stringify(broader)}\n`);
    assert.deepEqual(planSync(f.args).vendorBytes, computed);
    const samePaths = file => file.path === 'lib/Button.tsx' ? { ...file, ...info(text('older')) } : file;
    for (const stale of [{ ...broader, files: baseline.files.map(samePaths) },
      { ...broader, source: { ...broader.source, commit: 'f'.repeat(40) },
        files: baseline.files.map(file => file.path === 'lib/Button.tsx' ? { ...file, ...info(text('next')) } : file) }]) {
      writeFileSync(location, `${JSON.stringify(stale)}\n`);
      assert.deepEqual(planSync(f.args).vendorBytes, computed);
    }
  } finally { f.dispose(); }
});

test('kit release files beside the vendored library never reach drift, sync plans or export deltas', async () => {
  const f = fixture({ make: 'changed', workspace: 'base' });
  try {
    const kit = new Map([
      ...[...f.args.contents].map(([name, bytes]) => [`${root}/${name}`, bytes]),
      ['public/atomicaui/latest.json', text('{"version":"7.0.0"}')],
      ['public/atomicaui/7.0.0/manifest.json', text('{}')],
      ['public/atomicaui/7.0.0/atomicaui-7.0.0.tar.gz.b64.000', text('AAAA')],
    ]);
    const client = new MakeClient({ transport: { close() {} }, timeoutMs: 120000 });
    client.fileKey = 'Scratch';
    client._operation = async fn => fn(Date.now() + 120000);
    client._driftState = async () => ({ state });
    client._fileBridge = async () => ({ dispose: async () => {}, invoke: async (_fn, [type, data]) => {
      assert.equal(type, 'fs/dir/list');
      const directory = data.path.slice('code/'.length);
      const entries = new Map();
      for (const name of kit.keys()) {
        if (!name.startsWith(`${directory}/`)) continue;
        const [first, ...rest] = name.slice(directory.length + 1).split('/');
        entries.set(first, rest.length > 0);
      }
      return { success: true, data: { path: data.path, files: [...entries].map(([name, isDirectory]) => ({ name, path: name,
        isFile: !isDirectory, isDirectory, size: isDirectory ? undefined : kit.get(`${directory}/${name}`).length })) } };
    } });
    client._bridgeReadBytes = async (_bridge, name) => kit.get(name);
    const scan = await client.inventoryVendor(root, { includeBytes: true });
    const args = { ...f.args, inventory: scan.inventory, contents: scan.contents };
    const release = value => String(value).includes('public/atomicaui');
    const drift = compareVendor(vendorManifest(f.args.baselineBytes, root), scan.inventory,
      { manifestFile: scan.inventory.get('VENDOR.json'), stateBefore: state, stateAfter: state });
    const { plan } = planSync(args);
    const delta = exportDelta({ ...args, who: 'Engineer' });
    assert.deepEqual(drift.files.filter(file => file.status !== 'matched').map(file => file.path), ['lib/Button.tsx']);
    assert.deepEqual(plan.actions.map(action => action.path), [path]);
    assert.deepEqual(plan.outOfScopeDrift, []);
    assert.deepEqual(delta.files.map(file => file.path), [path]);
    for (const output of [drift.files.map(file => file.path), plan.beforeInventory.map(file => file.path), plan.outOfScopeDrift,
      plan.actions.map(action => action.path), delta.files.map(file => file.path)]) {
      assert.equal(output.some(release), false);
    }
  } finally { f.dispose(); }
});

test('older kit without generated.manifest accepts the matching committed package manifest for dry-run sync', () => {
  const f = fixture({ workspace: 'base' });
  try {
    const generationBytes = f.args.contents.get('tokens/generated.manifest.json');
    f.args.generationManifestBytes = generationBytes;
    f.args.contents.delete('tokens/generated.manifest.json');
    f.args.inventory.delete('tokens/generated.manifest.json');
    const baseline = JSON.parse(f.args.baselineBytes);
    baseline.files = baseline.files.filter(file => file.path !== 'tokens/generated.manifest.json');
    f.args.baselineBytes = text(JSON.stringify(baseline));
    f.args.contents.set('VENDOR.json', f.args.baselineBytes);
    f.args.inventory.set('VENDOR.json', { path: 'VENDOR.json', ...info(f.args.baselineBytes) });
    const { plan } = planSync(f.args);
    assert.deepEqual(plan.outOfScopeDrift, []);
    assert.deepEqual(plan.actions.map(action => action.operation), ['keep']);
  } finally { f.dispose(); }
});

test('destination-only, two-sided, delete/edit and same-path additions stay unresolved without choice', () => {
  for (const scenario of [
    { make: 'changed', workspace: 'base' },
    { make: 'changed', workspace: 'other' },
    { make: null, workspace: 'other' },
    { base: null, make: 'make-added', workspace: 'workspace-added' },
  ]) {
    const f = fixture(scenario);
    try {
      const { plan } = planSync(f.args);
      assert.deepEqual(plan.unresolved, [path]);
      assert.equal(plan.actions[0].operation, 'keep');
    } finally { f.dispose(); }
  }
});

test('explicit conflict choices select Make, workspace, merged bytes or stop', () => {
  for (const [choice, expected] of [
    [{ action: 'override-make' }, digest('other')],
    [{ action: 'override-workspace' }, digest('changed')],
    [{ action: 'stop' }, digest('changed')],
  ]) {
    const f = fixture({ make: 'changed', workspace: 'other', choice });
    try {
      const { plan } = planSync(f.args);
      assert.equal(plan.actions[0].after.sha256, expected);
      assert.equal(plan.unresolved.length, choice.action === 'stop' ? 1 : 0);
    } finally { f.dispose(); }
  }
  const f = fixture({ make: 'changed', workspace: 'other', choice: { action: 'merged', file: 'merged.tsx', expectedSha256: digest('merged') } });
  try {
    writeFileSync(join(f.directory, 'merged.tsx'), 'merged');
    assert.equal(planSync(f.args).plan.actions[0].after.sha256, digest('merged'));
    f.args.request.choices[path].expectedSha256 = digest('wrong');
    assert.throws(() => planSync(f.args), /Merged result hash differs/);
  } finally { f.dispose(); }
});

test('request rejects undeclared dependencies, invalid direction and token candidate drift', () => {
  const f = fixture();
  try {
    assert.deepEqual(parseRequest(text(JSON.stringify(f.args.request)), 'Scratch'), f.args.request);
    f.args.request.files[0].dependencies = [`${root}/lib/Missing.tsx`];
    assert.throws(() => parseRequest(text(JSON.stringify(f.args.request)), 'Scratch'), /Dependency absent/);
    f.args.request.files[0].dependencies = [];
    assert.throws(() => parseRequest(text(JSON.stringify({ ...f.args.request, direction: 'make-to-workspace' })), 'Scratch'),
      /make export-delta.*intake-make-delta/);
    f.args.inventory.get('tokens/generated/.generated').sha256 = digest('tampered');
    assert.throws(() => planSync(f.args), /Generated tokens differ/);
  } finally { f.dispose(); }
});

test('export emits intake-make-delta files shape and refuses unsaved or generated-token edits', () => {
  const f = fixture({ make: 'changed', workspace: 'base' });
  try {
    const delta = exportDelta({ ...f.args, who: 'Engineer' });
    assert.deepEqual(delta.files.map(file => file.path), [path]);
    assert.equal(delta.files[0].status, 'changed');
    assert.equal(delta.files[0].conflict, false);
    assert.deepEqual(delta.conflicts, []);
    assert.equal(Buffer.from(delta.files[0].contentBase64, 'base64').toString(), 'changed');
    assert.deepEqual(JSON.parse(JSON.stringify(delta)).files.map(file => ({ path: file.path })), [{ path }]);
    assert.throws(() => exportDelta({ ...f.args, state: { ...state, pendingCount: 1, pendingPaths: [path] }, who: 'Engineer' }), /Unsaved/);
    f.args.inventory.get('tokens/generated/.generated').sha256 = digest('tampered');
    assert.throws(() => exportDelta({ ...f.args, who: 'Engineer' }), /Generated token/);
  } finally { f.dispose(); }
});

test('export includes explicitly named unchanged dependencies and checks tokens outside selected scope', () => {
  const f = fixture({ make: 'changed' });
  try {
    const support = 'lib/button/support.ts';
    const bytes = text('support');
    const manifest = JSON.parse(f.args.baselineBytes.toString());
    manifest.files.push({ path: support, ...info(bytes) });
    f.args.baselineBytes = text(JSON.stringify(manifest));
    f.args.contents.set(support, bytes);
    f.args.inventory.set(support, { path: support, ...info(bytes) });
    f.args.contents.set('VENDOR.json', f.args.baselineBytes);
    f.args.inventory.set('VENDOR.json', { path: 'VENDOR.json', ...info(f.args.baselineBytes) });
    const delta = exportDelta({ ...f.args, who: 'Engineer', paths: [path],
      dependencyPaths: [`${root}/${support}`] });
    assert.deepEqual(delta.files.map(file => [file.path, file.status]), [
      [path, 'changed'], [`${root}/${support}`, 'dependency'],
    ]);
    f.args.inventory.get('tokens/generated/.generated').sha256 = digest('tampered');
    assert.throws(() => exportDelta({ ...f.args, who: 'Engineer', paths: [path] }), /Generated token/);
  } finally { f.dispose(); }
});

test('export reports files whose workspace candidate also differs from the baseline as conflicts', () => {
  for (const [workspace, conflict] of [['other', true], [null, true], ['base', false]]) {
    const f = fixture({ make: 'changed', workspace });
    try {
      const delta = exportDelta({ ...f.args, who: 'Engineer' });
      assert.equal(delta.files[0].conflict, conflict);
      assert.deepEqual(delta.files[0].workspace?.sha256 ?? null, workspace == null ? null : digest(workspace));
      assert.deepEqual(delta.conflicts, conflict ? [path] : []);
    } finally { f.dispose(); }
  }
});

test('snapshot mode and pending edits refuse planning', () => {
  const f = fixture();
  try {
    assert.throws(() => planSync({ ...f.args, state: { ...state, mode: 'snapshot' } }), /Snapshot-mode/);
    assert.throws(() => planSync({ ...f.args, state: { ...state, pendingCount: 1, pendingPaths: [path] } }), /Unsaved/);
  } finally { f.dispose(); }
});

const listedPath = 'src/App.tsx';
const listed = { ...state, pendingCount: 1, pendingPaths: [listedPath] };
const savedBlob = gitBlobSha(text('export default 1;\n'));
const editedBlob = gitBlobSha(text('export default 2;\n'));
const reader = ({ working = savedBlob, vfs = savedBlob } = {}) => ({
  projectStatus: async options => {
    assert.deepEqual(options, { pendingContent: true });
    return { persistence: listed, treeSource: 'saved-version', savedMissing: false,
      makeFlat: new Map([[listedPath, { blob: savedBlob, mode: '100644' }]]),
      workingFlat: new Map([[listedPath, { blob: working, mode: '100644' }]]),
      pendingVfsBlobs: new Map([[listedPath, vfs]]) };
  },
});

test('sync and export accept a listed path whose saved, working and client VFS content match', async () => {
  const { pendingPaths, stalePaths } = await contentPending(reader(), listed);
  assert.deepEqual({ pendingPaths, stalePaths }, { pendingPaths: [], stalePaths: [listedPath] });
  const f = fixture();
  const g = fixture({ make: 'changed', workspace: 'base' });
  try {
    const { plan } = planSync({ ...f.args, state: listed, pendingPaths });
    assert.equal(plan.actions[0].after.sha256, digest('next'));
    const delta = exportDelta({ ...g.args, state: listed, pendingPaths, who: 'Engineer' });
    assert.deepEqual(delta.files.map(file => [file.path, file.status]), [[path, 'changed']]);
  } finally { f.dispose(); g.dispose(); }
});

test('sync and export still refuse an edited listed path or the raw tracker alone', async () => {
  const f = fixture();
  const g = fixture({ make: 'changed', workspace: 'base' });
  try {
    for (const make of [reader({ working: editedBlob }), reader({ vfs: editedBlob })]) {
      const { pendingPaths } = await contentPending(make, listed);
      assert.deepEqual(pendingPaths, [listedPath]);
      assert.throws(() => planSync({ ...f.args, state: listed, pendingPaths }), /Unsaved Make changes refuse sync/);
      assert.throws(() => exportDelta({ ...g.args, state: listed, pendingPaths, who: 'Engineer' }), /Unsaved Make changes refuse export/);
    }
    assert.throws(() => planSync({ ...f.args, state: listed }), /Unsaved/);
    assert.throws(() => exportDelta({ ...g.args, state: listed, who: 'Engineer' }), /Unsaved/);
    assert.throws(() => planSync({ ...f.args, state: { ...listed, pendingCount: 2 }, pendingPaths: [] }), /Unsaved/);
  } finally { f.dispose(); g.dispose(); }
});

test('VENDOR metadata survives scoped updates and identical plans preserve baseline bytes', () => {
  const f = fixture();
  try {
    const original = JSON.parse(f.args.baselineBytes.toString());
    original.schema = 'existing-vendor-schema';
    original.source = { commit: 'historical-source', commitDate: 'historical-date' };
    f.args.baselineBytes = text(`${JSON.stringify(original)}\n`);
    f.args.contents.set('VENDOR.json', f.args.baselineBytes);
    f.args.inventory.set('VENDOR.json', { path: 'VENDOR.json', ...info(f.args.baselineBytes) });
    const updated = planSync(f.args).vendorBytes;
    assert.deepEqual(JSON.parse(updated).source, original.source);
    assert.equal(JSON.parse(updated).schema, original.schema);
    const source = text('base');
    writeFileSync(join(f.directory, path), source);
    f.args.request.files[0].workspaceSha256 = digest(source);
    assert.deepEqual(planSync(f.args).vendorBytes, f.args.baselineBytes);
  } finally { f.dispose(); }
});

test('generated manifest checks hidden file, splash and exact path set', () => {
  const files = new Map([['.generated', text('x')], ['splash-bootstrap.js', text('y')]]);
  const manifest = generation(files);
  const inventory = new Map([...files].map(([name, bytes]) => [`tokens/generated/${name}`, info(bytes)]));
  assert.equal(verifyGeneratedManifest(manifest, inventory).fileCount, 2);
  inventory.delete('tokens/generated/.generated');
  assert.throws(() => verifyGeneratedManifest(manifest, inventory), /missing or extra/);
});

test('apply uses durable paths, saves exact set and checks drift; unresolved refuses before writes', async () => {
  const f = fixture();
  try {
    const { plan, vendorBytes } = planSync(f.args);
    const calls = [];
    const written = new Map();
    const client = { writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
      writeDurable: async (name, value, options) => {
      written.set(name, value);
      assert.equal(options.vendorTreeFallback, true);
      calls.push(['write', name, options.expectedSha256]);
      return { backupPath: '/private/backup' };
    }, deleteDurable: async () => { throw new Error('unexpected delete'); },
    saveVersion: async (_title, paths) => { calls.push(['save', paths]); return { versionNumber: 2, gitSha: 'e'.repeat(40) }; },
    drift: async bytes => { assert.deepEqual(bytes, vendorBytes); calls.push(['drift']); return { ok: true, counts: {} }; } };
    const result = await applySync(client, { plan, vendorBytes, packageData: f.args.packageData,
      candidateDir: f.directory, generationManifestBytes: null, title: 'Sync' });
    assert.equal(result.version.versionNumber, 2);
    assert.deepEqual(calls.map(call => call[0]), ['write', 'write', 'save', 'drift']);
    assert.deepEqual(calls[2][1], [path, `${root}/VENDOR.json`]);
    const receiptPath = join(f.directory, 'receipt.json');
    const manifestPath = writeApplyOutputs(receiptPath, { planDigest: plan.digest }, vendorBytes);
    assert.equal(manifestPath, join(f.directory, 'receipt.VENDOR.json'));
    assert.deepEqual(readFileSync(manifestPath), Buffer.from(written.get(`${root}/VENDOR.json`)));
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.afterManifestPath, manifestPath);
    assert.equal(receipt.afterManifestSha256, digest(readFileSync(manifestPath)));
    assert.equal(receipt.afterManifestSha256, plan.vendorAfter.sha256);
    plan.unresolved.push(path);
    await assert.rejects(applySync(client, { plan, vendorBytes }), /Unresolved/);
  } finally { f.dispose(); }
});

test('scoped plan keeps out-of-scope baseline and refuses to bless unrelated Make edits', async () => {
  const f = fixture();
  try {
    const extra = text('unreviewed');
    f.args.contents.set('lib/other.ts', extra);
    f.args.inventory.set('lib/other.ts', { path: 'lib/other.ts', ...info(extra) });
    const { plan, vendorBytes } = planSync(f.args);
    assert.deepEqual(plan.outOfScopeDrift, ['lib/other.ts']);
    assert.equal(JSON.parse(vendorBytes).files.some(file => file.path === 'lib/other.ts'), false);
    const client = { writeDurable: () => { throw new Error('must not write'); } };
    await assert.rejects(applySync(client, { plan, vendorBytes }), /Out-of-scope/);
  } finally { f.dispose(); }
});

test('override-workspace is recorded for review but cannot advance the Make baseline', async () => {
  const f = fixture({ make: 'local', workspace: 'remote', choice: { action: 'override-workspace' } });
  try {
    const { plan, vendorBytes } = planSync(f.args);
    assert.equal(plan.actions[0].after.sha256, digest('local'));
    const client = { writeDurable: () => { throw new Error('must not write'); } };
    await assert.rejects(applySync(client, { plan, vendorBytes }), /requires workspace review/);
  } finally { f.dispose(); }
});

test('conflict kinds distinguish destination-only, delete/edit and two-sided edits', () => {
  for (const [scenario, kind] of [
    [{ make: null, workspace: 'base' }, 'destination-only'],
    [{ make: 'changed', workspace: 'base' }, 'destination-only'],
    [{ make: null, workspace: 'other' }, 'delete-edit'],
    [{ make: 'changed', workspace: null }, 'edit-delete'],
    [{ make: 'changed', workspace: 'other' }, 'two-sided'],
    [{ base: null, make: 'make-added', workspace: 'workspace-added' }, 'same-path-addition'],
  ]) {
    const f = fixture(scenario);
    try { assert.equal(planSync(f.args).plan.actions[0].kind, kind); } finally { f.dispose(); }
  }
});

test('token update deletes in-scope generated files that Core removed and refuses out-of-scope extras', () => {
  const f = fixture();
  try {
    const stale = 'tokens/generated/theme-old.css';
    const bytes = text('old');
    const manifest = JSON.parse(f.args.baselineBytes.toString());
    manifest.files.push({ path: stale, ...info(bytes) });
    f.args.baselineBytes = text(JSON.stringify(manifest));
    f.args.contents.set(stale, bytes);
    f.args.inventory.set(stale, { path: stale, ...info(bytes) });
    f.args.contents.set('VENDOR.json', f.args.baselineBytes);
    f.args.inventory.set('VENDOR.json', { path: 'VENDOR.json', ...info(f.args.baselineBytes) });
    f.args.generationManifestBytes = f.args.contents.get('tokens/generated.manifest.json');
    const token = name => ({ path: `${root}/${name}`, baselineSha256: f.args.inventory.get(name).sha256,
      workspaceSha256: f.args.inventory.get(name).sha256, dependencies: [] });
    f.args.request.files = [token('tokens/generated/.generated'), token('tokens/generated/splash-bootstrap.js'),
      token('tokens/generated.manifest.json')];
    assert.throws(() => planSync(f.args), /extra path outside sync scope/);
    f.args.request.files.push({ path: `${root}/${stale}`, baselineSha256: digest(bytes), workspaceSha256: null, dependencies: [] });
    const { plan, vendorBytes } = planSync(f.args);
    const action = plan.actions.find(entry => entry.path === `${root}/${stale}`);
    assert.equal(action.operation, 'delete');
    assert.equal(action.kind, 'source-only');
    assert.equal(JSON.parse(vendorBytes).files.some(file => file.path === stale), false);
  } finally { f.dispose(); }
});

test('apply writes BOM-prefixed candidate bytes exactly', async () => {
  const f = fixture();
  try {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), text('next')]);
    writeFileSync(join(f.directory, path), bom);
    f.args.request.files[0].workspaceSha256 = digest(bom);
    const { plan, vendorBytes } = planSync(f.args);
    const written = new Map();
    const client = { writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
      writeDurable: async (name, value) => { written.set(name, value); return {}; },
      saveVersion: async () => ({ versionNumber: 2 }), drift: async () => ({ ok: true }) };
    await applySync(client, { plan, vendorBytes, packageData: f.args.packageData, candidateDir: f.directory, title: 'Sync' });
    assert.deepEqual(Buffer.from(written.get(path)), bom);
  } finally { f.dispose(); }
});

test('export refuses a missing candidate directory', () => {
  const f = fixture({ make: 'changed' });
  try {
    assert.throws(() => exportDelta({ ...f.args, candidateDir: join(f.directory, 'missing'), who: 'Engineer' }),
      /candidate-dir must be an existing directory/);
  } finally { f.dispose(); }
});

test('uncertain receipt without a completed VENDOR.json write records no after-manifest', () => {
  const directory = mkdtempSync(join(tmpdir(), 'make-receipt-'));
  try {
    const receiptPath = join(directory, 'receipt.json');
    assert.equal(writeApplyOutputs(receiptPath, { outcome: 'uncertain' }, null), null);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.afterManifestPath, undefined);
    assert.throws(() => readFileSync(join(directory, 'receipt.VENDOR.json')), /ENOENT/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('apply verifies every planned byte before the first Make write', async () => {
  const f = fixture();
  try {
    const second = `${root}/lib/Card.tsx`;
    writeFileSync(join(f.directory, second), 'card');
    f.args.request.files.push({ path: second, baselineSha256: null, workspaceSha256: digest('card'), dependencies: [] });
    const { plan, vendorBytes } = planSync(f.args);
    const client = { writeDurable: async () => { throw new Error('must not write'); } };
    const args = { plan, vendorBytes, packageData: f.args.packageData, candidateDir: f.directory, title: 'Sync' };
    writeFileSync(join(f.directory, second), 'edited after review');
    await assert.rejects(applySync(client, args), /Planned bytes changed before write: .*Card/);
    const invalid = Buffer.from([0xff, 0xfe]);
    writeFileSync(join(f.directory, second), invalid);
    plan.actions.find(action => action.path === second).after = info(invalid);
    await assert.rejects(applySync(client, args), /not valid UTF-8/);
  } finally { f.dispose(); }
});

// A workspace that has never committed generated.manifest.json packages its
// generated tree with generationManifest: null.
function unbound(f) {
  f.args.packageData = { ...f.args.packageData, manifest: { ...f.args.packageData.manifest, generationManifest: null } };
  return f;
}
// The kit carries no generated.manifest.json either (the usual unbound case).
function withoutKitManifest(f) {
  f.args.contents.delete('tokens/generated.manifest.json');
  f.args.inventory.delete('tokens/generated.manifest.json');
  const baseline = JSON.parse(f.args.baselineBytes);
  baseline.files = baseline.files.filter(file => file.path !== 'tokens/generated.manifest.json');
  f.args.baselineBytes = text(JSON.stringify(baseline));
  f.args.contents.set('VENDOR.json', f.args.baselineBytes);
  f.args.inventory.set('VENDOR.json', { path: 'VENDOR.json', ...info(f.args.baselineBytes) });
  f.args.request.files[0].baselineSha256 = info(f.args.contents.get('lib/Button.tsx'))?.sha256 ?? null;
  return f;
}

function packageDir(reference) {
  const directory = mkdtempSync(join(tmpdir(), 'make-kit-package-'));
  const destination = `${root}/tokens/generated`;
  const tokens = new Map([['.generated', text('sentinel\n')], ['splash-bootstrap.js', text('splash\n')]]);
  for (const [name, bytes] of tokens) {
    mkdirSync(join(directory, destination), { recursive: true });
    writeFileSync(join(directory, destination, name), bytes);
  }
  const files = [...tokens].map(([name, bytes]) => ({ path: name, ...info(bytes) }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const manifest = { schema: 'atomic-cli/make-kit-package@1', destination: { root: destination },
    source: { root: 'modules/design/atomic-aui/src/tokens/generated', commit },
    files, tree: { fileCount: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0),
      digest: digest(files.map(f => `${f.path}\t${f.bytes}\t${f.sha256}\n`).join('')) } };
  if (reference !== undefined) manifest.generationManifest = reference;
  writeFileSync(join(directory, 'make-kit.manifest.json'), JSON.stringify(manifest));
  return { directory, dispose: () => rmSync(directory, { recursive: true, force: true }) };
}

test('a package admits a bound generation manifest or an explicit null, nothing else', () => {
  const bound = { path: 'modules/design/atomic-aui/src/tokens/generated.manifest.json', sha256: 'f'.repeat(64) };
  for (const [reference, expected] of [[bound, true], [null, false]]) {
    const p = packageDir(reference);
    try { assert.equal(parsePackage(p.directory).bound, expected); } finally { p.dispose(); }
  }
  for (const reference of [undefined, {}, { ...bound, sha256: 'short' }, { ...bound, path: 'elsewhere.json' }, 'none']) {
    const p = packageDir(reference);
    try { assert.throws(() => parsePackage(p.directory), /lacks a bound committed generated tree/); } finally { p.dispose(); }
  }
});

test('an unbound package plans a component-only sync when the generated tree is byte-equal, recording a null manifest', () => {
  const f = withoutKitManifest(unbound(fixture()));
  try {
    const { plan } = planSync(f.args);
    assert.equal(plan.generationManifest, null);
    assert.ok(Object.hasOwn(plan, 'generationManifest'));
    assert.equal(plan.actions[0].operation, 'write');
    assert.deepEqual(plan.unresolved, []);
    assert.deepEqual(plan.outOfScopeDrift, []);
    validatePlanDigest(plan);
    assert.throws(() => validatePlanDigest({ ...plan, generationManifest: { sha256: 'f'.repeat(64) } }), /digest mismatch/);
    const receipt = syncReceipt({ request: f.args.request, plan, fileKey: 'Scratch', version: { versionNumber: 2 }, writes: [] });
    assert.ok(Object.hasOwn(receipt, 'generationManifest'));
    assert.equal(receipt.generationManifest, null);
    assert.equal(receipt.planDigest, plan.digest);
  } finally { f.dispose(); }
});

test('an unbound plan applies through the same writes, save and drift as a bound one', async () => {
  const f = withoutKitManifest(unbound(fixture()));
  try {
    const { plan, vendorBytes } = planSync(f.args);
    const calls = [];
    const client = {
      writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
      writeDurable: async (target, content, options) => { calls.push(['write', target, options.expectedSha256]); return { backupPath: '/private/b' }; },
      deleteDurable: async () => { throw new Error('no delete planned'); },
      saveVersion: async (_title, paths) => { calls.push(['save', paths]); return { versionNumber: 3, gitSha: saved }; },
      drift: async () => ({ ok: true, reasons: [] }),
    };
    const result = await applySync(client, { plan, vendorBytes, packageData: f.args.packageData, candidateDir: f.directory,
      generationManifestBytes: null, title: 'Sync' });
    assert.deepEqual(calls.map(call => call[0]), ['write', 'write', 'save']);
    assert.equal(calls[0][2], digest('base'));
    assert.deepEqual(calls[2][1], [path, `${root}/VENDOR.json`]);
    assert.equal(result.version.versionNumber, 3);
  } finally { f.dispose(); }
});

test('an unbound package refuses when the generated tree differs in content, length, path set or a hidden file', () => {
  const mutations = [
    f => f.args.packageData.files.set('splash-bootstrap.js', text('splash!\n')),
    f => f.args.packageData.files.set('.generated', text('Sentinel\n')),
    f => f.args.packageData.files.set('extra.js', text('extra\n')),
    f => f.args.packageData.files.delete('splash-bootstrap.js'),
    f => {
      const bytes = text('other\n');
      f.args.contents.set('tokens/generated/.generated', bytes);
      f.args.inventory.set('tokens/generated/.generated', { path: 'tokens/generated/.generated', ...info(bytes) });
    },
  ];
  for (const mutate of mutations) {
    const f = withoutKitManifest(unbound(fixture()));
    try {
      f.args.packageData.files = new Map(f.args.packageData.files);
      mutate(f);
      assert.throws(() => planSync(f.args), /Generated token path set differs|Generated tokens differ from Core package/);
    } finally { f.dispose(); }
  }
});

test('an unbound package refuses token scope and a supplied generation manifest', () => {
  const tokens = withoutKitManifest(unbound(fixture()));
  try {
    const target = `${root}/tokens/generated/.generated`;
    tokens.args.request.files.push({ path: target, baselineSha256: digest('sentinel\n'), workspaceSha256: digest('sentinel\n'), dependencies: [] });
    assert.throws(() => planSync(tokens.args), /Token sync requires a package bound/);
  } finally { tokens.dispose(); }
  const supplied = withoutKitManifest(unbound(fixture()));
  try {
    supplied.args.generationManifestBytes = generation(new Map([['.generated', text('sentinel\n')], ['splash-bootstrap.js', text('splash\n')]]));
    assert.throws(() => planSync(supplied.args), /package records none to bind it to/);
  } finally { supplied.dispose(); }
});

test('an unbound package still checks a generated manifest the kit carries against the tree', () => {
  const ok = unbound(fixture());
  try { assert.equal(planSync(ok.args).plan.generationManifest, null); } finally { ok.dispose(); }
  const stale = unbound(fixture());
  try {
    const wrong = generation(new Map([['.generated', text('old\n')], ['splash-bootstrap.js', text('splash\n')]]));
    stale.args.contents.set('tokens/generated.manifest.json', wrong);
    assert.throws(() => planSync(stale.args), /Generated tree differs from manifest/);
  } finally { stale.dispose(); }
});

test('a bound package records its generation manifest binding in the plan and receipt', () => {
  const f = fixture();
  try {
    const { plan } = planSync(f.args);
    assert.deepEqual(plan.generationManifest, { path: undefined, sha256: f.args.packageData.manifest.generationManifest.sha256 });
    const receipt = syncReceipt({ request: f.args.request, plan, fileKey: 'Scratch', version: {}, writes: [] });
    assert.deepEqual(receipt.generationManifest, plan.generationManifest);
  } finally { f.dispose(); }
});

test('apply writes the planned files in batches of at most 25 in plan order, deletes among them, and VENDOR.json alone and last', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'make-sync-batch-'));
  try {
    const actions = [];
    for (let i = 0; i < 40; i++) {
      const file = `${root}/lib/f${String(i).padStart(2, '0')}.ts`;
      const remove = i % 10 === 9;
      const before = i % 4 === 0 ? null : text(`old ${i}`);
      const after = remove ? null : text(`new ${i}`);
      if (after) { mkdirSync(join(directory, dirname(file)), { recursive: true }); writeFileSync(join(directory, file), after); }
      actions.push({ path: file, operation: remove ? 'delete' : 'write', before: remove ? info(text(`old ${i}`)) : info(before), after: info(after) });
    }
    const vendorBytes = text('{"vendor":"after"}\n');
    const plan = { unresolved: [], outOfScopeDrift: [], actions, vendorBefore: info(text('{"vendor":"before"}\n')), vendorAfter: info(vendorBytes) };
    const calls = [];
    const client = {
      writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
      writeDurable: async (name, value, options) => { calls.push(['write', name, options.expectedSha256]); return { backupPath: `/private/backup/${name}` }; },
      deleteDurable: async (name, options) => { calls.push(['delete', name, options.expectedSha256]); return { backupPath: `/private/backup/${name}` }; },
      saveVersion: async (_title, paths) => { calls.push(['save', paths]); return { versionNumber: 2, gitSha: 'e'.repeat(40) }; },
      drift: async () => ({ ok: true, counts: {} }),
    };
    const result = await applySync(client, { plan, vendorBytes, packageData: { files: new Map() }, candidateDir: directory, generationManifestBytes: null, title: 'Sync' });
    assert.deepEqual(client.batchLog.map(paths => paths.length), [25, 15]);
    assert.deepEqual(client.batchLog.flat(), actions.map(action => action.path));
    // One file at a time through the client, in plan order, each with its own sha256 precondition; VENDOR.json last.
    assert.deepEqual(calls.slice(0, 40).map(call => [call[0], call[1], call[2]]), actions.map(action => [action.operation === 'delete' ? 'delete' : 'write', action.path, action.before?.sha256]));
    assert.deepEqual(calls.slice(40).map(call => call[0]), ['write', 'save']);
    assert.equal(calls[40][1], `${root}/VENDOR.json`);
    assert.equal(client.batchLog.flat().includes(`${root}/VENDOR.json`), false);
    assert.deepEqual(result.writes.map(write => write.path), [...actions.map(action => action.path), `${root}/VENDOR.json`]);
    assert.equal(result.writes[0].backupPath, `/private/backup/${actions[0].path}`);
    assert.deepEqual(calls[41][1], [...actions.map(action => action.path), `${root}/VENDOR.json`]);

    // A failure in the second batch reports the first batch and the confirmed part of the second, and never writes VENDOR.json.
    const failing = { ...client, batchLog: undefined, writeDurable: async (name, ...rest) => {
      if (name === actions[30].path) throw new Error('Make operation timed out.');
      return client.writeDurable(name, ...rest);
    } };
    calls.length = 0;
    const error = await applySync(failing, { plan, vendorBytes, packageData: { files: new Map() }, candidateDir: directory, generationManifestBytes: null, title: 'Sync' }).catch(cause => cause);
    assert.match(error.message, /timed out/);
    assert.deepEqual(error.completedWrites.map(write => write.path), actions.slice(0, 30).map(action => action.path));
    assert.equal(calls.some(call => call[1] === `${root}/VENDOR.json` || call[0] === 'save'), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
