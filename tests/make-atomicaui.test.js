import { batchThrough } from './make-batch-fake.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRelease, DEFAULT_PART_BASE64_BYTES, downloadRelease, getBytes, installRelease, installedStatus, nextPatch, vendorEdits,
  mergeDependencies, planBreakingFixes, releaseCompat, releaseDependencies } from '../src/make-atomicaui.js';
import { findProvider, installSoloRelease, installTeamRelease, providerCandidates, prepareTeamBranch, releaseAtomicaui, requireClean, teamChangeReport,
  verifyAtomicauiRelease } from '../src/commands/make-atomicaui.js';
import { gitBlobSha } from '../src/git-tree.js';
import { defaultRun, teamContext } from '../src/make-team.js';
import { MakeClient } from '../src/make-client.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Make saved this new file in the 7.1.1 release and kept listing it as pending.
const STALE = 'guidelines/components/contained-image.md';
const blobOf = bytes => gitBlobSha(Buffer.from(bytes));
// What projectStatus({ pendingContent: true }) reports: the saved and working
// trees, and the client VFS blob of each listed path.
function contentStatus(state, saved, working, vfs = working) {
  const flat = files => new Map([...files].map(([path, bytes]) => [path, { blob: blobOf(bytes), mode: '100644' }]));
  return { persistence: structuredClone(state), treeSource: 'saved-version', savedMissing: false,
    makeFlat: flat(saved), workingFlat: flat(working),
    pendingVfsBlobs: new Map(state.pendingPaths.filter(path => vfs.has(path)).map(path => [path, blobOf(vfs.get(path))])) };
}

test('AtomicAUI clean gate accepts a listed path only when its saved, working and client VFS content match', async () => {
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40),
    pendingPaths: [STALE], pendingCount: 1, isLoading: false, error: false };
  const saved = new Map([[STALE, 'saved guide']]);
  const edit = new Map([[STALE, 'designer edit']]);
  const reads = [];
  const client = { projectStatus: async options => { reads.push(options); return contentStatus(state, saved, saved); } };
  assert.deepEqual(await requireClean(client, state), [STALE]);
  assert.deepEqual(reads, [{ pendingContent: true }]);
  for (const [working, vfs] of [[edit, edit], [saved, edit]]) {
    client.projectStatus = async () => contentStatus(state, saved, working, vfs);
    await assert.rejects(requireClean(client, state), /clean saved git-mode/);
  }
  client.projectStatus = async () => contentStatus({ ...state, savedVersion: 'd'.repeat(40) }, saved, saved);
  await assert.rejects(requireClean(client, state), /clean saved git-mode/);
  client.projectStatus = async () => { throw new Error('Make state changed during inventory.'); };
  await assert.rejects(requireClean(client, state), /state changed during inventory/);
  const release = 'public/atomicaui/7.1.1/manifest.json';
  const resumed = { ...state, pendingPaths: [release, STALE], pendingCount: 2 };
  client.projectStatus = async () => contentStatus(resumed, saved, new Map([...saved, [release, 'manifest']]));
  assert.deepEqual(await requireClean(client, resumed, new Set([release])), [STALE]);
  assert.deepEqual(await requireClean(client, resumed, new Set([release, STALE])), [STALE],
    'a resume that could own the path still learns it is saved content');
  await assert.rejects(requireClean(client, resumed), /clean saved git-mode/, 'unallowed release files are unsaved work');
  const reinstalled = new Map([...saved, [release, 'manifest'], ['pnpm-lock.yaml', 'reinstalled']]);
  client.projectStatus = async () => contentStatus(resumed, saved, reinstalled);
  assert.deepEqual(await requireClean(client, resumed, new Set([release])), [STALE],
    'an unlisted lockfile Make reinstalled neither proves nor blocks the listed path');
  client.projectStatus = async () => contentStatus(resumed, saved, reinstalled, new Map([...reinstalled, [STALE, 'designer edit']]));
  await assert.rejects(requireClean(client, resumed, new Set([release])), /clean saved git-mode/);
});

// A kit whose saved version holds STALE while Make lists it. Writes are listed
// as pending; a save keeps STALE listed, as Make did after 7.1.1.
function staleKit(extra = new Map(), pendingPaths = []) {
  const files = new Map([['package.json', KIT_PACKAGE], [STALE, Buffer.from('saved guide')]]);
  const saved = new Map(files);
  for (const [path, bytes] of extra) files.set(path, bytes);
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingPaths: [...pendingPaths, STALE].sort(),
    isLoading: false, error: false, pendingCount: pendingPaths.length + 1 };
  const kit = { files, saved, state, vfs: files, writes: [], saves: [] };
  kit.client = {
    fileKey: 'atomicaui-stale-fixture', projectMarker: async () => null,
    _driftState: async () => ({ state }),
    projectStatus: async () => contentStatus(state, saved, files, kit.vfs),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    ...remoteReader(files, []),
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content) => {
      kit.writes.push(path); files.set(path, Buffer.from(content));
      state.pendingPaths = [...new Set([...state.pendingPaths, path])].sort(); state.pendingCount = state.pendingPaths.length;
      return { changed: true };
    },
    saveVersion: async (_title, paths) => {
      kit.saves.push(paths);
      for (const [path, bytes] of files) saved.set(path, bytes);
      state.savedVersion = 'b'.repeat(40); state.pendingPaths = [STALE]; state.pendingCount = 1;
      return { versionNumber: 19, gitSha: 'b'.repeat(40) };
    },
    verifyFiles: async entries => ({ verification: 'remote-content-matched', files: entries }),
  };
  return kit;
}

test('a release passes a listed path proven saved, and an editor change to it refuses before any write', async () => {
  const { inventory, contents } = fixture('7.1.1');
  const kit = staleKit();
  kit.client.inventoryVendor = async () => ({ inventory, contents, state: kit.state });
  kit.vfs = new Map([...kit.files, [STALE, Buffer.from('designer edit')]]);
  await assert.rejects(releaseAtomicaui(kit.client, { requestedVersion: '7.1.1' }), /clean saved git-mode/);
  assert.deepEqual(kit.writes, []);
  kit.vfs = kit.files;
  const result = await releaseAtomicaui(kit.client, { requestedVersion: '7.1.1' });
  assert.equal(result.savedVersion, 19);
  assert.deepEqual(kit.saves, [[...kit.writes].sort()], 'the release saves its own files; saveVersion re-proves the listed path');
});

test('an interrupted release resumes while Make lists a path proven saved', async () => {
  const { inventory, contents, release } = fixture('7.0.0');
  const firstPath = [...release.output.keys()][0];
  const kit = staleKit(new Map([[firstPath, release.output.get(firstPath)]]), [firstPath]);
  kit.client.inventoryVendor = async () => ({ inventory, contents, state: kit.state });
  const result = await releaseAtomicaui(kit.client, { requestedVersion: '7.0.0', resume: true });
  assert.equal(result.releasePaths, release.output.size);
  assert.ok(!kit.writes.includes(firstPath));
  assert.deepEqual(kit.saves, [[...release.output.keys()].sort()]);
});

test('a resume refuses a release folder that is saved although Make still lists it', async () => {
  const { inventory, contents, release } = fixture('7.0.0');
  const kit = staleKit(release.output, [...release.output.keys()]);
  for (const [path, bytes] of release.output) kit.saved.set(path, bytes);
  kit.client.inventoryVendor = async () => ({ inventory, contents, state: kit.state });
  await assert.rejects(releaseAtomicaui(kit.client, { requestedVersion: '7.0.0', resume: true }), /not an entirely unsaved release folder/);
  assert.deepEqual([kit.writes, kit.saves], [[], []]);
});

// Make's page behind the real MakeClient save path: its pending tracker, the
// working files, the client VFS and createVersion. Make keeps listing STALE
// after every save, as it did after AtomicAUI 7.1.1. Each save attempt first
// runs the next `onSaveAttempt` step.
function releasePage() {
  const files = new Map([['package.json', KIT_PACKAGE], [STALE, Buffer.from('saved guide')]]);
  const page = { files, saved: new Map(files), vfs: new Map(files), busy: false, created: [], onSaveAttempt: [],
    state: { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingPaths: [STALE], pendingCount: 1,
      isLoading: false, error: false } };
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 5000 });
  client.fileKey = 'atomicaui-release-page';
  let running = false;
  client._operation = async fn => {
    if (running) throw new Error('A Make operation is already running on this client.');
    running = true;
    try { return await fn(Date.now() + 5000); } finally { running = false; }
  };
  const { inventory, contents } = fixture('7.1.1');
  Object.assign(client, remoteReader(files, []), {
    projectMarker: async () => null,
    _driftState: async () => ({ state: structuredClone(page.state) }),
    _ensureCode: async () => { page.onSaveAttempt.shift()?.(); return { busy: page.busy, offline: false, readOnly: false }; },
    projectStatus: async () => contentStatus(page.state, page.saved, files, page.vfs),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    inventoryVendor: async () => ({ inventory, contents, state: structuredClone(page.state) }),
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content) => {
      files.set(path, Buffer.from(content));
      page.vfs.set(path, Buffer.from(content));
      page.state.pendingPaths = [...new Set([...page.state.pendingPaths, path])].sort();
      page.state.pendingCount = page.state.pendingPaths.length;
      return { changed: true };
    },
    verifyFiles: async entries => ({ verification: 'remote-content-matched', files: entries }),
    _durable: async action => {
      if (action.type === 'read') {
        const bytes = page.vfs.get(action.path);
        return { exists: !!bytes, content: bytes ? bytes.toString() : null };
      }
      assert.equal(action.type, 'save');
      if (action.expectedGitSha !== page.state.savedVersion ||
          JSON.stringify([...action.expectedPaths].sort()) !== JSON.stringify(page.state.pendingPaths)) {
        return { refused: 'Make version or pending file set changed before createVersion.' };
      }
      page.created.push([...action.expectedPaths]);
      for (const [path, bytes] of files) page.saved.set(path, bytes);
      Object.assign(page.state, { savedVersion: 'b'.repeat(40), pendingPaths: [STALE], pendingCount: 1 });
      return { id: 'version-20', versionNumber: 20, gitSha: 'b'.repeat(40) };
    },
  });
  return { page, client };
}
// The release writes its files, then the editor is busy when it saves.
async function interruptedRelease() {
  const { page, client } = releasePage();
  page.busy = true;
  await assert.rejects(releaseAtomicaui(client, { requestedVersion: '7.1.1' }), /busy, offline or read-only/);
  page.busy = false;
  return { page, client };
}

test('an interrupted 7.1.1 release resumes through the real save with the listed saved path and settles', async () => {
  const releasePaths = [...fixture('7.1.1').release.output.keys()].sort();
  const { page, client } = await interruptedRelease();
  assert.deepEqual([page.created, page.state.pendingPaths], [[], [...releasePaths, STALE].sort()]);
  const result = await releaseAtomicaui(client, { requestedVersion: '7.1.1', resume: true });
  assert.deepEqual(page.created, [[...releasePaths, STALE].sort()], 'one createVersion gets the release files and the listed saved path');
  assert.deepEqual([result.savedVersion, result.savedGitSha, result.releasePaths], [20, 'b'.repeat(40), releasePaths.length]);
  for (const path of releasePaths) assert.ok(page.saved.get(path).equals(page.files.get(path)), path);
  assert.deepEqual(page.state.pendingPaths, [STALE]);
});

test('an interrupted 7.1.1 release refuses before createVersion when the listed path is edited before the save', async () => {
  const edit = Buffer.from('designer edit');
  const editWorking = page => () => { page.files.set(STALE, edit); page.vfs.set(STALE, edit); };
  const editVfs = page => () => page.vfs.set(STALE, edit);
  for (const [steps, message] of [
    [page => [editWorking(page)], /unrelated or missing pending changes/],
    [page => [editVfs(page)], /unrelated or missing pending changes/],
    [page => [() => {}, editVfs(page)], /client VFS does not hold the saved content; version refused/],
  ]) {
    const { page, client } = await interruptedRelease();
    page.onSaveAttempt = steps(page);
    await assert.rejects(releaseAtomicaui(client, { requestedVersion: '7.1.1', resume: true }), message);
    assert.deepEqual([page.created, page.state.savedVersion], [[], 'a'.repeat(40)]);
    assert.equal(page.saved.has(`public/atomicaui/7.1.1/manifest.json`), false);
  }
});

// Release pre-write reads go through readRemoteFiles; read() would list the
// whole file tree again, so the fakes refuse it.
function remoteReader(files, batches) {
  return {
    read: async () => { throw new Error('release pre-write reads must not list the file tree again'); },
    readRemoteFiles: async paths => {
      batches.push(paths);
      return new Map(paths.map(path => [path, { content: files.get(path).toString(), sha256: hash(files.get(path)) }]));
    },
  };
}
// Routes a fake client's reads through a real MakeClient, which refuses a
// second operation while one is running; only its page transport and sandbox
// bridge are faked. Records single reads, batches, the writes made before each
// batch and how many sandbox reads were in flight together.
function guardReads(client, files, writes = []) {
  const make = new MakeClient({ transport: { close() {}, evaluate: async () => true, send: async () => ({}) }, timeoutMs: 5000 });
  make.fileKey = client.fileKey;
  const log = { singleReads: [], batches: [], writesBefore: [], peak: 0 };
  let active = 0;
  make._fileBridge = async () => ({ dispose: async () => {} });
  make._bridgeRead = async (_bridge, path) => {
    log.peak = Math.max(log.peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--; return { content: files.get(path).toString() };
  };
  const plainRead = client.read;
  client.read = path => { log.singleReads.push(path); return make._operation(() => plainRead(path)); };
  client.readRemoteFiles = paths => { log.batches.push(paths); log.writesBefore.push([...writes]); return make.readRemoteFiles(paths); };
  return log;
}
const KIT_PACKAGE = Buffer.from(JSON.stringify({ dependencies: { '@base-ui/react': '^1.2.0', react: '^19.1.0' } }));
function fixture(version = '7.0.0') {
  const source = new Map([
    ['src/index.ts', Buffer.from("import { Collapsible } from '@base-ui/react/collapsible'\nimport type { FC } from 'react'\nexport const Button = 1\n")],
    ['tokens/index.scss', Buffer.from(':root { --theme-surface: white; }\n')],
  ]);
  const vendor = Buffer.from(JSON.stringify({ schema: 1, name: 'atomic-aui', files: [...source].map(([path, bytes]) =>
    ({ path, bytes: bytes.length, sha256: hash(bytes) })) }));
  const contents = new Map([...source, ['VENDOR.json', vendor]]);
  const inventory = new Map([...contents].map(([path, bytes]) => [path, { path, bytes: bytes.length, sha256: hash(bytes) }]));
  const release = buildRelease({ contents, inventory, kitPackage: KIT_PACKAGE, version });
  const payload = { manifest: release.manifest, manifestSha256: hash(release.output.get(`public/atomicaui/${version}/manifest.json`)),
    files: contents, site: 'https://example.test' };
  return { source, contents, inventory, release, payload };
}
function legacyOutput(contents, version) {
  const { output, manifest } = buildRelease({ contents, inventory: new Map([...contents].map(([path, bytes]) =>
    [path, { path, bytes: bytes.length, sha256: hash(bytes) }])), kitPackage: KIT_PACKAGE, version });
  const legacy = { ...manifest };
  delete legacy.layout; delete legacy.dependencies;
  const base = `public/atomicaui/${version}`;
  const files = new Map([...output].filter(([path]) => path.includes('.tar.gz.b64.')));
  for (const [path, bytes] of contents) files.set(`${base}/files/${path}`, bytes);
  const manifestBytes = Buffer.from(`${JSON.stringify(legacy, null, 2)}\n`);
  files.set(`${base}/manifest.json`, manifestBytes);
  files.set(`${base}/manifest.sha256`, Buffer.from(`${hash(manifestBytes)}\n`));
  files.set('public/atomicaui/latest.json', Buffer.from(JSON.stringify({ schema: 'figma-cli/atomicaui-latest@1', version,
    manifest: `${version}/manifest.json`, manifestSha256: hash(manifestBytes) })));
  return files;
}
async function served(files, fn) {
  const server = createServer((request, response) => {
    const key = `public${decodeURI(request.url)}`;
    const item = files.get(key);
    if (!item) { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<html>Figma app fallback</html>'); return; }
    response.writeHead(200, { 'content-type': key.endsWith('.json') ? 'application/json' : 'application/octet-stream' });
    response.end(item);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { return await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('release archive and HTTPS client verify the complete chain through a local HTTP fixture', async () => {
  const { release, contents } = fixture();
  assert.equal(release.manifest.files.length, 3);
  assert.equal(release.manifest.archive.parts.length, 1);
  assert.equal(nextPatch('7.0.0'), '7.0.1');
  await served(release.output, async site => {
    const fetched = await downloadRelease({ site, allowHttp: true });
    assert.equal(fetched.manifest.version, '7.0.0');
    assert.deepEqual([...fetched.files], [...new Map([...fetched.files].sort(([a], [b]) => a.localeCompare(b)))]);
    for (const [path, bytes] of fetched.files) assert.ok(bytes.equals(contents.get(path)));
  });
});

test('client installs a release published in the 7.0.0 direct-source layout, and only in that exact shape', async () => {
  const { contents } = fixture();
  const files = legacyOutput(contents, '7.0.0');
  await served(files, async site => {
    const fetched = await downloadRelease({ site, allowHttp: true });
    assert.equal(fetched.manifest.layout, undefined);
    for (const [path, bytes] of fetched.files) assert.ok(bytes.equals(contents.get(path)));
    const root = mkdtempSync(join(tmpdir(), 'figma-atomicaui-legacy-'));
    try {
      assert.deepEqual(installRelease(root, fetched).added, ['src/index.ts', 'tokens/index.scss']);
      assert.equal(installedStatus(join(root, 'src/vendor/atomic-aui')).version, '7.0.0');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const tampered = new Map(files);
  tampered.set('public/atomicaui/7.0.0/files/src/index.ts', Buffer.from('export const Button = 2\n'));
  await served(tampered, site => assert.rejects(downloadRelease({ site, allowHttp: true }), /source file differs/));
  const mixed = new Map(files);
  const manifest = JSON.parse(files.get('public/atomicaui/7.0.0/manifest.json'));
  const manifestBytes = Buffer.from(JSON.stringify({ ...manifest, dependencies: {} }));
  mixed.set('public/atomicaui/7.0.0/manifest.json', manifestBytes);
  mixed.set('public/atomicaui/latest.json', Buffer.from(JSON.stringify({ schema: 'figma-cli/atomicaui-latest@1', version: '7.0.0',
    manifest: '7.0.0/manifest.json', manifestSha256: hash(manifestBytes) })));
  await served(mixed, site => assert.rejects(downloadRelease({ site, allowHttp: true }), /Invalid AtomicAUI release manifest/));
});

test('release dependencies come from the kit package.json entries the library imports at runtime', () => {
  const { release } = fixture();
  assert.deepEqual(release.manifest.dependencies, { '@base-ui/react': '^1.2.0' });
  const files = [['lib/a.tsx', Buffer.from("import x from 'clsx'\nimport('motion/react')\nimport fs from 'node:fs'\nimport './local'\n")]];
  assert.deepEqual(releaseDependencies(Buffer.from(JSON.stringify({ dependencies: { clsx: '2.1.1' }, devDependencies: { motion: '~12.4.0' } })), files),
    { clsx: '2.1.1', motion: '~12.4.0' });
  assert.throws(() => releaseDependencies(Buffer.from(JSON.stringify({ dependencies: { clsx: '2.1.1' } })), files), /version for motion/);
  assert.throws(() => releaseDependencies(Buffer.from(JSON.stringify({ dependencies: { clsx: 'latest', motion: '^12.0.0' } })), files), /version for clsx/);
  assert.throws(() => releaseDependencies(null, files), /Kit package.json is missing/);
});

test('dependency discovery ignores documentation and type-only imports while following executable module imports', () => {
  const source = `
    /** Example: import { Button } from '@example/documentation'; */
    // export * from '@example/comment';
    const example = "import x from '@example/string'";
    const template = \`import x from '@example/template'\`;
    import type { Shape } from '@example/types';
    import { type Other } from '@example/inline-types';
    export type { Shape } from '@example/export-types';
    export { type Other } from '@example/inline-export-types';
    import { type Options, Button } from '@base-ui/react/button';
    export * from 'motion/react';
    const clsx = require('clsx');
    import equal = require('equal');
    const lazy = () => import('lazy/subpath');
    const element = <Button>import from documentation</Button>;
  `;
  const dependencies = { '@base-ui/react': '1.6.0', motion: '^12.0.0', clsx: '2.1.1', equal: '~1.0.0', lazy: '^2.0.0' };
  assert.deepEqual(releaseDependencies(Buffer.from(JSON.stringify({ dependencies })), [['lib/example.tsx', Buffer.from(source)]]), dependencies);
  assert.throws(() => releaseDependencies(Buffer.from('{}'), [['lib/broken.ts', Buffer.from('import {')]]), /Cannot inspect AtomicAUI imports in lib\/broken.ts/);
});

test('a release that also runs on React 18.3 keeps an 18.3 app pin and refuses anything lower', () => {
  const merge = (pkg, compat = { react: '18.3.0' }) => ({ changes: mergeDependencies(pkg, { react: '^19.0.0' }, compat), pkg });
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) for (const pin of ['18.3.0', '18.3.1', '^18.3.0', '~18.3.1']) {
    assert.deepEqual(merge({ [field]: { react: pin } }), { changes: [], pkg: { [field]: { react: pin } } }, `${field} ${pin}`);
  }
  assert.deepEqual(merge({ peerDependencies: { react: '18.3.1' } }), { changes: [{ name: 'react', from: null, to: '18.3.1' }],
    pkg: { peerDependencies: { react: '18.3.1' }, dependencies: { react: '18.3.1' } } });
  for (const pin of ['18.2.0', '^18.2.0', '~18.2.0', '^18', '18.x', '18.3.0-rc.0']) for (const field of
    ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const pkg = { [field]: { react: pin } };
    assert.throws(() => merge(pkg), error => error.message.includes(`${field} pins ${pin}`) && /Pin react \^18\.3\.0 there/.test(error.message) &&
      /Nothing was changed/.test(error.message));
    assert.deepEqual(pkg, { [field]: { react: pin } });
  }
  for (const pin of ['17.0.2', '^16.14.0', '^20.0.0', 'latest', '^18.3.0 || ^19.0.0']) {
    assert.throws(() => merge({ dependencies: { react: pin } }), /needs react \^19\.0\.0.*different major version/, pin);
  }
  assert.throws(() => merge({ dependencies: { react: '18.3.1' }, peerDependencies: { react: '17.0.2' } }), /peerDependencies pins 17\.0\.2/);
});

test('without compat React 18.3 is refused, and compat changes nothing for React 19 or an app without React', () => {
  for (const pin of ['18.3.1', '^18.3.0']) for (const field of ['dependencies', 'peerDependencies']) {
    assert.throws(() => mergeDependencies({ [field]: { react: pin } }, { react: '^19.0.0' }), /different major version/);
  }
  for (const [input, expected, changes] of [
    [{ dependencies: { react: '^19.0.0' } }, { dependencies: { react: '^19.0.0' } }, []],
    [{ dependencies: { react: '19.2.0' } }, { dependencies: { react: '19.2.0' } }, []],
    [{ peerDependencies: { react: '^19.1.0' } }, { peerDependencies: { react: '^19.1.0' }, dependencies: { react: '^19.1.0' } },
      [{ name: 'react', from: null, to: '^19.1.0' }]],
    [{ peerDependencies: { react: '^19.0.0' } }, { peerDependencies: { react: '^19.0.0' }, dependencies: { react: '^19.0.0' } },
      [{ name: 'react', from: null, to: '^19.0.0' }]],
    [{ dependencies: { react: '^19' } }, { dependencies: { react: '^19' } }, []],
    [{}, { dependencies: { react: '^19.0.0' } }, [{ name: 'react', from: null, to: '^19.0.0' }]],
  ]) for (const compat of [{ react: '18.3.0' }, {}]) {
    const pkg = structuredClone(input);
    assert.deepEqual(mergeDependencies(pkg, { react: '^19.0.0' }, compat), changes);
    assert.deepEqual(pkg, expected);
  }
  assert.throws(() => mergeDependencies({ dependencies: { motion: '11.0.0' } }, { motion: '^12.0.0' }, { motion: '11.0.0' }),
    /different major version/);
});

test('compat is read from VENDOR.json, checked, and never becomes a manifest key', () => {
  const vendor = value => Buffer.from(JSON.stringify(value));
  assert.deepEqual(releaseCompat(vendor({ files: [] })), {});
  assert.deepEqual(releaseCompat(vendor({ compat: { react: '18.3.0' } })), { react: '18.3.0' });
  for (const compat of [null, [], 'react', { react: '^18.3.0' }, { react: '18.3' }, { react: 18 },
    { '../react': '18.3.0' }, { motion: '11.0.0' }, { react: '18.3.0', motion: '11.0.0' }]) {
    assert.throws(() => releaseCompat(vendor({ compat })), /Invalid AtomicAUI release compat/);
  }
  const { contents } = fixture();
  const build = compat => {
    const next = new Map(contents);
    next.set('VENDOR.json', vendor({ ...JSON.parse(contents.get('VENDOR.json')), compat }));
    const inventory = new Map([...next].map(([path, bytes]) => [path, { path, bytes: bytes.length, sha256: hash(bytes) }]));
    return buildRelease({ contents: next, inventory, kitPackage: KIT_PACKAGE, version: '7.0.0' });
  };
  assert.deepEqual(Object.keys(build({ react: '18.3.0' }).manifest).sort(),
    ['archive', 'breakingChanges', 'dependencies', 'files', 'layout', 'partBase64Bytes', 'schema', 'vendorSha256', 'version']);
  assert.throws(() => build({ react: '>=18.3.0' }), /Invalid AtomicAUI release compat/);
});

test('7.1.5 and later releases require a React floor and a ^19 release range', () => {
  const source = Buffer.from("import type { FC } from 'react'\nexport const Button = 1\n");
  const build = (version, compat, reactRange = '^19.1.0') => {
    const vendor = { schema: 1, name: 'atomic-aui', files: [{ path: 'src/index.ts', bytes: source.length, sha256: hash(source) }] };
    if (compat !== undefined) vendor.compat = compat;
    const contents = new Map([['src/index.ts', source], ['VENDOR.json', Buffer.from(JSON.stringify(vendor))]]);
    const inventory = new Map([...contents].map(([path, bytes]) => [path, { path, bytes: bytes.length, sha256: hash(bytes) }]));
    return buildRelease({ contents, inventory, kitPackage: Buffer.from(JSON.stringify({ dependencies: { react: reactRange } })), version });
  };
  assert.equal(build('7.1.4').manifest.dependencies.react, undefined);
  assert.throws(() => build('7.1.5'), /VENDOR\.json compat\.react/);
  for (const lowest of ['18.2.0', '18.3.0']) {
    assert.equal(build('7.1.5', { react: lowest }).manifest.dependencies.react, '^19.1.0');
  }
  for (const lowest of ['17.9.0', '18.3.1', '18.4.0', '19.0.0']) {
    assert.throws(() => build('7.1.5', { react: lowest }), /React 18 version no higher than 18\.3\.0/);
  }
  assert.throws(() => build('7.1.5', { react: '18.3.0' }, null), /\^19\.x\.y range/);
  assert.throws(() => build('7.1.5', { react: '18.3.0' }, '^18.3.0'), /react \^19\.x\.y range/);
  assert.throws(() => build('7.1.5', { react: '18.3.0' }, '~19.1.0'), /react \^19\.x\.y range/);
  assert.equal(build('8.0.0', { react: '18.3.0' }).manifest.dependencies.react, '^19.1.0');
});

// The fixture's release, as one whose library needs React ^19 and also runs on 18.3.
function react18Payload(compat = { react: '18.3.0' }) {
  const { payload } = fixture();
  const files = new Map(payload.files);
  files.set('VENDOR.json', Buffer.from(JSON.stringify({ ...JSON.parse(files.get('VENDOR.json')), ...(compat ? { compat } : {}) })));
  return { ...payload, files, manifest: { ...payload.manifest, dependencies: { ...payload.manifest.dependencies, react: '^19.0.0' } } };
}
const reactApp = pkg => new Map([
  ['src/main.tsx', Buffer.from("import App from './App'\n<App />\n")],
  ['package.json', Buffer.from(JSON.stringify(pkg))],
]);

test('solo add on React 18.3 keeps the pin, copies a peer-only pin, and refuses 18.2 or no compat before any write', async () => {
  const pinned = soloMake(reactApp({ dependencies: { react: '^18.3.1' } }));
  const result = await installSoloRelease(pinned.client, react18Payload(), { mode: 'add' });
  assert.equal(JSON.parse(pinned.files.get('package.json')).dependencies.react, '^18.3.1');
  assert.equal(result.report.dependencies.some(change => change.name === 'react'), false);
  assert.deepEqual(JSON.parse(pinned.files.get('src/vendor/atomic-aui/VENDOR.json')).compat, { react: '18.3.0' });

  const peer = soloMake(reactApp({ peerDependencies: { react: '18.3.1' } }));
  await installSoloRelease(peer.client, react18Payload(), { mode: 'add' });
  assert.equal(JSON.parse(peer.files.get('package.json')).dependencies.react, '18.3.1');

  for (const [field, pin, compat, message] of [
    ['dependencies', '^18.2.0', { react: '18.3.0' }, /Pin react \^18\.3\.0 there/],
    ['dependencies', '18.3.0-rc.0', { react: '18.3.0' }, /Pin react \^18\.3\.0 there/],
    ['peerDependencies', '18.3.0-rc.0', { react: '18.3.0' }, /Pin react \^18\.3\.0 there/],
    ['dependencies', '18.3.1', null, /different major version/],
  ]) {
    const app = reactApp({ [field]: { react: pin } });
    const before = new Map(app);
    const refused = soloMake(app);
    await assert.rejects(installSoloRelease(refused.client, react18Payload(compat), { mode: 'add' }), message);
    assert.deepEqual(refused.files, before);
  }
});

test('compact release serves only archive parts, manifest, sidecar and latest pointer', async () => {
  const { contents, release } = fixture('7.0.1');
  const paths = [...release.output.keys()].sort();
  assert.equal(release.manifest.layout, 'archive-only');
  assert.equal(paths.length, release.manifest.archive.parts.length + 3);
  assert.equal(paths.some(path => path.includes('/files/') || path.includes('/file-parts/')), false);
  await served(release.output, async site => {
    const fetched = await downloadRelease({ site, allowHttp: true });
    for (const [path, bytes] of fetched.files) assert.ok(bytes.equals(contents.get(path)));
    assert.equal(fetched.manifest.version, '7.0.1');
    assert.equal(fetched.files.size, release.manifest.files.length);
  });
});

test('large archive and source use configurable bounded base64 parts', async () => {
  const { source } = fixture();
  let seed = 0x7a00b00b;
  const random = Buffer.alloc(3000000);
  for (let index = 0; index < random.length; index++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    random[index] = 33 + (seed >>> 0) % 90;
  }
  const large = Buffer.from(`export default ${JSON.stringify(random.toString())}\n`);
  source.set('src/large.ts', large);
  const vendor = Buffer.from(JSON.stringify({ schema: 1, name: 'atomic-aui', files: [...source].map(([path, bytes]) =>
    ({ path, bytes: bytes.length, sha256: hash(bytes) })) }));
  const contents = new Map([...source, ['VENDOR.json', vendor]]);
  const inventory = new Map([...contents].map(([path, bytes]) => [path, { path, bytes: bytes.length, sha256: hash(bytes) }]));
  const release = buildRelease({ contents, inventory, kitPackage: KIT_PACKAGE, version: '7.0.0' });
  assert.equal(release.manifest.partBase64Bytes, DEFAULT_PART_BASE64_BYTES);
  assert.equal(DEFAULT_PART_BASE64_BYTES, 2 * 1024 * 1024);
  assert.ok(release.manifest.archive.parts.length > 1);
  assert.equal(release.manifest.files.find(item => item.path === 'src/large.ts').parts, undefined);
  for (const [path, bytes] of release.output) if (!path.endsWith('manifest.json')) {
    assert.ok(bytes.length <= DEFAULT_PART_BASE64_BYTES, path);
  }
  await served(release.output, async site => {
    const fetched = await downloadRelease({ site, allowHttp: true });
    assert.ok(fetched.files.get('src/large.ts').equals(large));
  });
  const smaller = buildRelease({ contents, inventory, kitPackage: KIT_PACKAGE, version: '7.0.0', partBase64Bytes: 256 * 1024 });
  assert.ok(smaller.manifest.archive.parts.length >= release.manifest.archive.parts.length);
  assert.throws(() => buildRelease({ contents, inventory, kitPackage: KIT_PACKAGE, version: '7.0.0', partBase64Bytes: 3 }), /part size/);
  assert.throws(() => buildRelease({ contents, inventory, kitPackage: KIT_PACKAGE, version: '7.0.0',
    partBase64Bytes: DEFAULT_PART_BASE64_BYTES + 4 }), /part size/);
});

test('client rejects Figma HTML 200, a wrong manifest hash, and a corrupted archive part', async () => {
  const { release } = fixture();
  await served(new Map(), async site => {
    await assert.rejects(downloadRelease({ site, allowHttp: true }), /text\/html/);
    await assert.rejects(getBytes(`${site}/atomicaui/latest.json`), /requires HTTPS/);
  });
  const badLatest = new Map(release.output);
  const latest = JSON.parse(badLatest.get('public/atomicaui/latest.json'));
  latest.manifestSha256 = 'a'.repeat(64);
  badLatest.set('public/atomicaui/latest.json', Buffer.from(JSON.stringify(latest)));
  await served(badLatest, site => assert.rejects(downloadRelease({ site, allowHttp: true }), /manifest SHA-256 differs/));
  const badPart = new Map(release.output);
  const partPath = [...badPart.keys()].find(path => path.endsWith('.b64.000'));
  badPart.set(partPath, Buffer.from('corrupted'));
  await served(badPart, site => assert.rejects(downloadRelease({ site, allowHttp: true }), /archive part differs/));
});

test('client rejects non-200 responses and verifies a pinned version via its sidecar hash', async () => {
  const { release } = fixture();
  await served(release.output, async site => {
    const pinned = await downloadRelease({ site, version: '7.0.0', allowHttp: true });
    assert.equal(pinned.manifest.version, '7.0.0');
    const response = await fetch(`${site}/atomicaui/latest.json`);
    assert.equal(response.status, 200);
  });
  await assert.rejects(getBytes('https://example.test/atomicaui/latest.json', {
    fetchImpl: async () => ({ status: 404, headers: new Headers({ 'content-type': 'application/json' }) }),
  }), /HTTP 404/);
});

test('local install stages files and refuses edited vendor files', async () => {
  const { payload } = fixture();
  const root = mkdtempSync(join(tmpdir(), 'figma-atomicaui-'));
  try {
    const report = installRelease(root, payload);
    assert.equal(report.added.length, 2);
    const vendorDir = join(root, 'src/vendor/atomic-aui');
    assert.equal(installedStatus(vendorDir).version, '7.0.0');
    writeFileSync(join(vendorDir, 'src/index.ts'), 'local edit');
    assert.match(installedStatus(vendorDir).localEdits[0], /changed src\/index.ts/);
    assert.throws(() => installRelease(root, payload), /Local AtomicAUI edits/);
    assert.equal(readFileSync(join(vendorDir, 'src/index.ts'), 'utf8'), 'local edit');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fake Make client receives an immutable release folder and one exact save', async () => {
  const { inventory, contents } = fixture();
  const files = new Map([['public/favicon.svg', Buffer.from('<svg/>')], ['package.json', KIT_PACKAGE]]);
  const saved = [], remoteBatches = [];
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingPaths: [], isLoading: false, error: false, pendingCount: 0 };
  const client = {
    fileKey: 'atomicaui-test-fixture',
    projectMarker: async () => null,
    _driftState: async () => ({ state }),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    ...remoteReader(files, remoteBatches),
    inventoryVendor: async () => ({ inventory, contents, state }),
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content, { expectedSha256 } = {}) => {
      assert.ok(expectedSha256 == null);
      assert.ok(path.startsWith('public/atomicaui/'), path);
      assert.equal(path.startsWith('src/vendor/atomic-aui/'), false);
      files.set(path, Buffer.from(content)); return { changed: true };
    },
    saveVersion: async (_title, paths) => { saved.push(paths); return { versionNumber: 18, gitSha: 'a'.repeat(40) }; },
    verifyFiles: async entries => {
      for (const entry of entries) assert.equal(files.get(entry.path).toString(), entry.content);
      return { verification: 'remote-content-matched', files: entries };
    },
  };
  const result = await releaseAtomicaui(client, { requestedVersion: '7.0.0' });
  // The tree is listed once; the pre-write file reads are one sandbox batch.
  assert.deepEqual(remoteBatches, [['package.json']]);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0], [...files.keys()].filter(path => path.startsWith('public/atomicaui/')).sort());
  assert.equal(result.savedVersion, 18);
  assert.ok(result.publishSteps.some(line => line.includes('Anyone on the web')));
  assert.ok(result.publishSteps.some(line => line.includes('Unpublish')));
  await assert.rejects(releaseAtomicaui(client, { requestedVersion: '7.0.0' }), /immutable/);
});

test('an older release keeps its folder but leaves latest.json at the newest release', async () => {
  const { inventory, contents } = fixture();
  const files = new Map([['package.json', KIT_PACKAGE]]);
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingPaths: [], isLoading: false, error: false, pendingCount: 0 };
  const written = [], remoteBatches = [];
  const client = {
    fileKey: 'atomicaui-latest-fixture', projectMarker: async () => null,
    _driftState: async () => ({ state }),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    ...remoteReader(files, remoteBatches),
    inventoryVendor: async () => ({ inventory, contents, state }),
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content, { expectedSha256 } = {}) => {
      assert.equal(expectedSha256 || null, files.has(path) ? hash(files.get(path)) : null);
      written.push(path); files.set(path, Buffer.from(content)); return { changed: true };
    },
    saveVersion: async () => ({ versionNumber: 1, gitSha: 'a'.repeat(40) }),
    verifyFiles: async entries => ({ verification: 'remote-content-matched', files: entries }),
  };
  const latest = () => JSON.parse(files.get('public/atomicaui/latest.json')).version;
  await releaseAtomicaui(client, { requestedVersion: '7.1.0' });
  assert.equal(latest(), '7.1.0');
  written.length = 0;
  remoteBatches.length = 0;
  const backport = await releaseAtomicaui(client, { requestedVersion: '7.0.6' });
  assert.deepEqual(remoteBatches, [['package.json', 'public/atomicaui/latest.json']]);
  assert.equal(latest(), '7.1.0');
  assert.equal(written.includes('public/atomicaui/latest.json'), false);
  assert.ok(written.includes('public/atomicaui/7.0.6/manifest.json'));
  assert.equal(backport.latest, '7.1.0');
  assert.match(backport.latestNote, /latest\.json still points at 7\.1\.0/);
  const next = await releaseAtomicaui(client, {});
  assert.equal(next.version, '7.1.1');
  assert.equal(latest(), '7.1.1');
});

test('saved release verifier checks an older release against its own manifest and every saved path', async () => {
  const older = fixture('7.0.0').release;
  const newer = fixture('7.0.1').release;
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40),
    pendingPaths: [], isLoading: false, error: false, pendingCount: 0 };
  const actualContents = new Map([...older.output, ...newer.output].map(([path, bytes]) =>
    [path.slice('public/atomicaui/'.length), bytes]));
  const inventoryOf = () => new Map([...actualContents].map(([path, bytes]) => [path, { path, bytes: bytes.length, sha256: hash(bytes) }]));
  let actualInventory = inventoryOf();
  const client = {
    _driftState: async () => ({ state }),
    inventoryVendor: async root => {
      assert.equal(root, 'public/atomicaui');
      return { inventory: actualInventory, contents: actualContents, state };
    },
  };
  const old = await verifyAtomicauiRelease(client, '7.0.0');
  assert.equal(old.releasePaths, older.output.size - 1);
  assert.equal(old.latest, false);
  const current = await verifyAtomicauiRelease(client, '7.0.1');
  assert.equal(current.latest, true);
  actualContents.set('7.0.0/extra.txt', Buffer.from('extra'));
  actualInventory = inventoryOf();
  await assert.rejects(verifyAtomicauiRelease(client, '7.0.0'), /path set differs/);
  actualContents.delete('7.0.0/extra.txt');
  actualContents.set('7.0.0/manifest.json', Buffer.from('tampered'));
  actualInventory = inventoryOf();
  await assert.rejects(verifyAtomicauiRelease(client, '7.0.0'), /release differs/);
  actualContents.set('7.0.0/manifest.json', older.output.get('public/atomicaui/7.0.0/manifest.json'));
  actualContents.set('latest.json', Buffer.from(JSON.stringify({ ...newer.latest, manifestSha256: '0'.repeat(64) })));
  actualInventory = inventoryOf();
  await assert.rejects(verifyAtomicauiRelease(client, '7.0.1'), /latest\.json/);
});

test('interrupted release keeps a matching part, rewrites a mismatched part and saves exact paths once', async () => {
  const { inventory, contents, release } = fixture('7.0.0');
  const firstPath = [...release.output.keys()][0];
  const manifestPath = 'public/atomicaui/7.0.0/manifest.json';
  const files = new Map([[firstPath, release.output.get(firstPath)], [manifestPath, Buffer.from('corrupted')], ['package.json', KIT_PACKAGE]]);
  const saved = new Map([['package.json', KIT_PACKAGE]]);
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40),
    pendingPaths: [firstPath, manifestPath], isLoading: false, error: false, pendingCount: 2 };
  const writes = [], saves = [], remoteBatches = [];
  const client = {
    fileKey: 'atomicaui-resume-fixture',
    projectMarker: async () => null,
    _driftState: async () => ({ state }),
    projectStatus: async () => contentStatus(state, saved, files),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    ...remoteReader(files, remoteBatches),
    inventoryVendor: async () => ({ inventory, contents, state }),
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content, { expectedSha256 } = {}) => {
      assert.equal(expectedSha256 || null, files.has(path) ? hash(files.get(path)) : null);
      writes.push(path); files.set(path, Buffer.from(content));
      if (!state.pendingPaths.includes(path)) state.pendingPaths.push(path);
      state.pendingCount = state.pendingPaths.length;
      return { changed: true };
    },
    saveVersion: async (_title, paths) => {
      saves.push(paths); state.pendingPaths = []; state.pendingCount = 0;
      return { versionNumber: 18, gitSha: 'b'.repeat(40) };
    },
    verifyFiles: async entries => ({ verification: 'remote-content-matched', files: entries }),
  };
  const expected = [...release.output.keys()].sort();
  const result = await releaseAtomicaui(client, { requestedVersion: '7.0.0', resume: true });
  assert.equal(result.releasePaths, expected.length);
  assert.ok(!writes.includes(firstPath));
  assert.ok(writes.includes(manifestPath));
  assert.ok(remoteBatches.every(batch => batch.length <= 4));
  assert.ok(remoteBatches.flat().includes(firstPath) && remoteBatches.flat().includes(manifestPath));
  assert.deepEqual(saves, [expected]);
  state.pendingPaths = [firstPath]; state.pendingCount = 1;
  await assert.rejects(releaseAtomicaui(client, { requestedVersion: '7.0.0', resume: true }), /immutable release/);
});

test('fake solo Make client writes provider, stylesheet, sass, dependencies and vendor in one saved version', async () => {
  const { payload } = fixture();
  const files = new Map([
    ['src/main.tsx', Buffer.from("import App from './App'\n<App />\n")],
    ['package.json', Buffer.from(JSON.stringify({ dependencies: { react: '^19' }, devDependencies: {} }))],
  ]);
  const saves = [];
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingPaths: [], isLoading: false, error: false, pendingCount: 0 };
  const client = {
    fileKey: 'atomicaui-solo-fixture',
    projectMarker: async () => null,
    _driftState: async () => ({ state }),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    read: async path => ({ content: files.get(path).toString(), sha256: hash(files.get(path)) }),
    readRemoteFiles: async paths => new Map(paths.map(path => [path, { content: files.get(path).toString(), sha256: hash(files.get(path)) }])),
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content, { expectedSha256, vendorTreeFallback } = {}) => {
      assert.equal(expectedSha256 || null, files.has(path) ? hash(files.get(path)) : null);
      assert.equal(vendorTreeFallback, path.startsWith('src/vendor/atomic-aui/'));
      files.set(path, Buffer.from(content)); return { changed: true };
    },
    saveVersion: async (_title, paths) => { saves.push(paths); return { versionNumber: 4, gitSha: 'b'.repeat(40) }; },
    inventoryVendor: async () => {
      const contents = new Map([...files].filter(([path]) => path.startsWith('src/vendor/atomic-aui/'))
        .map(([path, bytes]) => [path.slice('src/vendor/atomic-aui/'.length), bytes]));
      return { contents, inventory: new Map([...contents].map(([path, bytes]) => [path, { bytes: bytes.length, sha256: hash(bytes) }])), state };
    },
  };
  const log = guardReads(client, files);
  await Promise.all([client.read('package.json'), assert.rejects(client.read('package.json'), /already running/)]);
  log.singleReads.length = 0;
  const result = await installSoloRelease(client, payload, { mode: 'add' });
  // The current-content reads are one operation whose two sandbox reads
  // overlap; neither file is then read again on its own.
  assert.deepEqual(log.batches, [['src/main.tsx', 'package.json']]);
  assert.equal(log.peak, 2);
  assert.deepEqual(log.singleReads, []);
  assert.equal(result.savedVersion, 4);
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0], [...files.keys()].filter(path => path.startsWith('src/vendor/atomic-aui/') || path === 'src/main.tsx' || path === 'package.json').sort());
  assert.match(files.get('src/main.tsx').toString(), /AuiIdentityProvider/);
  assert.match(files.get('src/main.tsx').toString(), /tokens\/index.scss/);
  assert.equal(JSON.parse(files.get('package.json')).devDependencies.sass, '^1.89.0');
  assert.deepEqual(JSON.parse(files.get('package.json')).dependencies, { react: '^19', '@base-ui/react': '^1.2.0' });
  assert.deepEqual(result.report.dependencies, [{ name: '@base-ui/react', from: null, to: '^1.2.0' }, { name: 'sass', from: null, to: '^1.89.0' }]);
  assert.match(result.summary, /Dependencies: @base-ui\/react \^1\.2\.0, sass \^1\.89\.0\./);
});

test('solo install raises an older compatible pin, keeps a newer one, and refuses a different major before any write', async () => {
  const { payload } = fixture();
  const app = dependencies => new Map([
    ['src/main.tsx', Buffer.from("import App from './App'\n<App />\n")],
    ['package.json', Buffer.from(JSON.stringify({ dependencies }))],
  ]);
  const raised = soloMake(app({ '@base-ui/react': '~1.0.3' }));
  const result = await installSoloRelease(raised.client, payload, { mode: 'add' });
  assert.equal(JSON.parse(raised.files.get('package.json')).dependencies['@base-ui/react'], '^1.2.0');
  assert.deepEqual(result.report.dependencies, [{ name: '@base-ui/react', from: '~1.0.3', to: '^1.2.0' }, { name: 'sass', from: null, to: '^1.89.0' }]);
  const kept = soloMake(app({ '@base-ui/react': '^1.4.0' }));
  const keptResult = await installSoloRelease(kept.client, payload, { mode: 'add' });
  assert.equal(JSON.parse(kept.files.get('package.json')).dependencies['@base-ui/react'], '^1.4.0');
  assert.deepEqual(keptResult.report.dependencies, [{ name: 'sass', from: null, to: '^1.89.0' }]);
  for (const pin of ['^2.0.0', 'latest']) {
    const conflict = soloMake(app({ '@base-ui/react': pin }));
    await assert.rejects(installSoloRelease(conflict.client, payload, { mode: 'add' }), /needs @base-ui\/react \^1\.2\.0, but package\.json dependencies pins/);
    assert.deepEqual([conflict.writes, conflict.saves], [[], []]);
  }
});

test('solo install checks peer and optional pins: a different major refuses, a peer-only pin still gets installed', async () => {
  const { payload } = fixture();
  const app = pkg => new Map([
    ['src/main.tsx', Buffer.from("import App from './App'\n<App />\n")],
    ['package.json', Buffer.from(JSON.stringify(pkg))],
  ]);
  for (const field of ['peerDependencies', 'optionalDependencies']) {
    const conflict = soloMake(app({ dependencies: {}, [field]: { '@base-ui/react': '0.9.0' } }));
    await assert.rejects(installSoloRelease(conflict.client, payload, { mode: 'add' }), new RegExp(`package\\.json ${field} pins 0\\.9\\.0`));
    assert.deepEqual([conflict.writes, conflict.saves], [[], []]);
  }
  const lower = soloMake(app({ peerDependencies: { '@base-ui/react': '^1.0.0' } }));
  const lowerResult = await installSoloRelease(lower.client, payload, { mode: 'add' });
  const lowerPkg = JSON.parse(lower.files.get('package.json'));
  assert.deepEqual([lowerPkg.dependencies['@base-ui/react'], lowerPkg.peerDependencies['@base-ui/react']], ['^1.2.0', '^1.0.0']);
  assert.deepEqual(lowerResult.report.dependencies, [{ name: '@base-ui/react', from: null, to: '^1.2.0' }, { name: 'sass', from: null, to: '^1.89.0' }]);
  const higher = soloMake(app({ peerDependencies: { '@base-ui/react': '^1.5.0' } }));
  await installSoloRelease(higher.client, payload, { mode: 'add' });
  const higherPkg = JSON.parse(higher.files.get('package.json'));
  assert.deepEqual([higherPkg.dependencies['@base-ui/react'], higherPkg.peerDependencies['@base-ui/react']], ['^1.5.0', '^1.5.0']);
  const optional = soloMake(app({ optionalDependencies: { '@base-ui/react': '^1.3.0' } }));
  const optionalResult = await installSoloRelease(optional.client, payload, { mode: 'add' });
  assert.deepEqual(JSON.parse(optional.files.get('package.json')).optionalDependencies, { '@base-ui/react': '^1.3.0' });
  assert.deepEqual(optionalResult.report.dependencies, [{ name: 'sass', from: null, to: '^1.89.0' }]);
});

test('solo add resumes only exact pending release files and saves them once', async () => {
  const { payload } = fixture();
  const first = 'src/vendor/atomic-aui/src/index.ts';
  const files = new Map([
    [first, payload.files.get('src/index.ts')],
    ['src/main.tsx', Buffer.from("import App from './App'\n<App />\n")],
    ['package.json', Buffer.from(JSON.stringify({ dependencies: { react: '^19' }, devDependencies: {} }))],
  ]);
  const saved = new Map([...files].filter(([path]) => path !== first));
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingPaths: [first],
    isLoading: false, error: false, pendingCount: 1 };
  const saves = [], writes = [];
  const client = {
    fileKey: 'atomicaui-resume-solo-fixture', projectMarker: async () => null,
    _driftState: async () => ({ state }),
    projectStatus: async () => contentStatus(state, saved, files),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    read: async path => ({ content: files.get(path).toString(), sha256: hash(files.get(path)) }),
    readRemoteFiles: async paths => new Map(paths.map(path => [path, { content: files.get(path).toString(), sha256: hash(files.get(path)) }])),
    readSaved: async paths => new Map(paths.map(path => [path, path === first || !files.has(path) ? null : files.get(path).toString()])),
    inventoryVendor: async () => {
      const contents = new Map([...files].filter(([path]) => path.startsWith('src/vendor/atomic-aui/'))
        .map(([path, bytes]) => [path.slice('src/vendor/atomic-aui/'.length), bytes]));
      return { contents, inventory: new Map([...contents].map(([path, bytes]) =>
        [path, { bytes: bytes.length, sha256: hash(bytes) }])), state };
    },
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content, { expectedSha256, vendorTreeFallback } = {}) => {
      assert.equal(expectedSha256 || null, files.has(path) ? hash(files.get(path)) : null);
      assert.equal(vendorTreeFallback, path.startsWith('src/vendor/atomic-aui/'));
      writes.push(path); files.set(path, Buffer.from(content));
      if (!state.pendingPaths.includes(path)) state.pendingPaths.push(path);
      state.pendingCount = state.pendingPaths.length;
      return { changed: true };
    },
    saveVersion: async (_title, paths) => {
      assert.deepEqual(paths, [...state.pendingPaths].sort());
      saves.push(paths); state.pendingPaths = []; state.pendingCount = 0;
      return { versionNumber: 4, gitSha: 'b'.repeat(40) };
    },
  };
  files.set(first, Buffer.from('local edit'));
  await assert.rejects(installSoloRelease(client, payload, { mode: 'add', resume: true }), /differs from the verified release/);
  assert.deepEqual(writes, []);
  files.set(first, payload.files.get('src/index.ts'));
  const result = await installSoloRelease(client, payload, { mode: 'add', resume: true });
  assert.equal(result.savedVersion, 4);
  assert.equal(saves.length, 1);
  assert.ok(!writes.includes(first));
  assert.ok(files.has('src/vendor/atomic-aui/VENDOR.json'));
});

function soloPayload(version = '7.0.0', source = { 'src/index.ts': 'export const Button = 1\n', 'tokens/index.scss': ':root {}\n' },
  breakingChanges = []) {
  const bytes = new Map(Object.entries(source).map(([path, text]) => [path, Buffer.from(text)]));
  const vendor = Buffer.from(JSON.stringify({ schema: 1, name: 'atomic-aui', files: [...bytes].map(([path, value]) =>
    ({ path, bytes: value.length, sha256: hash(value) })) }));
  const contents = new Map([...bytes, ['VENDOR.json', vendor]]);
  const inventory = new Map([...contents].map(([path, value]) => [path, { path, bytes: value.length, sha256: hash(value) }]));
  const release = buildRelease({ contents, inventory, kitPackage: Buffer.from('{}'), version, breakingChanges });
  return { manifest: release.manifest, manifestSha256: hash(release.output.get(`public/atomicaui/${version}/manifest.json`)),
    files: contents, site: 'https://example.test' };
}
test('an interrupted solo upgrade resumes while Make still lists vendor files the add saved, VENDOR.json included', async () => {
  const older = soloPayload('7.0.0', { 'src/index.ts': 'one\n', 'src/old.ts': 'old\n' });
  const newer = soloPayload('7.0.1', { 'src/index.ts': 'two\n', 'src/new.ts': 'export const value = 1\n' });
  const installed = soloMake(plainApp());
  await installSoloRelease(installed.client, older, { mode: 'add' });
  const savedFiles = new Map(installed.files);
  const complete = soloMake(new Map(savedFiles));
  await installSoloRelease(complete.client, newer, { mode: 'upgrade' });
  const index = 'src/vendor/atomic-aui/src/index.ts', old = 'src/vendor/atomic-aui/src/old.ts';
  const added = 'src/vendor/atomic-aui/src/new.ts', vendorPath = 'src/vendor/atomic-aui/VENDOR.json';
  const files = new Map(savedFiles);
  files.set(index, complete.files.get(index));
  const make = soloMake(files, [index, old, vendorPath], savedFiles);
  const result = await installSoloRelease(make.client, newer, { mode: 'upgrade', resume: true });
  assert.deepEqual([result.report.from, result.report.removed], ['7.0.0', ['src/old.ts']]);
  assert.deepEqual([...make.writes].sort(), [added, old, vendorPath].sort());
  assert.equal(make.writes.at(-1), vendorPath);
  assert.deepEqual([...make.files.keys()].sort(), [...complete.files.keys()].sort());
  for (const [path, value] of complete.files) assert.ok(make.files.get(path).equals(value), path);
});
function soloMake(files, pendingPaths = [], saved = new Map(files)) {
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingPaths: [...pendingPaths],
    isLoading: false, error: false, pendingCount: pendingPaths.length };
  const writes = [], saves = [], titles = [];
  const touch = path => { if (!state.pendingPaths.includes(path)) state.pendingPaths.push(path); state.pendingCount = state.pendingPaths.length; };
  const vendorScan = () => {
    const contents = new Map([...files].filter(([path]) => path.startsWith('src/vendor/atomic-aui/'))
      .map(([path, value]) => [path.slice('src/vendor/atomic-aui/'.length), value]));
    return { contents, inventory: new Map([...contents].map(([path, value]) => [path, { bytes: value.length, sha256: hash(value) }])), state };
  };
  const client = {
    fileKey: 'atomicaui-solo-resume', projectMarker: async () => null,
    _driftState: async () => ({ state }),
    projectStatus: async () => contentStatus(state, saved, files),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    read: async path => ({ content: files.get(path).toString(), sha256: hash(files.get(path)) }),
    readRemoteFiles: async paths => new Map(paths.map(path => [path, { content: files.get(path).toString(), sha256: hash(files.get(path)) }])),
    inventoryVendor: async () => vendorScan(),
    readSaved: async paths => new Map(paths.map(path => [path, saved.has(path) ? saved.get(path).toString() : null])),
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content, { expectedSha256 } = {}) => {
      assert.equal(expectedSha256 || null, files.has(path) ? hash(files.get(path)) : null);
      writes.push(path); files.set(path, Buffer.from(content)); touch(path);
      return { changed: true };
    },
    deleteDurable: async (path, { expectedSha256 } = {}) => {
      assert.equal(expectedSha256, hash(files.get(path)));
      writes.push(path); files.delete(path); touch(path);
    },
    saveVersion: async (title, paths) => {
      assert.deepEqual([...paths].sort(), [...state.pendingPaths].sort());
      saves.push(paths); titles.push(title); state.pendingPaths = []; state.pendingCount = 0;
      return { versionNumber: 9, gitSha: 'b'.repeat(40) };
    },
  };
  return { client, files, writes, saves, titles, state };
}
const plainApp = () => new Map([
  ['src/main.tsx', Buffer.from("import App from './App'\n<App />\n")],
  ['src/App.tsx', Buffer.from('render(oldButton)\n')],
  ['package.json', Buffer.from(JSON.stringify({ dependencies: { react: '^19' }, devDependencies: {} }))],
]);

test('a solo add past a listed path proven saved writes and saves only its own files', async () => {
  const app = new Map([...plainApp(), [STALE, Buffer.from('saved guide')]]);
  const make = soloMake(app, [STALE]);
  const saved = new Map(app);
  make.client.projectStatus = async () => contentStatus(make.state, saved, make.files);
  make.client.saveVersion = async (_title, paths) => {
    make.saves.push(paths);
    for (const [path, bytes] of make.files) saved.set(path, bytes);
    make.state.pendingPaths = [STALE]; make.state.pendingCount = 1;
    return { versionNumber: 9, gitSha: 'b'.repeat(40) };
  };
  await installSoloRelease(make.client, soloPayload(), { mode: 'add' });
  assert.equal(make.writes.includes(STALE), false);
  assert.deepEqual(make.saves, [[...new Set(make.writes)].sort()]);
});

test('a solo upgrade that rewrites package.json and the lockfile proves a listed vendor file on its own', async () => {
  const older = soloPayload('7.0.0', { 'src/index.ts': 'one\n', 'src/keep.ts': 'keep\n' });
  const newer = soloPayload('7.0.1', { 'src/index.ts': 'two\n', 'src/keep.ts': 'keep\n' });
  const installed = soloMake(plainApp());
  await installSoloRelease(installed.client, older, { mode: 'add' });
  const lock = 'pnpm-lock.yaml', keep = 'src/vendor/atomic-aui/src/keep.ts';
  const index = 'src/vendor/atomic-aui/src/index.ts', vendorPath = 'src/vendor/atomic-aui/VENDOR.json';
  // Saved: the older release with sass dropped from package.json, so the
  // upgrade writes package.json again. Make's install rewrites the lockfile
  // after each package.json write and never lists it; createVersion keeps the
  // old one, so the working lockfile already differs.
  const savedFiles = new Map([...installed.files, ['package.json', plainApp().get('package.json')], [lock, Buffer.from('lockfile 1\n')]]);
  const working = () => new Map([...savedFiles, [lock, Buffer.from('lockfile 2\n')]]);
  // Make keeps listing keep.ts, which the add saved.
  const kit = (files, pendingPaths = [], vfs = files) => {
    const saved = new Map(savedFiles);
    const make = soloMake(files, [...pendingPaths, keep], saved);
    const write = make.client.writeDurable;
    make.client.writeDurable = async (path, content, options) => {
      const result = await write(path, content, options);
      if (path === 'package.json') files.set(lock, Buffer.from('lockfile 3\n'));
      return result;
    };
    make.client.projectStatus = async () => contentStatus(make.state, saved, files, vfs);
    make.client.saveVersion = async (_title, paths) => {
      make.saves.push(paths);
      for (const [path, bytes] of files) if (path !== lock) saved.set(path, bytes);
      make.state.pendingPaths = [keep]; make.state.pendingCount = 1;
      return { versionNumber: 9, gitSha: 'b'.repeat(40) };
    };
    return make;
  };
  const upgrade = kit(working());
  assert.equal((await installSoloRelease(upgrade.client, newer, { mode: 'upgrade' })).savedVersion, 9);
  assert.deepEqual(upgrade.saves, [[index, 'package.json', vendorPath].sort()]);
  assert.equal(upgrade.files.get(lock).toString(), 'lockfile 3\n');
  const edit = Buffer.from('keep, edited\n');
  for (const edited of [kit(working(), [], new Map([...working(), [keep, edit]])), kit(new Map([...working(), [keep, edit]]))]) {
    await assert.rejects(installSoloRelease(edited.client, newer, { mode: 'upgrade' }), /clean saved git-mode/);
    assert.deepEqual([edited.writes, edited.saves], [[], []]);
  }
  const interrupted = working();
  for (const path of [index, 'package.json']) interrupted.set(path, upgrade.files.get(path));
  interrupted.set(lock, Buffer.from('lockfile 3\n'));
  const resumed = kit(interrupted, [index, 'package.json']);
  assert.equal((await installSoloRelease(resumed.client, newer, { mode: 'upgrade', resume: true })).savedVersion, 9);
  assert.deepEqual(resumed.writes, [vendorPath], 'the interrupted writes are not repeated');
  assert.deepEqual(resumed.saves, [[index, 'package.json', vendorPath].sort()], 'keep.ts is not counted as the resume\'s own write');
  for (const [path, value] of upgrade.files) assert.ok(resumed.files.get(path).equals(value), path);
});

test('interrupted solo add resumes after wiring or VENDOR.json was written, and refuses foreign pending content', async () => {
  const breakingChanges = [{ note: 'Button renamed', fixes: [{ path: 'src/App.tsx', find: 'oldButton', replace: 'Button' }] }];
  const payload = soloPayload('7.0.0', undefined, breakingChanges);
  const complete = soloMake(plainApp());
  await installSoloRelease(complete.client, payload, { mode: 'add' });
  const finished = new Map(complete.files);
  assert.equal(finished.get('src/App.tsx').toString(), 'render(Button)\n');
  const vendorPath = 'src/vendor/atomic-aui/VENDOR.json';
  const changedPaths = [...finished.keys()].filter(path => !plainApp().has(path) || !plainApp().get(path).equals(finished.get(path)));
  for (const written of [changedPaths.filter(path => path !== vendorPath), changedPaths]) {
    const files = plainApp();
    for (const path of written) files.set(path, finished.get(path));
    const make = soloMake(files, written, plainApp());
    const log = guardReads(make.client, make.files);
    const result = await installSoloRelease(make.client, payload, { mode: 'add', resume: true });
    assert.deepEqual(log.batches, [['src/main.tsx', 'package.json', 'src/App.tsx']]);
    assert.equal(log.peak, 3);
    assert.deepEqual(log.singleReads, []);
    assert.deepEqual(make.writes, changedPaths.filter(path => !written.includes(path)));
    assert.deepEqual([...make.saves[0]].sort(), [...changedPaths].sort());
    assert.deepEqual(result.report.added, ['src/index.ts', 'tokens/index.scss']);
    for (const [path, value] of finished) assert.ok(make.files.get(path).equals(value), path);
  }
  const foreign = plainApp();
  foreign.set('src/main.tsx', Buffer.from("import App from './App'\n<App />\n// my own edit\n"));
  const refused = soloMake(foreign, ['src/main.tsx'], plainApp());
  await assert.rejects(installSoloRelease(refused.client, payload, { mode: 'add', resume: true }), /differs from the verified release: src\/main.tsx/);
  const fixed = plainApp();
  fixed.set('src/App.tsx', Buffer.from('render(somethingElse)\n'));
  const wrongFix = soloMake(fixed, ['src/App.tsx'], plainApp());
  await assert.rejects(installSoloRelease(wrongFix.client, payload, { mode: 'add', resume: true }), /src\/App.tsx/);
  assert.deepEqual([...refused.writes, ...wrongFix.writes], []);
});

test('interrupted solo upgrade resumes from the saved version and refuses foreign pending app edits', async () => {
  const older = soloPayload('7.0.0', { 'src/index.ts': 'one\n', 'src/old.ts': 'old\n' });
  const newer = soloPayload('7.0.1', { 'src/index.ts': 'two\n', 'src/new.ts': 'export const value = 1\n' });
  const installed = soloMake(plainApp());
  await installSoloRelease(installed.client, older, { mode: 'add' });
  const savedFiles = new Map(installed.files);
  const complete = soloMake(new Map(savedFiles));
  await installSoloRelease(complete.client, newer, { mode: 'upgrade' });
  const vendorPath = 'src/vendor/atomic-aui/VENDOR.json';
  const steps = ['src/vendor/atomic-aui/src/index.ts', 'src/vendor/atomic-aui/src/old.ts', 'src/vendor/atomic-aui/src/new.ts', vendorPath];
  for (const done of [steps.slice(0, 2), steps]) {
    const files = new Map(savedFiles);
    for (const path of done) if (complete.files.has(path)) files.set(path, complete.files.get(path)); else files.delete(path);
    const make = soloMake(files, done, savedFiles);
    const log = guardReads(make.client, make.files, make.writes);
    const result = await installSoloRelease(make.client, newer, { mode: 'upgrade', resume: true });
    // Only vendor paths are pending, so the app files are first read for
    // their writes: one batch, after the remaining vendor files, before VENDOR.json.
    assert.deepEqual(log.batches, [['src/main.tsx', 'package.json']]);
    assert.deepEqual(log.writesBefore, [steps.filter(path => !done.includes(path) && path !== vendorPath)]);
    assert.equal(log.peak, 2);
    assert.deepEqual(log.singleReads, []);
    assert.deepEqual([result.report.from, result.report.added, result.report.changed, result.report.removed],
      ['7.0.0', ['src/new.ts'], ['src/index.ts'], ['src/old.ts']]);
    assert.deepEqual(make.writes, steps.filter(path => !done.includes(path)));
    for (const [path, value] of complete.files) assert.ok(make.files.get(path).equals(value), path);
  }
  const wired = new Map(savedFiles);
  wired.set('src/main.tsx', Buffer.from(`${savedFiles.get('src/main.tsx')}// my own edit\n`));
  const foreign = soloMake(wired, ['src/main.tsx'], savedFiles);
  await assert.rejects(installSoloRelease(foreign.client, newer, { mode: 'upgrade', resume: true }), /differs from the verified release: src\/main.tsx/);
  const stale = new Map(savedFiles);
  stale.set('src/vendor/atomic-aui/src/index.ts', Buffer.from('half written'));
  const refused = soloMake(stale, ['src/vendor/atomic-aui/src/index.ts'], savedFiles);
  await assert.rejects(installSoloRelease(refused.client, newer, { mode: 'upgrade', resume: true }), /differs from the verified release/);
  assert.deepEqual([...foreign.writes, ...refused.writes], []);
});

test('unpinned solo upgrade never moves backward; a pinned lower version is a labelled downgrade', async () => {
  const older = soloPayload('7.0.0', { 'src/index.ts': 'one\n' });
  const newer = soloPayload('7.0.1', { 'src/index.ts': 'two\n' });
  const installed = soloMake(plainApp());
  await installSoloRelease(installed.client, newer, { mode: 'add' });
  for (const target of [older, newer]) {
    const make = soloMake(new Map(installed.files));
    const result = await installSoloRelease(make.client, target, { mode: 'upgrade' });
    assert.deepEqual([result.upToDate, result.installedVersion, make.writes, make.saves], [true, '7.0.1', [], []]);
    assert.match(result.summary, target === older ? /already the newest/ : /already installed/);
  }
  const make = soloMake(new Map(installed.files));
  const result = await installSoloRelease(make.client, older, { mode: 'upgrade', pinned: true });
  assert.equal(result.report.downgrade, true);
  assert.deepEqual([result.report.from, result.report.to, result.report.changed], ['7.0.1', '7.0.0', ['src/index.ts']]);
  assert.deepEqual(make.titles, ['AtomicAUI 7.0.0 downgrade']);
  assert.match(result.summary, /^Downgrade: AtomicAUI 7\.0\.1 to 7\.0\.0/);
  const same = soloMake(new Map(installed.files));
  const pinnedSame = await installSoloRelease(same.client, newer, { mode: 'upgrade', pinned: true });
  assert.deepEqual([pinnedSame.upToDate, same.writes, same.saves], [true, [], []]);
  assert.match(pinnedSame.summary, /7\.0\.1 is already installed; nothing was changed/);
  const forward = soloMake(new Map(installed.files));
  const pinnedNewer = await installSoloRelease(forward.client, soloPayload('7.0.2', { 'src/index.ts': 'three\n' }), { mode: 'upgrade', pinned: true });
  assert.equal(pinnedNewer.report.downgrade, undefined);
  assert.deepEqual(forward.titles, ['AtomicAUI 7.0.2 upgrade']);
});

test('team pull request report labels a downgrade', t => {
  const team = teamClone(t);
  const body = teamChangeReport(team.ctx(), { from: '7.0.1', to: '7.0.0', downgrade: true, added: [], changed: ['index.ts'], removed: [],
    breakingChanges: [] });
  assert.equal(body.split('\n')[0], 'Downgrade: AtomicAUI 7.0.1 to 7.0.0.');
});

test('team pull request report lists the files actually changed and the breaking notes', t => {
  const team = teamClone(t);
  prepareTeamBranch(team.ctx(), { mode: 'add', manifest: teamManifest });
  team.commitAs({ 'src/vendor/atomic-aui/VENDOR.json': '{}\n', 'src/vendor/atomic-aui/index.ts': 'x\n', 'src/App.tsx': 'fixed\n', 'package-lock.json': '{}\n' });
  const body = teamChangeReport(team.ctx(), { from: null, to: '7.0.0', added: ['index.ts'], changed: [], removed: [],
    breakingChanges: [{ note: 'Button renamed', fixes: [] }] });
  assert.deepEqual(body.split('\n'), ['AtomicAUI not installed to 7.0.0.', '',
    '- src/vendor/atomic-aui/: 1 added, 0 changed, 0 removed', '- package-lock.json', '- src/App.tsx', '',
    'Breaking changes fixed in this pull request:', '- Button renamed']);
});

test('breaking notes require an exact app fix before the installation writes', async () => {
  const { inventory, contents } = fixture();
  assert.throws(() => buildRelease({ inventory, contents, kitPackage: KIT_PACKAGE, version: '7.0.1', breakingChanges: [{ note: 'Button changed' }] }),
    /needs one or more app fixes/);
  const breakingChanges = [{ note: 'Button changed', fixes: [{ path: 'src/App.tsx', find: 'oldButton', replace: 'Button' }] }];
  const { manifest } = buildRelease({ inventory, contents, kitPackage: KIT_PACKAGE, version: '7.0.1', breakingChanges });
  const fixes = await planBreakingFixes(manifest, async () => 'render(oldButton)');
  assert.equal(fixes.get('src/App.tsx').content, 'render(Button)');
  await assert.rejects(planBreakingFixes(manifest, async () => 'oldButton + oldButton'), /exactly one match/);
});

function teamClone(t, pulls = []) {
  const root = mkdtempSync(join(tmpdir(), 'atomicaui-team-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Alice\n\temail = alice@example.invalid\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
  const env = { GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const git = (dir, ...args) => {
    const result = defaultRun('git', args, { cwd: dir });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const origin = join(root, 'origin.git'), clone = join(root, 'clone');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, clone);
  const put = files => { for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(clone, path, '..'), { recursive: true });
    writeFileSync(join(clone, path), content);
  } };
  put({ '.figma-cli/project.json': JSON.stringify({ fileKey: 'K', repo: 'owner/proto', trunk: 'main' }), 'src/App.tsx': 'app\n',
    'src/main.tsx': 'main\n', 'package.json': '{}\n' });
  git(clone, 'add', '-A'); git(clone, 'commit', '-q', '-m', 'initial'); git(clone, 'push', '-q', 'origin', 'main');
  const warnings = [];
  const run = (command, args, options) => {
    if (command === 'git') return defaultRun(command, args, options);
    if (command === 'gh' && args[0] === 'api' && args[1] === 'user') return { status: 0, stdout: 'alice\n', stderr: '' };
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'list') return { status: 0, stdout: JSON.stringify(pulls), stderr: '' };
    return { status: 1, stdout: '', stderr: `unexpected ${command} ${args.join(' ')}` };
  };
  const ctx = () => teamContext({ dir: clone, run, warn: message => warnings.push(message) });
  const commitAs = (files, author = 'Alice <alice@example.invalid>') => {
    put(files); git(clone, 'add', '-A'); git(clone, 'commit', '-q', '--author', author, '-m', 'work');
  };
  return { clone, git, put, ctx, commitAs, warnings };
}
const teamManifest = { version: '7.0.0', breakingChanges: [] };
const BRANCH = 'alice/atomicaui-add-7-0-0';

test('team add continues only its own unfinished branch, with unsaved vendor files', t => {
  const team = teamClone(t);
  assert.deepEqual(prepareTeamBranch(team.ctx(), { mode: 'add', manifest: teamManifest }), { branch: BRANCH, continued: false });
  team.commitAs({ 'src/vendor/atomic-aui/VENDOR.json': '{}\n', 'src/main.tsx': 'wired\n' });
  team.git(team.clone, 'switch', '-q', 'main');
  assert.deepEqual(prepareTeamBranch(team.ctx(), { mode: 'add', manifest: teamManifest }), { branch: BRANCH, continued: true });
  assert.equal(team.git(team.clone, 'branch', '--show-current'), BRANCH);
  team.put({ 'src/vendor/atomic-aui/index.ts': 'partial\n' });
  assert.equal(prepareTeamBranch(team.ctx(), { mode: 'add', manifest: teamManifest }).continued, true);
  assert.deepEqual(team.warnings, ['Continuing your earlier AtomicAUI update.', 'Continuing your earlier AtomicAUI update.']);
});

test('team add refuses its branch once its pull request is merged or closed', t => {
  for (const state of ['MERGED', 'CLOSED']) {
    const team = teamClone(t, [{ url: 'https://github.com/owner/proto/pull/1', state, headRefName: BRANCH, isCrossRepository: false }]);
    prepareTeamBranch(team.ctx(), { mode: 'add', manifest: teamManifest });
    team.git(team.clone, 'switch', '-q', 'main');
    assert.throws(() => prepareTeamBranch(team.ctx(), { mode: 'add', manifest: teamManifest }),
      error => error.code === 'TEAM_BRANCH_EXISTS' && error.message.includes(state.toLowerCase()));
    assert.equal(team.git(team.clone, 'branch', '--show-current'), 'main');
  }
});

test('team add refuses to continue a branch with foreign saves, paths or unsaved files', t => {
  const cases = [
    team => team.commitAs({ 'src/vendor/atomic-aui/VENDOR.json': '{}\n' }, 'Bob <bob@example.invalid>'),
    team => team.commitAs({ 'src/App.tsx': 'other task\n' }),
    team => team.put({ 'src/App.tsx': 'unsaved\n' }),
  ];
  for (const change of cases) {
    const team = teamClone(t);
    prepareTeamBranch(team.ctx(), { mode: 'add', manifest: teamManifest });
    change(team);
    assert.throws(() => prepareTeamBranch(team.ctx(), { mode: 'add', manifest: teamManifest }),
      error => ['TEAM_BRANCH_EXISTS', 'TEAM_UNSAVED'].includes(error.code) && /Nothing was changed/.test(error.message));
    assert.deepEqual(team.warnings, []);
  }
});

function teamApp(t, dependencies) {
  const team = teamClone(t);
  team.commitAs({ 'src/main.tsx': "import App from './App'\n<App />\n", 'package.json': `${JSON.stringify({ dependencies })}\n` });
  team.git(team.clone, 'push', '-q', 'origin', 'main');
  const commands = [];
  const run = (command, args, options) => {
    commands.push([command, ...args].join(' '));
    if (command === 'npm') return { status: 0, stdout: '', stderr: '' };
    if (command === 'git' || (command === 'gh' && args[0] === 'api') || (command === 'gh' && args[1] === 'list')) return team.ctx().run(command, args, options);
    return { status: 1, stdout: '', stderr: `stopped at ${command} ${args.join(' ')}` };
  };
  return { ...team, run, commands };
}

test('team add wires the release dependencies into package.json on its own branch', async t => {
  const { payload } = fixture();
  const team = teamApp(t, { react: '^19.0.0' });
  await assert.rejects(installTeamRelease(team.clone, payload, { mode: 'add', run: team.run }), /Opening the pull request failed/);
  assert.equal(team.git(team.clone, 'branch', '--show-current'), BRANCH);
  assert.ok(team.commands.includes('npm install --ignore-scripts'));
  const pkg = JSON.parse(team.git(team.clone, 'show', `${BRANCH}:package.json`));
  assert.deepEqual(pkg.dependencies, { react: '^19.0.0', '@base-ui/react': '^1.2.0' });
  assert.match(team.git(team.clone, 'show', `${BRANCH}:src/main.tsx`), /AuiIdentityProvider/);
  const create = team.commands.find(command => command.startsWith('gh pr create'));
  assert.ok(create.includes('- package.json\n'));
  assert.ok(create.includes('Dependencies added or raised in package.json:\n- @base-ui/react ^1.2.0'));
});

test('team add refuses a different major dependency before it starts a branch or writes', async t => {
  const { payload } = fixture();
  const team = teamApp(t, { '@base-ui/react': '^0.9.0' });
  await assert.rejects(installTeamRelease(team.clone, payload, { mode: 'add', run: team.run }), /different major version/);
  assert.equal(team.git(team.clone, 'branch', '--show-current'), 'main');
  assert.equal(team.git(team.clone, 'status', '--porcelain'), '');
  assert.equal(team.commands.some(command => command.startsWith('npm') || command.includes('push')), false);
});

test('continued team add refuses a conflicting branch package.json before touching the vendor folder', async t => {
  const { payload } = fixture();
  const team = teamApp(t, { react: '^19.0.0' });
  await assert.rejects(installTeamRelease(team.clone, payload, { mode: 'add', run: team.run }), /Opening the pull request failed/);
  team.commitAs({ 'package.json': `${JSON.stringify({ dependencies: { react: '^19.0.0', '@base-ui/react': '^2.0.0' } })}\n` });
  const vendorDir = join(team.clone, 'src/vendor/atomic-aui');
  const inode = statSync(vendorDir).ino;
  const vendorFile = readFileSync(join(vendorDir, 'src/index.ts'));
  team.commands.length = 0;
  await assert.rejects(installTeamRelease(team.clone, payload, { mode: 'add', run: team.run }), /package\.json dependencies pins \^2\.0\.0/);
  assert.equal(team.git(team.clone, 'branch', '--show-current'), BRANCH);
  assert.equal(statSync(vendorDir).ino, inode);
  assert.ok(readFileSync(join(vendorDir, 'src/index.ts')).equals(vendorFile));
  assert.equal(team.git(team.clone, 'status', '--porcelain'), '');
  assert.equal(team.commands.some(command => command.startsWith('npm')), false);
});

test('vendor edits report missing, changed and added files against VENDOR.json records', () => {
  const record = bytes => ({ bytes: bytes.length, sha256: hash(Buffer.from(bytes)) });
  const vendorFiles = new Map([['a.ts', record('a')], ['b.ts', record('b')], ['c.ts', record('c')]]);
  const inventory = new Map([['VENDOR.json', record('{}')], ['a.ts', record('a')], ['b.ts', record('B')], ['d.ts', record('d')]]);
  assert.deepEqual(vendorEdits(inventory, vendorFiles), ['added d.ts', 'changed b.ts', 'missing c.ts']);
  assert.deepEqual(vendorEdits(new Map([['a.ts', record('a')]]), new Map([['a.ts', record('a')]])), []);
});

test('the provider check looks at app scripts only, outside the vendor folder and src/main.tsx', () => {
  assert.deepEqual(providerCandidates(['src/App.tsx', 'src/main.tsx', 'src/vendor/atomic-aui/provider.tsx', 'src/theme/Shell.jsx',
    'src/styles.css', 'public/index.tsx', 'src/lib/util.mts']), ['src/App.tsx', 'src/lib/util.mts', 'src/theme/Shell.jsx']);
  assert.equal(findProvider(new Map([['src/App.tsx', 'return <AuiIdentityProvider brand="atomic" theme={theme}>{children}</AuiIdentityProvider>']])),
    'src/App.tsx');
  assert.equal(findProvider(new Map([['src/Self.tsx', 'const p = <AuiIdentityProvider/>']])), 'src/Self.tsx');
  assert.equal(findProvider(new Map([['src/App.tsx', "import { AuiIdentityProvider } from './vendor/atomic-aui'\n// <AuiIdentityProviderX>"]])), null);
});

function soloProviderClient(files) {
  const saves = [];
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingPaths: [], isLoading: false, error: false, pendingCount: 0 };
  const client = {
    fileKey: 'atomicaui-provider-fixture', projectMarker: async () => null,
    _driftState: async () => ({ state }),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    read: async path => ({ content: files.get(path).toString(), sha256: hash(files.get(path)) }),
    readRemoteFiles: async paths => new Map(paths.map(path => [path, { content: files.get(path).toString(), sha256: hash(files.get(path)) }])),
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content) => { files.set(path, Buffer.from(content)); return { changed: true }; },
    saveVersion: async (_title, paths) => { saves.push(paths); return { versionNumber: 4, gitSha: 'b'.repeat(40) }; },
    inventoryVendor: async () => {
      const contents = new Map([...files].filter(([path]) => path.startsWith('src/vendor/atomic-aui/'))
        .map(([path, bytes]) => [path.slice('src/vendor/atomic-aui/'.length), bytes]));
      return { contents, inventory: new Map([...contents].map(([path, bytes]) => [path, { bytes: bytes.length, sha256: hash(bytes) }])), state };
    },
  };
  return { client, saves };
}

test('solo add keeps an app\'s own provider and never wraps src/main.tsx in a second one', async () => {
  const { payload } = fixture();
  const main = "import App from './App'\n<App />\n";
  const files = new Map([
    ['src/main.tsx', Buffer.from(main)],
    ['src/App.tsx', Buffer.from("import { AuiIdentityProvider } from './vendor/atomic-aui'\nexport default () => <AuiIdentityProvider brand=\"atomic\" theme={mode}><Page /></AuiIdentityProvider>\n")],
    ['package.json', Buffer.from(JSON.stringify({ dependencies: { react: '^19' }, devDependencies: {} }))],
  ]);
  const { client } = soloProviderClient(files);
  const result = await installSoloRelease(client, payload, { mode: 'add' });
  const wired = files.get('src/main.tsx').toString();
  assert.doesNotMatch(wired, /AuiIdentityProvider/);
  assert.match(wired, /tokens\/index.scss/);
  assert.deepEqual(result.notes, ["AtomicAUI's provider is already rendered in src/App.tsx, so src/main.tsx was not wrapped in a second one."]);
  assert.match(result.summary, /already rendered in src\/App\.tsx/);
  const plain = new Map([['src/main.tsx', Buffer.from(main)], ['src/App.tsx', Buffer.from('export default () => <Page />\n')],
    ['package.json', Buffer.from(JSON.stringify({ dependencies: { react: '^19' }, devDependencies: {} }))]]);
  const second = await installSoloRelease(soloProviderClient(plain).client, payload, { mode: 'add' });
  assert.match(plain.get('src/main.tsx').toString(), /<AuiIdentityProvider brand="atomic" theme="light"><App \/><\/AuiIdentityProvider>/);
  assert.equal(second.notes, undefined);
});

test('team add keeps a provider the app renders outside src/main.tsx', async t => {
  const { payload } = fixture();
  const team = teamApp(t, { react: '^19.0.0' });
  team.commitAs({ 'src/App.tsx': "export default () => <AuiIdentityProvider brand=\"atomic\" theme={mode}><Page /></AuiIdentityProvider>\n" });
  team.git(team.clone, 'push', '-q', 'origin', 'main');
  await assert.rejects(installTeamRelease(team.clone, payload, { mode: 'add', run: team.run }), /Opening the pull request failed/);
  const main = team.git(team.clone, 'show', `${BRANCH}:src/main.tsx`);
  assert.doesNotMatch(main, /AuiIdentityProvider/);
  assert.match(main, /tokens\/index.scss/);
});

const VENDOR_DIR = 'src/vendor/atomic-aui';
const manySources = (count, text = 'one') => Object.fromEntries(Array.from({ length: count }, (_, i) =>
  [`src/c${String(i).padStart(2, '0')}.ts`, `export const c${i} = '${text}'\n`]));

test('a solo add writes its vendor files in batches of 25, then package.json alone, and VENDOR.json alone and last', async () => {
  const payload = soloPayload('7.0.0', manySources(60));
  const make = soloMake(plainApp());
  await installSoloRelease(make.client, payload, { mode: 'add' });
  const batched = make.client.batchLog;
  const vendorOrder = [...payload.files.keys()].filter(path => path !== 'VENDOR.json').map(path => `${VENDOR_DIR}/${path}`);
  assert.deepEqual(batched.slice(0, 3).map(paths => paths.length), [25, 25, 10]);
  assert.deepEqual(batched.slice(0, 3).flat(), vendorOrder);
  // The app files in their own batch; package.json (a dependency file) and VENDOR.json never inside one.
  assert.deepEqual(batched.slice(3), [['src/main.tsx']]);
  assert.equal(batched.flat().includes('package.json'), false);
  assert.equal(batched.flat().includes(`${VENDOR_DIR}/VENDOR.json`), false);
  // The ordered write list is the one-file-at-a-time order: vendor files, app files, VENDOR.json last.
  assert.deepEqual(make.writes.slice(0, 60), vendorOrder);
  assert.deepEqual(make.writes.slice(60), ['src/main.tsx', 'package.json', `${VENDOR_DIR}/VENDOR.json`]);
  assert.equal(make.saves.length, 1);
});

test('a solo upgrade batches changed, added and removed vendor files together, deletes after the writes, and keeps VENDOR.json last', async () => {
  const older = soloPayload('7.0.0', manySources(40, 'one'));
  const next = { ...manySources(40, 'one'), ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/c${String(i).padStart(2, '0')}.ts`, `export const c${i} = 'two'\n`])),
    'src/added.ts': 'export const added = 1\n' };
  for (let i = 30; i < 40; i++) delete next[`src/c${i}.ts`];
  const newer = soloPayload('7.0.1', next);
  const installed = soloMake(plainApp());
  await installSoloRelease(installed.client, older, { mode: 'add' });
  const make = soloMake(new Map(installed.files));
  const result = await installSoloRelease(make.client, newer, { mode: 'upgrade' });
  assert.deepEqual([result.report.changed.length, result.report.added.length, result.report.removed.length], [12, 1, 10]);
  const wrote = [...newer.files.keys()].filter(path => path !== 'VENDOR.json' && older.files.get(path)?.toString() !== newer.files.get(path).toString())
    .map(path => `${VENDOR_DIR}/${path}`);
  const removed = result.report.removed.map(path => `${VENDOR_DIR}/${path}`);
  assert.deepEqual(make.client.batchLog.flat(), [...wrote, ...removed]);
  assert.deepEqual(make.client.batchLog.map(paths => paths.length), [23]);
  assert.deepEqual(make.writes, [...wrote, ...removed, `${VENDOR_DIR}/VENDOR.json`]);
  assert.deepEqual([...make.saves[0]].sort(), [...wrote, ...removed, `${VENDOR_DIR}/VENDOR.json`].sort());
  assert.equal(make.client.batchLog.flat().includes(`${VENDOR_DIR}/VENDOR.json`), false);
});

test('a solo upgrade whose batch stops reports the confirmed prefix, writes nothing after it, and never reaches VENDOR.json', async () => {
  const older = soloPayload('7.0.0', manySources(30, 'one'));
  const newer = soloPayload('7.0.1', manySources(30, 'two'));
  const installed = soloMake(plainApp());
  await installSoloRelease(installed.client, older, { mode: 'add' });
  const make = soloMake(new Map(installed.files));
  const write = make.client.writeDurable;
  make.client.writeDurable = async (path, ...rest) => {
    if (path === `${VENDOR_DIR}/src/c04.ts`) throw new Error('Make operation timed out.');
    return write(path, ...rest);
  };
  const error = await installSoloRelease(make.client, newer, { mode: 'upgrade' }).catch(cause => cause);
  assert.match(error.message, /timed out/);
  assert.deepEqual(error.completedWrites.map(item => item.path), Array.from({ length: 4 }, (_, i) => `${VENDOR_DIR}/src/c0${i}.ts`));
  assert.equal(make.writes.includes(`${VENDOR_DIR}/src/c05.ts`), false);
  assert.equal(make.writes.includes(`${VENDOR_DIR}/VENDOR.json`), false);
  assert.equal(make.saves.length, 0);
});

test('local edits to the vendor refuse a solo upgrade before the first batch', async () => {
  const older = soloPayload('7.0.0', manySources(30, 'one'));
  const newer = soloPayload('7.0.1', manySources(30, 'two'));
  const installed = soloMake(plainApp());
  await installSoloRelease(installed.client, older, { mode: 'add' });
  const files = new Map(installed.files);
  files.set(`${VENDOR_DIR}/src/c07.ts`, Buffer.from('edited by hand\n'));
  const make = soloMake(files, [], installed.files);
  await assert.rejects(installSoloRelease(make.client, newer, { mode: 'upgrade' }), /Local AtomicAUI edits refuse upgrade: changed src\/c07\.ts/);
  assert.deepEqual([make.writes, make.client.batchLog ?? []], [[], []]);
});

test('a release writes its files in batches of at most 25 in output order, with every sha256 precondition on its own file', async () => {
  // Incompressible text and small archive parts make one release span far more than 25 files.
  const bytes = new Map(Array.from({ length: 80 }, (_, i) => [`src/c${String(i).padStart(2, '0')}.ts`,
    Buffer.from(`export const c${i} = '${createHash('sha512').update(String(i)).digest('hex')}'\n`)]));
  const vendor = Buffer.from(JSON.stringify({ schema: 1, name: 'atomic-aui', files: [...bytes].map(([path, value]) => ({ path, bytes: value.length, sha256: hash(value) })) }));
  const contents = new Map([...bytes, ['VENDOR.json', vendor]]);
  const inventory = new Map([...contents].map(([path, value]) => [path, { path, bytes: value.length, sha256: hash(value) }]));
  const files = new Map([['package.json', KIT_PACKAGE]]);
  const state = { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingPaths: [], isLoading: false, error: false, pendingCount: 0 };
  const written = [], remoteBatches = [];
  const client = {
    fileKey: 'atomicaui-release-batches', projectMarker: async () => null,
    _driftState: async () => ({ state }),
    files: async () => [...files.keys()].map(path => ({ kind: 'file', path })),
    ...remoteReader(files, remoteBatches),
    inventoryVendor: async () => ({ inventory, contents, state }),
    writeDurableBatchConfirmed(items, options) { return batchThrough(this, items, options); },
    writeDurableConfirmed(...args) { return this.writeDurable(...args); },
    writeDurable: async (path, content, { expectedSha256, releaseAsset } = {}) => {
      assert.equal(expectedSha256 || null, files.has(path) ? hash(files.get(path)) : null);
      assert.equal(releaseAsset, true);
      written.push(path); files.set(path, Buffer.from(content)); return { changed: true };
    },
    saveVersion: async () => ({ versionNumber: 1, gitSha: 'a'.repeat(40) }),
    verifyFiles: async entries => ({ verification: 'remote-content-matched', files: entries }),
  };
  const result = await releaseAtomicaui(client, { requestedVersion: '7.0.0', partBase64Bytes: 256 });
  assert.ok(result.releasePaths > 50, `${result.releasePaths} release files`);
  assert.equal(result.releasePaths, written.length);
  assert.ok(client.batchLog.length >= 3);
  assert.ok(client.batchLog.every(paths => paths.length <= 25));
  assert.deepEqual(client.batchLog.slice(0, -1).map(paths => paths.length), client.batchLog.slice(0, -1).map(() => 25));
  assert.deepEqual(client.batchLog.flat(), written, 'the output order is kept');
});
