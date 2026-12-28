import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitBlobSha, gitTreeSha } from '../src/git-tree.js';
import { batchBarred } from '../src/make-batch.js';
import { MakeClient } from '../src/make-client.js';
import { DEPLOY_IGNORE, requireMakeReady, classify, defaultReadBlob, deployDir, deployAbort, deployApply, deployPlan, deployResume, deployVerify, driftProblems, entryPlaceholder, ignoreMatcher, ignorePatterns, planDigest, readReceipt } from '../src/make-deploy.js';
import { markerContent } from '../src/make-mode.js';
import { isMakeManaged, PROJECT_MARKER } from '../src/make-project.js';
import { defaultRun } from '../src/make-team.js';
import { listMakeFiles } from '../src/make-tree.js';
import { isUninventoried } from '../src/make-unread.js';
import { tagCommits, untaggedDeployNotice } from '../src/make-deploy-notices.js';
import { deployStatus } from '../src/make-deploy-status.js';

// Local git only: a bare "origin" stands in for GitHub, while gh, pnpm and the
// Make client are faked. Nothing here reaches Figma, GitHub or a registry.
const REPO = 'owner/proto';
const KEY = 'ExactKey';
const PKG = { name: 'app', private: true, scripts: { build: 'vite build' } };
const MARKER = markerContent(KEY, REPO);

const config = mkdtempSync(join(tmpdir(), 'figma-cli-deploy-git-'));
writeFileSync(join(config, 'gitconfig'), '[user]\n\tname = Test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: join(config, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
process.on('exit', () => rmSync(config, { recursive: true, force: true }));

const sha256 = value => createHash('sha256').update(value).digest('hex');
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'figma-cli-deploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const sh = (dir, ...args) => {
  const result = defaultRun('git', args, { cwd: dir });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const text = value => typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`;
function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) { rmSync(join(dir, path), { force: true }); continue; }
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), Buffer.isBuffer(content) ? content : text(content));
  }
}
function commit(dir, files, message = 'change') {
  write(dir, files);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', message);
  return sh(dir, 'rev-parse', 'HEAD');
}

const BASE = { 'package.json': PKG, 'pnpm-lock.yaml': 'lockfileVersion: 9.0\n', 'src/App.tsx': 'export const App = () => null;\n',
  'src/main.tsx': 'import { App } from "./App";\n', 'src/old.ts': 'export const old = 1;\n' };

// origin (bare), upstream (where "merged pull requests" land) and the
// deployer's clone of main.
function project(t, { files = BASE, marker = true } = {}) {
  const root = temp(t);
  const origin = join(root, 'origin.git');
  const upstream = join(root, 'upstream');
  const clone = join(root, 'clone');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'init', '-q', '-b', 'main', upstream);
  commit(upstream, { ...files, ...(marker ? { [PROJECT_MARKER]: MARKER } : {}) }, 'initial');
  sh(upstream, 'remote', 'add', 'origin', `file://${origin}`);
  sh(upstream, 'push', '-q', 'origin', 'main');
  sh(root, 'clone', '-q', `file://${origin}`, clone);
  const land = (changes, message = 'merged pull request') => {
    sh(upstream, 'pull', '-q', '--ff-only', 'origin', 'main');
    const sha = commit(upstream, changes, message);
    sh(upstream, 'push', '-q', 'origin', 'main');
    return sha;
  };
  const pull = () => sh(clone, 'pull', '-q', '--ff-only');
  const tags = () => sh(origin, 'tag', '-l', 'make-deploy/*').split('\n').filter(Boolean);
  const home = join(root, 'home');
  return { root, origin, upstream, clone, land, pull, tags, home };
}

// A lockfile that pnpm would write for this package.json.
const lockFor = pkg => `lockfileVersion: 9.0\n# resolved for ${sha256(Buffer.isBuffer(pkg) ? pkg : text(pkg)).slice(0, 12)}\n`;

// A stateful Make: saved and working files, the listed pending set (Make does
// not list dot-folder paths), versions, private backups and failure hooks.
// With `install` set, a write of package.json or the lockfile makes Make run
// its own install, which lands at the next call: it rewrites the lockfile as
// install(package.json) and, when that changes the pending list under a
// write, the write refuses as the real client does. As live, a version
// commits a root lockfile only when the client wrote it, not when Make's
// install did.
class FakeMake {
  constructor(files, { marker = true, uninventoried = false } = {}) {
    this.fileKey = KEY;
    // As live, the project inventory never reads .npmrc or design context.
    this.uninventoried = uninventoried;
    this.saved = new Map(Object.entries({ ...files, ...(marker ? { [PROJECT_MARKER]: MARKER } : {}) }).map(([p, c]) => [p, Buffer.isBuffer(c) ? c : Buffer.from(text(c))]));
    this.working = new Map(this.saved);
    this.version = 3;
    this.savedVersion = 'a'.repeat(40);
    this.calls = [];
    this.ui = { busy: false };
    this.hooks = {};
    this.hasBaseline = true;
    this.trackerError = false;
    this.head = this.savedVersion;
    this.sandbox = new Map(this.saved);
    this.generating = false;
    this.install = null;
    this.installing = false;
    this.clientWrote = new Set();
    this.parentsOf = new Map();
    this.entries = new Set();
  }
  // Make's own version list and chat, as make-comment-entry.js reads them.
  async commentEntryStatus() {
    this.calls.push(['comments']);
    return { state: this.entries.has(this.savedVersion) ? 'present' : 'missing', versionId: `id-${this.version}`, versionNumber: this.version, gitSha: this.savedVersion };
  }
  land() {
    if (!this.installing) return;
    this.installing = false;
    const result = typeof this.install === 'function' ? this.install(this.working.get('package.json')) : null;
    for (const [path, content] of Object.entries(result || {})) this.working.set(path, Buffer.from(text(content)));
  }
  installAfter(path) { if (this.install && ['package.json', 'pnpm-lock.yaml'].includes(path)) this.installing = true; }
  landUnder(what) {
    const before = JSON.stringify(this.pending());
    this.land();
    if (JSON.stringify(this.pending()) !== before) {
      const error = new Error(`Make version or pending files changed before the durable ${what}.`);
      error.code = 'MAKE_PENDING_CHANGED';
      throw error;
    }
  }
  async readDurable(path) {
    this.calls.push(['read', path]);
    return this.working.has(path) ? { exists: true, content: this.working.get(path).toString() } : { exists: false, content: null };
  }
  async readSaved(paths) {
    this.calls.push(['read-saved', ...paths]);
    return new Map(paths.map(path => [path, this.saved.has(path) ? this.saved.get(path).toString() : null]));
  }
  async idleState(paths) {
    this.calls.push(['idle']);
    if (this.installing) { this.land(); return { busy: true, offline: false, state: null, sha: {} }; }
    const sha = Object.fromEntries(paths.map(path => [path, this.working.has(path) ? sha256(this.working.get(path)) : null]));
    return { busy: false, offline: false, state: { mode: 'git', savedVersion: this.savedVersion, pendingPaths: this.pending(), isLoading: false,
      error: this.trackerError }, sha };
  }
  flat(files) { return new Map([...files].map(([path, bytes]) => [path, { mode: '100644', blob: gitBlobSha(bytes) }])); }
  tree(files) { return gitTreeSha([...this.flat(files)].map(([path, entry]) => ({ path, ...entry }))); }
  changed() {
    return [...new Set([...this.saved.keys(), ...this.working.keys()])]
      .filter(path => !(this.saved.has(path) && this.working.has(path) && this.saved.get(path).equals(this.working.get(path)))).sort();
  }
  // Like live Make, root lockfiles are never listed.
  pending() { return [...new Set([...(this.checkpointMode ? [...this.saved.keys()].filter(path => !this.sandbox.has(path)) : []),
    ...this.changed()])].filter(path => !path.split('/').some(part => part.startsWith('.')) &&
    !['pnpm-lock.yaml', 'package-lock.json'].includes(path)).sort(); }
  async inspect() { return { fileKey: KEY, ...this.ui }; }
  async settleCheckedStatus(status, options = {}) {
    (this.settleOptions ??= []).push(options);
    this.calls.push(['settle', [...status.persistence.pendingPaths]]);
    await this.hooks.settle?.(status);
    return status;
  }
  // Mirrors MakeClient.expandTree: a read-only expand-all, its own operation.
  async expandTree() {
    this.calls.push(['expand-tree']);
    await this.hooks.expandTree?.();
    return { entries: this.working.size, folders: 0 };
  }
  async projectMarker() { return this.working.get(PROJECT_MARKER) ?? null; }
  async projectStatus({ classifyText = false, savedInventory = false, savedProtected = () => false } = {}) {
    this.calls.push(['status']);
    const pendingPaths = this.pending();
    const missing = this.savedCommitMissing === true;
    const base = this.hasBaseline && !missing ? this.saved : this.sandbox;
    const served = this.uninventoried ? new Map([...this.working].filter(([path]) => !isUninventoried(path))) : this.working;
    return {
      persistence: { mode: 'git', hasBaseline: this.hasBaseline, savedVersion: this.hasBaseline || this.trackerError ? this.savedVersion : null,
        pendingCount: pendingPaths.length, pendingPaths, isLoading: false, error: this.trackerError },
      history: { generationInProgress: this.generating, latest: { versionNumber: this.version, gitSha: this.savedVersion } },
      head: this.head, headRef: 'ref: refs/heads/main',
      ...(this.checkpointSource ? { checkpoint: { activeRef: 'refs/heads/main', sourceCommit: this.checkpointSource } } : {}),
      treeSource: this.hasBaseline && !missing ? 'saved-version' : 'sandbox-head', savedMissing: missing,
      makeFlat: this.flat(base), headFlat: this.flat(this.sandbox), workingFlat: this.flat(served),
      makeTree: this.tree(base), workingTree: this.tree(served),
      workingSha256: new Map([...served].map(([path, bytes]) => [path, sha256(bytes)])),
      ...(savedInventory ? {
        savedSha256: new Map(missing ? [] : [...this.saved].filter(([path]) => !savedProtected(path)).map(([path, bytes]) => [path, sha256(bytes)])),
        savedBlobs: new Map(missing ? [] : [...this.saved].filter(([path]) => savedProtected(path)).map(([path, bytes]) => [path, gitBlobSha(bytes)])),
      } : {}),
      ...(classifyText ? { workingText: new Map([...served].map(([path, bytes]) => {
        let text = true;
        try { text = bytes.length <= 2 * 1024 * 1024 && !new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\0'); }
        catch { text = false; }
        return [path, text];
      })) } : {}),
      markerBytes: this.working.get(PROJECT_MARKER) ?? null, isLfs: () => false,
    };
  }
  backup(path, bytes, backupDir) {
    const dir = join(backupDir, `make-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'original.txt'), bytes);
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ fileKey: KEY, path, sha256: sha256(bytes) }));
    return join(dir, 'original.txt');
  }
  // figma-cli's own absence guard for a new file, over the working copy as
  // Make renders it: a folder with no file left below it is gone.
  async requireAncestor(path, baseFolders) {
    const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
    client._sourceTree = async () => [...this.working.keys()].flatMap(file => file.split('/').map((_, index, parts) =>
      ({ kind: index === parts.length - 1 ? 'file' : 'folder', path: parts.slice(0, index + 1).join('/') })));
    client._durable = async ({ path: target }) => ({ exists: this.working.has(target) });
    await client._requireListableAncestor(path, Date.now() + 1000, baseFolders);
  }
  async writeDurable(path, content, { expectedSha256, backupDir, rewrite = false, baseFolders } = {}) {
    this.calls.push(['write', path]);
    (this.expectations ??= []).push([path, expectedSha256]);
    this.hooks.beforeWrite?.(path);
    this.landUnder('write');
    const current = this.working.get(path);
    if ((current != null) !== (expectedSha256 != null)) throw new Error('Expected SHA-256 is required for an existing file and forbidden for a new file.');
    if (current && sha256(current) !== expectedSha256) throw new Error('Make source changed; SHA-256 does not match.');
    if (!current) await this.requireAncestor(path, baseFolders);
    if (current && current.equals(Buffer.from(content)) && !rewrite) return { path, changed: false, backupPath: null };
    const backupPath = current ? this.backup(path, current, backupDir) : null;
    this.working.set(path, Buffer.from(content));
    this.clientWrote.add(path);
    this.installAfter(path);
    await this.hooks.afterWrite?.(path);
    return { path, changed: true, backupPath };
  }
  // Mirrors MakeClient.writeDurableConfirmed: an uncertain write is confirmed only when a fresh read
  // of the working copy equals the target bytes.
  async writeDurableConfirmed(path, content, options) {
    try { return await this.writeDurable(path, content, options); }
    catch (error) {
      if (!error.uncertainWrite) throw error;
      if (this.hooks.readBack === 'fails') {
        error.message += ' The read-back after it also failed: Make operation timed out.';
        throw error;
      }
      const current = this.working.get(path);
      if (current && current.equals(Buffer.from(content))) {
        return { path, changed: true, backupPath: error.backupPath ?? null, uncertainCause: error.uncertainWrite.cause,
          verification: 'vfs-sandbox-matched-after-uncertain-write' };
      }
      throw error;
    }
  }
  async deleteDurable(path, { expectedSha256, backupDir } = {}) {
    this.calls.push(['delete', path]);
    this.hooks.beforeWrite?.(path);
    this.landUnder('delete');
    const current = this.working.get(path);
    if (!current || sha256(current) !== expectedSha256) throw new Error('Make source is missing or changed; delete refused.');
    const backupPath = this.backup(path, current, backupDir);
    this.working.delete(path);
    this.clientWrote.add(path);
    return { path, backupPath };
  }
  // Mirrors MakeClient.writeDurableBatch: every precondition and backup before the first write, then the
  // files strictly in order. A failure after the first write carries what was written and the file in flight;
  // nothing is written again. As the real client's errors do, a failure of the write loop or of the read-back
  // after it carries batchTracker; a page refusal (hooks.refuseAt) and a cleanup failure do not.
  async writeDurableBatch(items, { backupDir, baseFolders } = {}) {
    for (const item of items) {
      if (batchBarred(item.path)) throw new Error(`Make batch never holds ${item.path}: dependency files and VENDOR.json are written one at a time.`);
    }
    this.calls.push(['batch', items.map(item => item.path)]);
    this.landUnder('write');
    for (const item of items) {
      const current = this.working.get(item.path);
      if (item.delete) {
        if (!current || sha256(current) !== item.expectedSha256) throw new Error(`Make source is missing or changed; delete refused: ${item.path}.`);
        continue;
      }
      if ((current != null) !== (item.expectedSha256 != null)) throw new Error(`Expected SHA-256 is required for an existing file and forbidden for a new file: ${item.path}.`);
      if (current && sha256(current) !== item.expectedSha256) throw new Error(`Make source changed; SHA-256 does not match: ${item.path}.`);
      if (!current) await this.requireAncestor(item.path, baseFolders);
    }
    const backups = new Map(items.filter(item => this.working.has(item.path)
      && (item.delete || !this.working.get(item.path).equals(Buffer.from(item.content)))).map(item => [item.path, this.backup(item.path, this.working.get(item.path), backupDir)]));
    const results = [];
    for (const item of items) {
      const current = this.working.get(item.path);
      if (!item.delete && current && current.equals(Buffer.from(item.content))) { results.push({ path: item.path, changed: false, backupPath: null }); continue; }
      const written = () => results.filter(result => result.changed).map(result => ({ ...result }));
      if (this.hooks.refuseAt === item.path) {
        throw Object.assign(new Error(`Make refused the batch write at ${item.path}: Make source changed at ${item.path}. ${written().length} of ${items.length} file(s) were written before it.`),
          { batchWritesStarted: true, completedWrites: written(), uncertainWrites: [] });
      }
      this.calls.push([item.delete ? 'delete' : 'write', item.path]);
      try {
        await this.hooks.beforeWrite?.(item.path);
        if (item.delete) this.working.delete(item.path); else this.working.set(item.path, Buffer.from(item.content));
        this.clientWrote.add(item.path);
        if (!item.delete) await this.hooks.afterWrite?.(item.path);
      } catch (cause) {
        const error = new Error(`Make durable batch write outcome is uncertain: ${cause.message}. Inspect before retrying.`);
        error.batchWritesStarted = true;
        error.completedWrites = written();
        error.uncertainWrites = [{ path: item.path, backupPath: backups.get(item.path) ?? null }];
        error.batchTracker = { expectedPaths: [...written().map(result => result.path), item.path] };
        throw error;
      }
      results.push({ path: item.path, changed: true, backupPath: backups.get(item.path) ?? null });
    }
    // The read-back after the writes fails (hooks.afterBatch returns its cause). With time left the real client
    // reads every written file back itself: all in completedWrites, none uncertain. A read-back that timed out
    // (the cause carries the last views as `observed`) confirms nothing inside the operation.
    const cause = this.hooks.afterBatch?.(results);
    if (cause) {
      const written = results.filter(result => result.changed).map(result => ({ ...result }));
      throw Object.assign(new Error(`Make durable batch write outcome is uncertain: ${cause.message}. Inspect before retrying.`),
        { batchWritesStarted: true, completedWrites: cause.observed ? [] : written, uncertainWrites: cause.observed ? written : [],
          batchTracker: { expectedPaths: written.map(result => result.path) }, ...(cause.observed ? { observed: cause.observed } : {}) });
    }
    if (this.hooks.cleanupFailure) {
      // _operation replaces a complete batch's result with this error; the client attaches what was written.
      throw Object.assign(new Error('Make operation completed. Temporary Make focus emulation could not be disabled: connection lost'),
        { batchWritesStarted: true, completedWrites: results.filter(result => result.changed).map(result => ({ ...result })), uncertainWrites: [] });
    }
    return results;
  }
  // Mirrors MakeClient.confirmDurableBatch: one read-only look at each file's working copy against its target;
  // the tracker it is given is the one it settles.
  async confirmDurableBatch(items, { tracker } = {}) {
    this.calls.push(['confirm', items.map(item => item.path)]);
    (this.confirmTrackers ??= []).push(tracker);
    if (this.hooks.readBack === 'fails') throw new Error('Make operation timed out.');
    return items.map(item => {
      const current = this.working.get(item.path);
      const confirmed = item.delete ? !current : !!current && current.equals(Buffer.from(item.content));
      return { path: item.path, vfs: confirmed ? 'matched' : 'different', sandbox: confirmed ? 'matched' : 'different', confirmed };
    });
  }
  commitVersion() {
    const sourceHead = this.head;
    const sourceTree = new Map(this.sandbox);
    const saved = new Map(this.working);
    for (const path of ['pnpm-lock.yaml', 'package-lock.json']) {
      if (this.clientWrote.has(path)) continue;
      if (this.saved.has(path)) saved.set(path, this.saved.get(path)); else saved.delete(path);
    }
    this.saved = saved;
    this.clientWrote.clear();
    this.version += 1;
    const parent = this.savedVersion;
    this.savedVersion = sha256(`v${this.version}`).slice(0, 40);
    this.parentsOf.set(this.savedVersion, [parent]);
    this.head = this.savedVersion;
    this.sandbox = new Map(this.saved);
    if (this.checkpointMode) {
      this.head = sourceHead;
      this.sandbox = sourceTree;
      this.checkpointSource = sourceHead;
    }
    this.hasBaseline = true;
    this.trackerError = false;
    this.savedCommitMissing = false;
    return { versionId: `id-${this.version}`, versionNumber: this.version, gitSha: this.savedVersion, tree: this.tree(this.saved) };
  }
  async saveCheckedVersion(title, expectedPaths, { listed, overrideMake, ...rest } = {}) {
    (this.saveOptions ??= []).push({ listed, overrideMake, ...rest });
    this.calls.push(['save', title, [...expectedPaths].sort()]);
    assert.equal(listed, true);
    const savedAdds = this.checkpointMode ? new Set([...this.saved.keys()].filter(path => !this.sandbox.has(path) &&
      this.saved.get(path)?.equals(this.working.get(path)))) : new Set();
    const others = this.pending().filter(path => !savedAdds.has(path) && !(overrideMake ? overrideMake.expectedDiff : expectedPaths).includes(path));
    if (others.length) throw new Error(`Make lists other pending changes ${JSON.stringify(others)}`);
    if (overrideMake) {
      assert.equal(overrideMake.savedVersion, this.savedVersion);
      assert.equal(overrideMake.head, this.head);
      const actual = [...new Set([...this.sandbox.keys(), ...this.working.keys()])]
        .filter(path => !this.sandbox.has(path) || !this.working.has(path) || !this.sandbox.get(path).equals(this.working.get(path))).sort();
      assert.deepEqual(actual, overrideMake.expectedDiff);
      // The real client's own content check, over this fake's working copy.
      const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
      client._operation = fn => fn(Date.now() + 1000);
      client._durable = async ({ path }) => ({ exists: this.working.has(path), content: this.working.get(path)?.toString() ?? null });
      await client._requirePlannedContent({ workingSha256: new Map([...this.working].filter(([path]) => !this.uninventoried || !isUninventoried(path))
        .map(([path, bytes]) => [path, sha256(bytes)])) }, rest.plannedContent);
    } else assert.deepEqual(this.changed().filter(path => !(rest.makeManaged && isMakeManaged(path))), [...expectedPaths].sort());
    if (this.hooks.save === 'refused') throw new Error('Make version or pending file set changed before createVersion.');
    if (this.hooks.save === 'uncertain-no-save') {
      const error = new Error('Make version outcome is uncertain.');
      error.createVersionCalled = true;
      throw error;
    }
    if (this.hooks.save === 'uncertain') {
      this.commitVersion();
      const error = new Error('Make version outcome is uncertain: socket closed. Inspect versions before retrying.');
      error.createVersionCalled = true;
      throw error;
    }
    const version = this.commitVersion();
    if (this.hooks.save === 'tracker-not-recovered') {
      this.hasBaseline = false;
      this.trackerError = true;
      const error = new Error('Make version was created but the tracker did not recover.');
      error.version = { ...version };
      throw error;
    }
    if (this.hooks.save === 'unconfirmed') {
      const error = new Error(`Make version ${version.versionNumber} was created but its baseline was not verified. Do not retry the save.`);
      error.version = { ...version, previousGitSha: null };
      throw error;
    }
    if (!this.hooks.noEntry) this.entries.add(this.savedVersion);
    const commentEntry = { state: this.hooks.noEntry ? 'missing' : 'present', versionId: version.versionId, versionNumber: version.versionNumber, gitSha: version.gitSha };
    return { ...version, title, commentEntry, verification: 'saved-version-clean-baseline; saved-tree-matched' };
  }
  async reloadPage() {
    this.calls.push(['reload']);
    this.working = new Map(this.saved);
    return { reloaded: true };
  }
  async versionParents(sha) {
    this.calls.push(['parents', sha]);
    return this.parentsOf.get(sha) ?? [];
  }
  async probeFilesystemReady() {
    this.calls.push(['probe-filesystem']);
    if (this.hooks.probeAlwaysFails || this.hooks.probeFailures > 0) {
      if (this.hooks.probeFailures > 0) this.hooks.probeFailures--;
      throw new Error('Make filesystem request timed out');
    }
  }
  get writes() { return this.calls.filter(([kind]) => ['write', 'delete', 'save'].includes(kind)); }
}

// gh: permission, login, and which commits came from merged pull requests.
function fakeGh({ permission = 'admin', login = 'octo', reviewed = () => true, down = false } = {}) {
  const calls = [];
  const gh = async args => {
    calls.push(args);
    if (down) throw new Error('gh api failed: HTTP 401');
    if (args[0] === 'user') return { login };
    if (args[0] === `repos/${REPO}`) return { permissions: { admin: permission === 'admin', push: ['admin', 'write'].includes(permission), pull: true } };
    const pulls = /^repos\/owner\/proto\/commits\/([a-f0-9]{40})\/pulls$/.exec(args[0]);
    if (pulls) return reviewed(pulls[1]) ? [{ merged_at: '2026-10-15T00:00:00Z', base: { ref: 'main' }, html_url: 'https://github.com/owner/proto/pull/7' }] : [];
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, calls };
}

// pnpm is faked; git is real. Never pushes a branch, only deploy tags.
function fakeRun({ build = 0, onBuild, onTagPush, originUrl = 'https://github.com/owner/proto.git' } = {}) {
  const calls = [];
  const run = (command, args, options = {}) => {
    calls.push({ command, args });
    // origin is a local bare repo; report the GitHub URL it stands in for.
    if (command === 'git' && args.join(' ') === 'remote get-url origin') return { status: 0, stdout: `${originUrl}\n`, stderr: '' };
    if (command === 'git' && args[0] === 'push') {
      assert.ok(args.every(arg => !/refs\/heads\//.test(arg) && arg !== 'main' && !arg.startsWith('-f') && arg !== '--force'), `pushed more than a tag: ${args.join(' ')}`);
      onTagPush?.(args);
    }
    if (command === 'pnpm') {
      if (args[0] === 'run' && args[1] === 'build') {
        onBuild?.(options.cwd);
        return { status: build, stdout: build ? 'error TS2304: Cannot find name\n' : 'built\n', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    return defaultRun(command, args, options);
  };
  return { run, calls };
}

function setup(t, { files = BASE, marker = true, makeFiles, make: makeOptions, gh: ghOptions, run: runOptions, install } = {}) {
  const p = project(t, { files, marker });
  const make = new FakeMake(makeFiles ?? files, makeOptions);
  const gh = fakeGh(ghOptions);
  const run = fakeRun(runOptions);
  const deps = { run: run.run, gh: gh.gh, home: p.home, install: install ?? (() => {}), now: () => new Date('2026-10-15T01:02:03.000Z'), progress: () => {},
    settle: { quietMs: 0, pollMs: 0, timeoutMs: 5000 }, sleep: async () => {} };
  return { p, make, gh, run, deps, opts: { dir: p.clone } };
}

const refuses = async (promise, code, pattern) => {
  await assert.rejects(promise, error => {
    assert.equal(error.code, code, error.message);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
};

// A merged change on main, pulled into the clone; the deploy target.
function landChange(s, changes = { 'src/App.tsx': 'export const App = () => "v2";\n', 'src/old.ts': null, 'src/Card.tsx': 'export const Card = 1;\n' }) {
  const sha = s.p.land(changes);
  s.p.pull();
  return sha;
}

// A compact fake rendered tree. The first folder expansion after a write sees
// Make's stale guarded snapshot, then the next traversal sees the new rows.
function writtenTree(paths, { refuseFirstExpand = false } = {}) {
  const roots = [];
  for (const path of paths) {
    if (path.startsWith('.') || ['pnpm-lock.yaml', 'package-lock.json'].includes(path)) continue;
    let children = roots;
    for (const [index, name] of path.split('/').entries()) {
      let node = children.find(item => item.name === name);
      if (!node) { node = { name, kind: index === path.split('/').length - 1 ? 'file' : 'folder', children: [] }; children.push(node); }
      children = node.children;
    }
  }
  const expanded = new Set();
  let refused = false;
  const flatten = (nodes = roots, prefix = '', level = 1) => nodes.flatMap(node => {
    const path = prefix ? `${prefix}/${node.name}` : node.name;
    return [{ node, path, level }, ...(node.kind === 'folder' && expanded.has(path) ? flatten(node.children, path, level + 1) : [])];
  });
  return {
    async evaluate(expression) {
      const action = JSON.parse(expression.match(/\)\((\{[\s\S]*\})\)$/)[1]);
      if (action.type === 'expand') {
        if (refuseFirstExpand && !refused) {
          refused = true;
          throw new Error('Make file tree changed before the requested action. Run the command again.');
        }
        const hit = flatten().find((item, index) => index * 32 === action.row.top && item.node.name === action.row.name);
        assert.ok(hit, 'folder action targets a rendered row');
        expanded.add(hit.path);
      }
      const visible = flatten();
      return { contentHeight: visible.length * 32, scrollTop: 0, clientHeight: 100000,
        rows: visible.map(({ node, level }, index) => ({ name: node.name, kind: node.kind, level,
          top: index * 32, height: 32, expanded: node.kind === 'folder' ? expanded.has(visible[index].path) : null,
          selected: false })) };
    },
  };
}

const DEEP_PATH = 'src/vendor/atomic-aui/lib/datepicker/use-recipe.ts';
function checkUnopenedReadback(make) {
  const client = new MakeClient({ transport: { close() {} }, timeoutMs: 2000 });
  client.fileKey = KEY;
  client._durable = async ({ path }) => ({ exists: make.working.has(path), content: make.working.get(path)?.toString() });
  client._fileBridge = async () => ({ dispose: async () => {} });
  client._bridgeRead = async (_bridge, path) => ({ content: make.working.get(path).toString() });
  client._sourceTree = async () => [{ kind: 'file', path: DEEP_PATH }];
  client._select = client._read = async () => { throw new Error('a deploy write must not select a file'); };
  client._editor = async () => ({ editorCount: 0 });
  make.hooks.afterWrite = async path => {
    if (path === DEEP_PATH) make.deepReadback = await client._durableAgreement(path, make.working.get(path).toString(), Date.now() + 1000);
  };
}

describe('make deploy unopened deep-file read-back', () => {
  it('reports one progress line per completed planned write and stage changes', async t => {
    const s = setup(t);
    landChange(s);
    const lines = [];
    const plan = await deployPlan(s.make, s.opts, s.deps);
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, { ...s.deps, progress: line => lines.push(line) });
    const writes = lines.filter(line => /^\d+\/\d+ /.test(line));
    assert.equal(writes.length, plan.files.length);
    assert.ok(writes.every((line, index) => line.startsWith(`${index + 1}/${plan.files.length} `)));
    assert.match(lines[0], /^plan checked; writing 0\//);
    assert.ok(lines.includes('saving'));
    assert.ok(lines.includes('deployed'));
  });
  it('expands the tree once, as its own step, before the first write', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'updated\n', 'src/New.tsx': 'new\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const lines = [];
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, { ...s.deps, progress: line => lines.push(line) });
    const kinds = s.make.calls.map(([kind]) => kind);
    assert.equal(kinds.filter(kind => kind === 'expand-tree').length, 1);
    assert.ok(kinds.indexOf('expand-tree') < kinds.indexOf('write'));
    assert.ok(lines.includes('expanding the Make file tree'));
    assert.deepEqual(Object.keys(readReceipt(applied.receiptPath).expandTree), ['entries', 'folders']);
  });

  it('stops before any write when the expand-all fails', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'updated\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.expandTree = () => { throw new Error('Timed out while reading the Make file tree.'); };
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    assert.match(error.message, /Could not expand the Make file tree before writing: Timed out/);
    assert.deepEqual(s.make.writes, []);
  });

  it('applies and saves a deep file with three matching views', async t => {
    const s = setup(t, { files: { ...BASE, [DEEP_PATH]: 'old\n' } });
    landChange(s, { [DEEP_PATH]: 'new\n' });
    checkUnopenedReadback(s.make);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(s.make.deepReadback, 'tree-vfs-sandbox-matched');
    assert.equal(applied.stage, 'deployed');
    assert.equal(s.make.saved.get(DEEP_PATH).toString(), 'new\n');
  });

  it('resumes across a deep file after an earlier write failed', async t => {
    const s = setup(t, { files: { ...BASE, [DEEP_PATH]: 'old\n' } });
    landChange(s, { 'src/App.tsx': 'updated\n', [DEEP_PATH]: 'new\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === DEEP_PATH) throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_WRITE_FAILED';
    });
    s.make.hooks.beforeWrite = null;
    checkUnopenedReadback(s.make);
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(s.make.deepReadback, 'tree-vfs-sandbox-matched');
    assert.equal(resumed.stage, 'deployed');
    assert.equal(s.make.saved.get(DEEP_PATH).toString(), 'new\n');
  });

  it('resumes with a written file Make never lists only when its content hash equals the plan', async t => {
    const s = setup(t);
    landChange(s, { 'src/Board.tsx': 'updated\n', 'src/Card.tsx': 'export const Card = 1;\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.afterWrite = path => { if (path === 'src/Board.tsx') throw new Error('Make operation timed out.'); };
    s.make.hooks.readBack = 'fails'; // Make stays unreachable, so the batch's follow-up read cannot confirm the file either
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    s.make.hooks.afterWrite = null;
    s.make.hooks.readBack = null;
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
    assert.equal(resumed.stage, 'deployed');
    const receipt = readReceipt(error.receiptPath);
    const afterSha = path => receipt.plan.files.find(file => file.path === path).afterSha256;
    // Resume hands the client the planned hash of every file already at main's content, nothing else.
    const verified = s.make.settleOptions.find(options => options.verifiedContent?.size).verifiedContent;
    assert.equal(verified.get('src/Board.tsx'), afterSha('src/Board.tsx'));
    assert.equal(verified.has('src/Card.tsx'), false);
    // The save also names only paths this resume confirmed by hash.
    assert.equal(receipt.completedWrites.some(write => write.path === 'src/Board.tsx' && write.confirmedOnResume), true);
  });

  describe('uncertain in-flight write that landed', () => {
    // Leaves App.tsx at main's content with only an uncertain write recorded, like a write whose reply never came.
    async function interrupted(t, { extraUncertain = false } = {}) {
      const s = setup(t);
      landChange(s, { 'src/Board.tsx': 'updated\n', 'src/Card.tsx': 'export const Card = 1;\n' });
      const plan = await deployPlan(s.make, s.opts, s.deps);
      s.make.hooks.afterWrite = path => { if (path === 'src/Board.tsx') throw new Error('Make operation timed out.'); };
      s.make.hooks.readBack = 'fails'; // Make stays unreachable, so the batch's follow-up read cannot confirm the file either
      const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
      s.make.hooks.afterWrite = null;
      s.make.hooks.readBack = null;
      const receipt = readReceipt(error.receiptPath);
      const paths = extraUncertain ? ['src/Board.tsx', 'src/Card.tsx'] : ['src/Board.tsx'];
      receipt.completedWrites = paths.map(path => ({ path, op: 'update', backupPath: null, uncertain: true }));
      writeFileSync(error.receiptPath, JSON.stringify(receipt));
      return { s, receiptPath: error.receiptPath };
    }
    const landedOf = s => (s.make.settleOptions ?? []).map(options => options.landedContent).filter(map => map?.size);

    it('counts the single uncertain write as written when its hash equals the plan', async t => {
      const { s, receiptPath } = await interrupted(t);
      const afterSha = readReceipt(receiptPath).plan.files.find(file => file.path === 'src/Board.tsx').afterSha256;
      await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
      assert.equal(landedOf(s)[0].get('src/Board.tsx'), afterSha);
      assert.equal(landedOf(s)[0].size, 1);
    });

    it('does not accept it when the content hash differs', async t => {
      const { s, receiptPath } = await interrupted(t);
      s.make.working.set('src/Board.tsx', Buffer.from('something else\n'));
      await deployResume(s.make, { ...s.opts, receiptPath }, s.deps).catch(() => {});
      assert.equal(landedOf(s).length, 0);
    });

    it('does not accept it when the path is not the uncertain write', async t => {
      const { s, receiptPath } = await interrupted(t);
      const receipt = readReceipt(receiptPath);
      receipt.completedWrites = [];
      writeFileSync(receiptPath, JSON.stringify(receipt));
      await deployResume(s.make, { ...s.opts, receiptPath }, s.deps).catch(() => {});
      assert.equal(landedOf(s).length, 0);
    });

    it('does not accept two uncertain writes', async t => {
      const { s, receiptPath } = await interrupted(t, { extraUncertain: true });
      s.make.working.set('src/Card.tsx', Buffer.from('export const Card = 1;\n'));
      await deployResume(s.make, { ...s.opts, receiptPath }, s.deps).catch(() => {});
      assert.equal(landedOf(s).length, 0);
    });
  });

  describe('write whose outcome is uncertain at the write step', () => {
    const TREE_CHANGED = 'Make durable write outcome is uncertain: Make file tree changed before the requested action. Run the command again.. Inspect before retrying.';
    const uncertain = () => Object.assign(new Error(TREE_CHANGED), { uncertainWrite: { cause: 'Make file tree changed before the requested action.' } });
    async function planned(t) {
      const s = setup(t);
      landChange(s, { 'src/Board.tsx': 'updated\n', 'src/Card.tsx': 'export const Card = 1;\n' });
      const plan = await deployPlan(s.make, s.opts, s.deps);
      return { s, plan };
    }

    it('counts the file as written when Make now holds main\'s exact content, and writes the file the batch never reached', async t => {
      const { s, plan } = await planned(t);
      // Make's reply says the tree changed, but the bytes landed (the RWS stop on tokens/generated files).
      let failed = false;
      s.make.hooks.afterWrite = path => { if (path === 'src/Board.tsx' && !failed) { failed = true; throw uncertain(); } };
      const result = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
      assert.equal(result.stage, 'deployed');
      // One fresh read-only confirmation, then the unreached file in a batch of its own; nothing is written twice.
      assert.deepEqual(s.make.calls.filter(call => call[0] === 'write').map(call => call[1]), ['src/Board.tsx', 'src/Card.tsx']);
      assert.deepEqual(s.make.calls.filter(call => call[0] === 'confirm'), [['confirm', ['src/Board.tsx']]]);
      assert.equal(s.make.saved.get('src/Card.tsx').toString(), 'export const Card = 1;\n');
      const receipt = readReceipt(result.receiptPath);
      const entry = receipt.completedWrites.find(write => write.path === 'src/Board.tsx');
      assert.equal(entry.afterUncertain, true);
      assert.notEqual(entry.uncertain, true);
      assert.equal(receipt.completedWrites.some(write => write.uncertain), false);
    });

    it('goes on when the read-back after the writes fails with time left and every written file holds main\'s content: one confirmation settles the tracker', async t => {
      const { s, plan } = await planned(t);
      // Make's tree scan after the batch says the tree changed, but every file landed and the client read each one back.
      let failed = false;
      s.make.hooks.afterBatch = () => (failed ? null : (failed = true, new Error('Make file tree changed before the requested action. Run the command again.')));
      const result = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
      assert.equal(result.stage, 'deployed');
      assert.deepEqual(s.make.calls.filter(call => call[0] === 'write').map(call => call[1]), ['src/Board.tsx', 'src/Card.tsx'], 'nothing is written twice');
      assert.deepEqual(s.make.calls.filter(call => call[0] === 'confirm'), [['confirm', ['src/Board.tsx', 'src/Card.tsx']]]);
      assert.deepEqual(s.make.confirmTrackers, [{ expectedPaths: ['src/Board.tsx', 'src/Card.tsx'] }], 'the confirmation settles the failed batch\'s tracker');
      assert.equal(s.make.saved.get('src/Board.tsx').toString(), 'updated\n');
      assert.equal(s.make.saved.get('src/Card.tsx').toString(), 'export const Card = 1;\n');
      const receipt = readReceipt(result.receiptPath);
      assert.deepEqual(receipt.completedWrites.map(write => [write.path, write.uncertain === true]), [['src/Board.tsx', false], ['src/Card.tsx', false]]);
    });

    it('stops when the files read back inside the operation no longer hold main\'s content at the confirmation', async t => {
      const { s, plan } = await planned(t);
      s.make.hooks.afterBatch = () => {
        s.make.working.set('src/Card.tsx', Buffer.from('a generated rewrite\n'));
        return new Error('Make file tree changed before the requested action. Run the command again.');
      };
      const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
      assert.match(error.message, /Read-back after it: src\/Card\.tsx client VFS different/);
      assert.equal(s.make.calls.some(call => call[0] === 'save'), false);
    });

    for (const [name, view] of [
      ['Make\'s editor differ from a written file', { path: 'src/Board.tsx', ok: false, vfs: 'matched', sandbox: 'matched', tree: 'present', editor: 'different' }],
      ['the file tree not show a new file', { path: 'src/Card.tsx', ok: false, vfs: 'matched', sandbox: 'matched', tree: 'absent' }],
    ]) {
      it(`does not confirm a batch whose timed-out read-back last saw ${name}: it stops with the files uncertain, and a resume completes`, async t => {
        const { s, plan } = await planned(t);
        const observed = [{ path: 'src/Board.tsx', ok: true, vfs: 'matched', sandbox: 'matched', tree: 'present' },
          { path: 'src/Card.tsx', ok: true, vfs: 'matched', sandbox: 'matched', tree: 'present' }].map(seen => (seen.path === view.path ? view : seen));
        s.make.hooks.afterBatch = () => Object.assign(new Error(`Make read-back for ${view.path} timed out before every view agreed`), { observed });
        const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
        assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
        // Both files hold main's bytes in the working copy, so a read-back would have confirmed them: it must not run.
        assert.equal(s.make.working.get('src/Card.tsx').toString(), 'export const Card = 1;\n');
        assert.deepEqual(s.make.calls.filter(call => call[0] === 'confirm'), []);
        assert.equal(s.make.calls.some(call => call[0] === 'save'), false);
        const stopped = readReceipt(error.receiptPath);
        assert.deepEqual(stopped.completedWrites.map(write => [write.path, write.uncertain === true]), [['src/Board.tsx', true], ['src/Card.tsx', true]]);
        s.make.hooks.afterBatch = null;
        const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
        assert.equal(resumed.stage, 'deployed');
      });
    }

    it('confirms a batch whose timed-out read-back last saw only a lagging sandbox copy, as for one file', async t => {
      const { s, plan } = await planned(t);
      let failed = false;
      const observed = [{ path: 'src/Board.tsx', ok: false, vfs: 'matched', sandbox: 'different', tree: 'present' },
        { path: 'src/Card.tsx', ok: true, vfs: 'matched', sandbox: 'matched', tree: 'present' }];
      s.make.hooks.afterBatch = () => (failed ? null : (failed = true, Object.assign(new Error('Make read-back for src/Board.tsx timed out before every view agreed'), { observed })));
      const result = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
      assert.equal(result.stage, 'deployed');
      assert.deepEqual(s.make.calls.filter(call => call[0] === 'confirm'), [['confirm', ['src/Board.tsx', 'src/Card.tsx']]]);
      const receipt = readReceipt(result.receiptPath);
      assert.deepEqual(receipt.completedWrites.map(write => [write.path, write.afterUncertain === true, write.uncertain === true]),
        [['src/Board.tsx', true, false], ['src/Card.tsx', true, false]]);
    });

    it('stops at a page refusal without a confirmation: the files written before it stay confirmed, the refused file is not written', async t => {
      const { s, plan } = await planned(t);
      s.make.hooks.refuseAt = 'src/Card.tsx';
      const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
      assert.match(error.message, /Make refused the batch write at src\/Card\.tsx/);
      assert.deepEqual(s.make.calls.filter(call => call[0] === 'confirm'), []);
      assert.equal(s.make.working.has('src/Card.tsx'), false);
      assert.deepEqual(readReceipt(error.receiptPath).completedWrites.map(write => [write.path, write.uncertain === true]), [['src/Board.tsx', false]]);
    });

    it('carries a batch that fully landed through a cleanup failure: every file confirmed in the receipt, none lost, and the deploy stops', async t => {
      const { s, plan } = await planned(t);
      s.make.hooks.cleanupFailure = true;
      const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
      assert.match(error.message, /focus emulation could not be disabled/);
      assert.deepEqual(s.make.calls.filter(call => call[0] === 'confirm'), []);
      const stopped = readReceipt(error.receiptPath);
      assert.deepEqual(stopped.completedWrites.map(write => [write.path, write.uncertain === true]), [['src/Board.tsx', false], ['src/Card.tsx', false]]);
      s.make.hooks.cleanupFailure = false;
      const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
      assert.equal(resumed.stage, 'deployed');
    });

    it('stops as before when Make holds other content than the plan', async t => {
      const { s, plan } = await planned(t);
      s.make.hooks.afterWrite = path => {
        if (path === 'src/Board.tsx') { s.make.working.set(path, Buffer.from('a generated rewrite\n')); throw uncertain(); }
      };
      const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
      assert.match(error.message, /Make durable batch write outcome is uncertain/);
      assert.match(error.message, /Read-back after it: src\/Board\.tsx client VFS different/);
      assert.match(error.message, /--resume/);
      assert.equal(s.make.calls.some(call => call[0] === 'write' && call[1] === 'src/Card.tsx'), false);
      const receipt = readReceipt(error.receiptPath);
      assert.equal(receipt.outcome, 'uncertain');
      assert.equal(receipt.completedWrites.some(write => write.path === 'src/Board.tsx' && !write.uncertain), false);
    });

    it('stops as before when the file cannot be read back, leaves it uncertain, and a resume counts it by its content hash', async t => {
      const { s, plan } = await planned(t);
      s.make.hooks.afterWrite = path => { if (path === 'src/Board.tsx') throw uncertain(); };
      s.make.hooks.readBack = 'fails';
      const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
      assert.match(error.message, /read-back after it also failed/);
      // Nothing is written again inside a batch, and the file after the uncertain one was never attempted.
      assert.deepEqual(s.make.calls.filter(call => call[0] === 'write').map(call => call[1]), ['src/Board.tsx']);
      assert.equal(s.make.working.has('src/Card.tsx'), false);
      const stopped = readReceipt(error.receiptPath);
      assert.equal(stopped.outcome, 'uncertain');
      assert.deepEqual(stopped.completedWrites.map(write => [write.path, write.uncertain === true]), [['src/Board.tsx', true]]);
      s.make.hooks.afterWrite = null;
      s.make.hooks.readBack = null;
      const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
      assert.equal(resumed.stage, 'deployed');
      assert.equal(s.make.saved.get('src/Board.tsx').toString(), 'updated\n');
      assert.equal(s.make.saved.get('src/Card.tsx').toString(), 'export const Card = 1;\n');
    });
  });

  it('resumes a receipt left at the save straight to the checked save, with no file written again', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'updated\n', 'package.json': '{"name":"x","version":"2","scripts":{"build":"true"}}\n', 'pnpm-lock.yaml': 'lock: 2\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.save = 'refused';
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    s.make.hooks.save = null;
    const receipt = readReceipt(error.receiptPath);
    receipt.stage = 'saving';
    writeFileSync(error.receiptPath, JSON.stringify(receipt));
    const mark = s.make.calls.length;
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
    assert.equal(resumed.stage, 'deployed');
    const kinds = s.make.calls.slice(mark).map(([kind]) => kind).filter(kind => ['write', 'delete', 'save'].includes(kind));
    assert.deepEqual(kinds, ['save']);
    // The save is handed every planned hash to check; a normal deploy never skips one.
    const saved = s.make.saveOptions.at(-1);
    assert.equal(saved.plannedContent.size, readReceipt(error.receiptPath).plan.files.length);
  });

  it('waits for Make to list a confirmed write before resuming or aborting, and stops on a foreign change', async t => {
    const s = setup(t);
    landChange(s, { 'src/Board.tsx': 'updated\n', 'src/Card.tsx': 'export const Card = 1;\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.afterWrite = path => { if (path === 'src/Board.tsx') throw new Error('Make operation timed out.'); };
    s.make.hooks.readBack = 'fails'; // Make stays unreachable, so the batch's follow-up read cannot confirm the file either
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    s.make.hooks.afterWrite = null;
    s.make.hooks.readBack = null;
    s.make.hooks.settle = () => { throw Object.assign(new Error('Make version or unrelated pending files changed while settling the pending tracker.'),
      { code: 'MAKE_TRACKER_CHANGED' }); };
    const mark = s.make.calls.length;
    await refuses(deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps), 'DEPLOY_MAKE_STATE');
    await refuses(deployAbort(s.make, { receiptPath: error.receiptPath }, s.deps), 'DEPLOY_MAKE_STATE');
    assert.equal(s.make.calls.slice(mark).some(([kind]) => ['write', 'delete', 'save'].includes(kind)), false);
    s.make.hooks.settle = null;
    const from = s.make.calls.length;
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
    assert.equal(resumed.stage, 'deployed');
    const kinds = s.make.calls.slice(from).map(([kind]) => kind).filter(kind => ['settle', 'write', 'delete'].includes(kind));
    assert.equal(kinds[0], 'settle');
    assert.ok(kinds.includes('write'), 'the remaining planned write ran after settling');
  });

  it('confirms a timed-out write that landed before resuming', async t => {
    const s = setup(t);
    landChange(s, { 'src/Board.tsx': 'updated\n', 'src/Card.tsx': 'export const Card = 1;\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.afterWrite = path => { if (path === 'src/Board.tsx') throw new Error('Make operation timed out.'); };
    s.make.hooks.readBack = 'fails'; // Make stays unreachable, so the batch's follow-up read cannot confirm the file either
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    assert.equal(deployStatus({ receiptPath: error.receiptPath }).completedWrites, 0);
    s.make.hooks.afterWrite = null;
    s.make.hooks.readBack = null;
    const lines = [];
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath },
      { ...s.deps, progress: line => lines.push(line) });
    const receipt = readReceipt(error.receiptPath);
    assert.equal(resumed.stage, 'deployed');
    assert.equal(deployStatus({ receiptPath: error.receiptPath }).completedWrites, plan.files.length);
    assert.ok(receipt.completedWrites.some(write => write.path === 'src/Board.tsx' && write.confirmedOnResume));
    assert.equal(receipt.writeRun.completedWrites, 1);
    assert.ok(lines.includes(`resuming 1/${plan.files.length}`));
    assert.ok(lines.some(line => line.startsWith(`${plan.files.length}/${plan.files.length} src/Card.tsx `)));
  });

  it('resumes when a planned dot file is already in Make pending', async t => {
    const hidden = 'src/vendor/atomic-aui/tokens/generated/.generated';
    const s = setup(t);
    landChange(s, { [hidden]: 'generated\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.ok(plan.files.some(file => file.path === hidden));
    s.make.pending = () => s.make.changed().filter(path => path === hidden ||
      (!path.split('/').some(part => part.startsWith('.')) && !['pnpm-lock.yaml', 'package-lock.json'].includes(path)));
    s.make.hooks.afterWrite = path => { if (path === hidden) throw new Error('Make operation timed out.'); };
    s.make.hooks.readBack = 'fails'; // Make stays unreachable, so the batch's follow-up read cannot confirm the file either
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    s.make.hooks.afterWrite = null;
    s.make.hooks.readBack = null;
    assert.deepEqual(s.make.pending(), [hidden]);
    const checked = new MakeClient({ transport: { close() {} }, timeoutMs: 500 });
    checked._operation = fn => fn(Date.now() + 500);
    checked._driftState = async () => ({ state: (await s.make.projectStatus()).persistence });
    checked.projectStatus = () => s.make.projectStatus();
    s.make.settleCheckedStatus = (status, options) => checked.settleCheckedStatus(status, options);
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
    assert.equal(resumed.stage, 'deployed');
    assert.ok(readReceipt(error.receiptPath).completedWrites.some(write => write.path === hidden && write.confirmedOnResume));
  });
});

// Warn-only reminders: each test checks the warning and that the outcome
// (result, refusal code, what Make holds) is the same as without it.
describe('make deploy reminders (warn only)', () => {
  const capture = s => {
    const warnings = [];
    s.deps.warn = message => warnings.push(message);
    return warnings;
  };
  const staleOverride = s => {
    landChange(s);
    s.make.hasBaseline = false;
    s.make.trackerError = true;
    s.make.head = 'b'.repeat(40);
    s.make.sandbox = new Map(s.make.working);
  };

  it('reminds everyone to reload after a successful save, and only then', async t => {
    const s = setup(t);
    const warnings = capture(s);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(warnings, []);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.stage, 'deployed');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`Make saved version ${applied.makeAfter.versionNumber}\\. Everyone who has this Make file open should reload it now`));
    const override = setup(t);
    const overrideWarnings = capture(override);
    staleOverride(override);
    const overridePlan = await deployPlan(override.make, { ...override.opts, overrideMake: true }, override.deps);
    overrideWarnings.length = 0;
    override.make.hooks.save = 'refused';
    await refuses(deployApply(override.make, { ...override.opts, planPath: overridePlan.planPath,
      confirmOverride: overridePlan.digest.slice(0, 12) }, override.deps), 'DEPLOY_WRITE_FAILED');
    assert.equal(overrideWarnings.some(message => /should reload it now/.test(message)), false, 'no reminder without a saved version');
  });

  it('says the open tab is behind Make when the tracker fails, without changing the refusal', async t => {
    const s = setup(t);
    const warnings = capture(s);
    staleOverride(s);
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_STATE');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /change tracker in this tab reports an error\. The open Make tab is behind Make: its saved baseline is stale\. Close the Make file and open it again if this command stops, before you run it again\./);
    warnings.length = 0;
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.ok(plan.planPath, 'an override still plans with the tracker in error');
    assert.equal(warnings.filter(message => /behind Make/.test(message)).length, 1);
    const clean = setup(t);
    const cleanWarnings = capture(clean);
    landChange(clean);
    await deployPlan(clean.make, clean.opts, clean.deps);
    assert.deepEqual(cleanWarnings, []);
  });

  it('says nothing about a stale tab when only the saved commit is missing from the sandbox', async t => {
    const s = setup(t);
    const warnings = capture(s);
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const first = await deployPlan(s.make, s.opts, s.deps);
    rmSync((await deployApply(s.make, { ...s.opts, planPath: first.planPath }, s.deps)).receiptPath);
    landChange(s, { 'src/App.tsx': 'export const App = 3;\n' });
    s.make.head = 'b'.repeat(40);
    s.make.sandbox = new Map(s.make.working);
    s.make.savedCommitMissing = true;
    warnings.length = 0;
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.ok(plan.planPath);
    assert.equal(warnings.some(message => /behind Make/.test(message)), false, JSON.stringify(warnings));
  });

  it('says the open tab is behind Make when a save is refused from a stale baseline, and not otherwise', async t => {
    const s = setup(t);
    const warnings = capture(s);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.save = 'refused';
    const save = s.make.saveCheckedVersion.bind(s.make);
    s.make.saveCheckedVersion = async (...args) => { s.make.trackerError = true; return save(...args); };
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    assert.equal(readReceipt(error.receiptPath).stage, 'written');
    assert.ok(warnings.some(message => message === `Make refused the save from a stale baseline. The open Make tab is behind Make: its saved baseline is stale. ` +
      `Close the Make file and open it again before you run --resume or --abort ${error.receiptPath}.`), JSON.stringify(warnings));

    const override = setup(t);
    const overrideWarnings = capture(override);
    staleOverride(override);
    const overridePlan = await deployPlan(override.make, { ...override.opts, overrideMake: true }, override.deps);
    overrideWarnings.length = 0;
    override.make.hooks.save = 'refused';
    const overrideError = await deployApply(override.make, { ...override.opts, planPath: overridePlan.planPath,
      confirmOverride: overridePlan.digest.slice(0, 12) }, override.deps).catch(cause => cause);
    assert.equal(overrideError.code, 'DEPLOY_WRITE_FAILED');
    assert.equal(overrideWarnings.some(message => /stale baseline/.test(message)), false,
      'a tracker already in error when the override started is no evidence of a stale baseline');

    const normal = setup(t);
    const normalWarnings = capture(normal);
    landChange(normal);
    const normalPlan = await deployPlan(normal.make, normal.opts, normal.deps);
    normal.make.hooks.save = 'refused';
    await refuses(deployApply(normal.make, { ...normal.opts, planPath: normalPlan.planPath }, normal.deps), 'DEPLOY_WRITE_FAILED');
    assert.deepEqual(normalWarnings, [], 'a refusal with a healthy tracker and an unmoved pointer says nothing');
  });

  it('records a refused save as written before probing Make for the stale-baseline notice', async t => {
    const s = setup(t);
    const warnings = capture(s);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.save = 'refused';
    let probed = false;
    const stagesDuringProbe = [];
    const idleState = s.make.idleState.bind(s.make);
    s.make.idleState = async paths => {
      if (!s.make.calls.some(([kind]) => kind === 'save')) return idleState(paths);
      probed = true;
      const dir = deployDir(s.deps.home);
      for (const name of readdirSync(dir).filter(entry => entry.endsWith('.json'))) {
        stagesDuringProbe.push(JSON.parse(readFileSync(join(dir, name), 'utf8')).stage);
      }
      throw new Error('Make operation timed out.');
    };
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    assert.ok(probed, 'the warn-only probe ran');
    assert.deepEqual(stagesDuringProbe, ['written']);
    assert.equal(readReceipt(error.receiptPath).stage, 'written');
    assert.deepEqual(warnings, []);
  });

  it('warns when the newest Make version is a deploy with no make-deploy tag on GitHub', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    const warnings = capture(s);
    const tagged = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(warnings, []);
    sh(s.p.origin, 'tag', '-d', 'make-deploy/0');
    const untagged = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(untagged.summary, tagged.summary);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0], `Make's newest version "deploy ${applied.mainCommit.slice(0, 7)}" has no make-deploy tag on GitHub for main ` +
      `${applied.mainCommit.slice(0, 7)}, so make status and the next deploy compare against an older tag. Its receipt is ${applied.receiptPath} (stage deployed).`);
    // Another machine has no receipt naming the version: nothing is guessed.
    warnings.length = 0;
    await deployPlan(s.make, s.opts, { ...s.deps, home: join(s.p.root, 'other-home') });
    assert.deepEqual(warnings, []);
  });

  it('reads tag commits from ls-remote and says nothing when GitHub cannot be read', t => {
    const c = 'c'.repeat(40);
    assert.deepEqual([...tagCommits(`${'a'.repeat(40)}\trefs/tags/make-deploy/0\n${c}\trefs/tags/make-deploy/0^{}\n${'d'.repeat(40)}\trefs/tags/make-deploy/1\n`)].sort(),
      [c, 'd'.repeat(40)]);
    const home = temp(t);
    mkdirSync(join(home, 'deploys'), { recursive: true });
    writeFileSync(join(home, 'deploys', 'r.json'), JSON.stringify({ fileKey: KEY, mainCommit: c, stage: 'deployed', makeAfter: { versionGitSha: 'e'.repeat(40) } }));
    const warnings = [];
    const status = { persistence: { savedVersion: 'e'.repeat(40) } };
    untaggedDeployNotice(message => warnings.push(message), { dir: join(home, 'deploys'), fileKey: KEY, status,
      ctx: { tryGit: () => ({ status: 128, stdout: '' }) } });
    assert.deepEqual(warnings, []);
  });
});

describe('guarded Make override (fake Make and local git only)', () => {
  const stale = s => {
    s.make.hasBaseline = false;
    s.make.trackerError = true;
    s.make.head = 'b'.repeat(40);
    s.make.sandbox = new Map(s.make.working);
  };
  const target = s => {
    landChange(s);
    stale(s);
  };

  it('plans from a verified deploy record when the saved sandbox commit is missing', async t => {
    const s = setup(t, { files: { ...BASE, '.npmrc': 'secret=do-not-read\n' } });
    const served = new Map(s.make.working);
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const first = await deployPlan(s.make, s.opts, s.deps);
    const deployed = await deployApply(s.make, { ...s.opts, planPath: first.planPath }, s.deps);
    const prior = readReceipt(deployed.receiptPath);
    assert.equal(prior.makeAfter.tree, prior.mainTree);

    landChange(s, { 'src/App.tsx': 'export const App = 3;\n' });
    s.make.working = new Map(served);
    stale(s);
    const projectStatus = s.make.projectStatus.bind(s.make);
    s.make.projectStatus = async options => {
      if (options?.savedInventory) throw new Error(`Make sandbox git object ${s.make.savedVersion} is missing.`);
      return projectStatus(options);
    };
    const npmrcBlob = sh(s.p.clone, 'rev-parse', 'HEAD:.npmrc');
    const readBlobs = [];
    s.deps.readBlob = (root, blob) => {
      readBlobs.push(blob);
      if (blob === npmrcBlob) throw new Error('Protected .npmrc blob was read');
      return defaultReadBlob(root, blob);
    };

    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.equal(readBlobs.includes(npmrcBlob), false);
    assert.match(plan.summary, /saved copy unreadable, using deploy record/);
    assert.deepEqual(plan.files, [{ path: 'src/App.tsx', op: 'modify' }]);
    const savedInventory = JSON.parse(readFileSync(plan.planPath, 'utf8')).makeBefore.savedInventory;
    assert.equal(savedInventory.find(item => item.path === 'src/App.tsx').sha256, sha256('export const App = 2;\n'));
    assert.deepEqual(savedInventory.find(item => item.path === '.npmrc'), { path: '.npmrc', blob: npmrcBlob });

    prior.makeAfter.tree = 'f'.repeat(40);
    writeFileSync(deployed.receiptPath, JSON.stringify(prior));
    assert.match((await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps)).summary, /using deploy tag record/);
    rmSync(deployed.receiptPath);
    sh(s.p.origin, 'tag', '-d', 'make-deploy/0');
    await refuses(deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps), 'DEPLOY_MAKE_STATE', /deploy record/i);
  });

  it('plans from the annotated deploy tag record when the saved commit and local receipt are missing', async t => {
    const s = setup(t, { files: { ...BASE, '.npmrc': 'fixture-only\n' } });
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const first = await deployPlan(s.make, s.opts, s.deps);
    const deployed = await deployApply(s.make, { ...s.opts, planPath: first.planPath }, s.deps);
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    const prior = readReceipt(deployed.receiptPath);
    rmSync(deployed.receiptPath);

    landChange(s, { 'src/App.tsx': 'export const App = 3;\n' });
    stale(s);
    const projectStatus = s.make.projectStatus.bind(s.make);
    s.make.projectStatus = async options => {
      if (options?.savedInventory) throw new Error(`Make sandbox git object ${s.make.savedVersion} is missing.`);
      return projectStatus(options);
    };
    const protectedBlob = sh(s.p.clone, 'rev-parse', 'HEAD:.npmrc');
    s.deps.readBlob = (root, blob) => {
      if (blob === protectedBlob) throw new Error('Protected blob was read');
      return defaultReadBlob(root, blob);
    };

    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.match(plan.summary, /saved copy unreadable, using deploy tag record/);
    assert.deepEqual(plan.files, [{ path: 'src/App.tsx', op: 'modify' }]);
    const saved = JSON.parse(readFileSync(plan.planPath, 'utf8')).makeBefore;
    assert.equal(saved.savedInventorySource, 'deploy-tag-record');
    assert.deepEqual(saved.savedInventory.find(item => item.path === '.npmrc'), { path: '.npmrc', blob: protectedBlob });
    assert.equal(saved.savedInventory.find(item => item.path === 'src/App.tsx').sha256, sha256('export const App = 2;\n'));

    const oldRecord = { ...prior, makeAfter: { ...prior.makeAfter, versionGitSha: 'd'.repeat(40) } };
    delete oldRecord.receiptPath;
    writeFileSync(deployed.receiptPath, JSON.stringify(oldRecord));
    assert.match((await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps)).summary, /using deploy tag record/);
    rmSync(deployed.receiptPath);

    const pointer = s.make.savedVersion;
    s.make.savedVersion = 'c'.repeat(40);
    await refuses(deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps), 'DEPLOY_MAKE_STATE', /deploy record.*saved pointer/i);
    s.make.savedVersion = pointer;
    const tagMessage = sh(s.p.origin, 'cat-file', 'tag', 'make-deploy/0');
    const record = JSON.parse(tagMessage.slice(tagMessage.indexOf('{')));
    assert.equal(record.plan, undefined);
    assert.equal(record.outcome, undefined);
    record.mainTree = 'f'.repeat(40);
    sh(s.p.origin, 'tag', '-f', '-a', '-m', JSON.stringify(record), 'make-deploy/0', record.mainCommit);
    await refuses(deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps), 'DEPLOY_MAKE_STATE', /tagged commit's tree/i);
  });

  it('plans and applies with a baseline flag when the saved commit is absent', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const first = await deployPlan(s.make, s.opts, s.deps);
    const deployed = await deployApply(s.make, { ...s.opts, planPath: first.planPath }, s.deps);
    rmSync(deployed.receiptPath);

    landChange(s, { 'src/App.tsx': 'export const App = 3;\n' });
    s.make.head = 'b'.repeat(40);
    s.make.sandbox = new Map(s.make.working);
    s.make.savedCommitMissing = true;
    assert.equal(s.make.hasBaseline, true);
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.match(plan.summary, /using deploy tag record/);
    assert.deepEqual(plan.files, [{ path: 'src/App.tsx', op: 'modify' }]);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps);
    assert.equal(applied.stage, 'saved-unverified');
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    s.make.savedCommitMissing = true;
    s.make.head = 'c'.repeat(40);
    await refuses(deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps),
      'DEPLOY_MAKE_STATE', /deploy record.*saved pointer/i);
    assert.equal(readReceipt(applied.receiptPath).stage, 'saved-unverified');
    s.make.savedCommitMissing = false;
    s.make.head = s.make.savedVersion;
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
    assert.equal(verified.stage, 'deployed');
    assert.deepEqual(s.p.tags(), ['make-deploy/0', 'make-deploy/1']);
  });

  it('waits for the reloaded Make filesystem before verifying', async t => {
    const s = setup(t);
    target(s);
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps);
    s.make.hooks.probeFailures = 2;
    const lines = [];
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath },
      { ...s.deps, progress: line => lines.push(line) });
    assert.equal(verified.stage, 'deployed');
    assert.deepEqual(lines, ['verifying after reload', 'deployed', 'verified']);
    const afterReload = s.make.calls.slice(s.make.calls.findIndex(([kind]) => kind === 'reload') + 1);
    assert.deepEqual(afterReload.slice(0, 4).map(([kind]) => kind), ['probe-filesystem', 'probe-filesystem', 'probe-filesystem', 'status']);
  });

  it('keeps the receipt unverified when the reloaded filesystem never becomes ready', async t => {
    const s = setup(t);
    target(s);
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps);
    s.make.hooks.probeAlwaysFails = true;
    s.deps.reloadReady = { timeoutMs: 30, initialMs: 10, maxMs: 10 };
    await refuses(deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps),
      'DEPLOY_VERIFY_FAILED', /filesystem and code panel were not ready after reload/);
    assert.equal(readReceipt(applied.receiptPath).stage, 'saved-unverified');
    assert.deepEqual(s.p.tags(), []);
    assert.ok(s.make.calls.filter(([kind]) => kind === 'probe-filesystem').length >= 2);
  });

  it('binds confirmation and Make-only policy to the reviewed digest; tags only after reload', async t => {
    const s = setup(t);
    target(s);
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_STATE');
    const keep = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    const strict = await deployPlan(s.make, { ...s.opts, overrideMake: true, deleteMakeOnly: true }, s.deps);
    assert.notEqual(keep.digest, strict.digest);
    assert.deepEqual(keep.counts, { add: 1, modify: 1, delete: 0, keepMakeOnly: 1,
      unsupported: 0, ignored: 0 });
    assert.deepEqual(keep.keepMakeOnly, ['src/old.ts']);
    assert.equal(readFileSync(keep.planPath, 'utf8').includes('export const App'), false);
    await refuses(deployApply(s.make, { ...s.opts, planPath: strict.planPath, confirmOverride: keep.digest.slice(0, 12) }, s.deps), 'DEPLOY_STALE_PLAN');
    const applied = await deployApply(s.make, { ...s.opts, planPath: strict.planPath,
      confirmOverride: strict.digest.slice(0, 12) }, s.deps);
    assert.equal(applied.stage, 'saved-unverified');
    assert.deepEqual(s.p.tags(), []);
    const receipt = readReceipt(applied.receiptPath);
    assert.equal(receipt.mode, 'override-make');
    assert.equal(receipt.makeBefore.inventory.length, Object.keys(BASE).length + 1);
    assert.ok(receipt.files.filter(file => ['modify', 'delete'].includes(file.op)).every(file =>
      file.backupPath && sha256(readFileSync(file.backupPath)) === file.beforeSha256));
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
    assert.equal(verified.stage, 'deployed');
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    const tagMessage = sh(s.p.origin, 'cat-file', 'tag', 'make-deploy/0');
    const shared = JSON.parse(tagMessage.slice(tagMessage.indexOf('{')));
    assert.equal(shared.mode, undefined);
    assert.equal(shared.keptMakeOnly, undefined);
    assert.equal(shared.makeBefore.inventory, undefined, 'private full inventory is not published in the tag');
    assert.equal(s.make.saved.has('src/old.ts'), false);
  });

  it('keeps Make-only files by default and detects stale Make inventory before writing', async t => {
    const s = setup(t);
    target(s);
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    s.make.working.set('src/old.ts', Buffer.from('changed in Make\n'));
    await refuses(deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps), 'DEPLOY_STALE_PLAN');
    assert.deepEqual(s.make.writes, []);
    s.make.working.set('src/old.ts', Buffer.from(BASE['src/old.ts']));
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps);
    await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
    assert.equal(s.make.saved.get('src/old.ts').toString(), BASE['src/old.ts']);
  });

  it('aborts create, modify and delete from read-back backups after a save refusal', async t => {
    const s = setup(t);
    target(s);
    const original = new Map(s.make.working);
    s.make.hooks.save = 'refused';
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true, deleteMakeOnly: true }, s.deps);
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    assert.equal(readReceipt(error.receiptPath).stage, 'written');
    const abort = await deployAbort(s.make, { receiptPath: error.receiptPath }, s.deps);
    assert.equal(abort.outcome, 'aborted');
    assert.deepEqual([...s.make.working].map(([path, bytes]) => [path, bytes.toString()]).sort(),
      [...original].map(([path, bytes]) => [path, bytes.toString()]).sort());
    assert.deepEqual(s.p.tags(), []);
  });

  it('recovers after a refused save reloads saved v2 over sandbox v1', async t => {
    const prepareAhead = s => {
      landChange(s, { 'src/App.tsx': 'export const App = 3;\n' });
      s.make.saved.set('src/App.tsx', Buffer.from('export const App = 2;\n'));
      s.make.savedVersion = sha256('saved v2').slice(0, 40);
      s.make.hasBaseline = false;
      s.make.trackerError = true;
      s.make.head = 'b'.repeat(40);
      s.make.sandbox = new Map(s.make.working);
      s.make.hooks.save = 'refused';
    };
    const abortCase = setup(t);
    prepareAhead(abortCase);
    const abortPlan = await deployPlan(abortCase.make, { ...abortCase.opts, overrideMake: true }, abortCase.deps);
    const abortError = await deployApply(abortCase.make, { ...abortCase.opts, planPath: abortPlan.planPath,
      confirmOverride: abortPlan.digest.slice(0, 12) }, abortCase.deps).catch(cause => cause);
    assert.equal(abortError.code, 'DEPLOY_WRITE_FAILED');
    const receipt = readReceipt(abortError.receiptPath);
    assert.equal(receipt.makeBefore.savedInventory.find(file => file.path === 'src/App.tsx').sha256,
      sha256('export const App = 2;\n'));
    await abortCase.make.reloadPage();
    const aborted = await deployAbort(abortCase.make, { receiptPath: abortError.receiptPath }, abortCase.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.equal(abortCase.make.working.get('src/App.tsx').toString(), BASE['src/App.tsx']);
    assert.deepEqual(abortCase.p.tags(), []);

    const resumeCase = setup(t);
    prepareAhead(resumeCase);
    const resumePlan = await deployPlan(resumeCase.make, { ...resumeCase.opts, overrideMake: true }, resumeCase.deps);
    const resumeError = await deployApply(resumeCase.make, { ...resumeCase.opts, planPath: resumePlan.planPath,
      confirmOverride: resumePlan.digest.slice(0, 12) }, resumeCase.deps).catch(cause => cause);
    assert.equal(resumeError.code, 'DEPLOY_WRITE_FAILED');
    delete resumeCase.make.hooks.save;
    const resumed = await deployResume(resumeCase.make, { ...resumeCase.opts, receiptPath: resumeError.receiptPath }, resumeCase.deps);
    assert.equal(resumed.stage, 'saved-unverified');
    assert.equal(resumeCase.make.saved.get('src/App.tsx').toString(), 'export const App = 3;\n');
    assert.deepEqual(resumeCase.p.tags(), []);
  });

  it('does not tag when a created version leaves the tracker broken', async t => {
    const s = setup(t);
    target(s);
    s.make.hooks.save = 'tracker-not-recovered';
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_SAVE_UNCERTAIN');
    assert.equal(readReceipt(error.receiptPath).stage, 'saved-unverified');
    assert.deepEqual(s.p.tags(), []);
    await refuses(deployVerify(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps), 'DEPLOY_VERIFY_FAILED');
    assert.deepEqual(s.p.tags(), []);
  });

  it('keeps an uncertain createVersion call at verify-only when the old pointer reappears', async t => {
    const s = setup(t);
    target(s);
    s.make.hooks.save = 'uncertain-no-save';
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_SAVE_UNCERTAIN');
    assert.equal(readReceipt(error.receiptPath).stage, 'save-uncertain');
    await refuses(deployVerify(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps), 'DEPLOY_SAVE_UNCERTAIN');
    assert.equal(readReceipt(error.receiptPath).stage, 'save-uncertain');
    await refuses(deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps), 'DEPLOY_RECEIPT');
    assert.deepEqual(s.p.tags(), []);
  });

  it('shows both hashes for an overwritten Make-ahead path', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const first = await deployPlan(s.make, s.opts, s.deps);
    await deployApply(s.make, { ...s.opts, planPath: first.planPath }, s.deps);
    const makeEdit = 'export const App = 3;\n';
    s.make.saved.set('src/App.tsx', Buffer.from(makeEdit));
    s.make.working.set('src/App.tsx', Buffer.from(makeEdit));
    s.make.savedVersion = sha256('make edit').slice(0, 40);
    s.make.head = s.make.savedVersion;
    s.make.sandbox = new Map(s.make.saved);
    landChange(s, { 'src/App.tsx': 'export const App = 4;\n' });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_AHEAD');
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.deepEqual(plan.makeAhead, [{ path: 'src/App.tsx', makeSha256: sha256(makeEdit),
      mainSha256: sha256('export const App = 4;\n') }]);
  });

  it('does not report main-only changes or Make-only deletions as Make-ahead', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const first = await deployPlan(s.make, s.opts, s.deps);
    await deployApply(s.make, { ...s.opts, planPath: first.planPath }, s.deps);
    landChange(s, { 'src/App.tsx': 'export const App = 3;\n' });
    s.make.saved.set('src/make-only.ts', Buffer.from('Make only\n'));
    s.make.working.set('src/make-only.ts', Buffer.from('Make only\n'));
    s.make.sandbox.set('src/make-only.ts', Buffer.from('Make only\n'));
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true, deleteMakeOnly: true }, s.deps);
    assert.deepEqual(plan.makeAhead, []);
    assert.ok(plan.files.some(file => file.path === 'src/make-only.ts' && file.op === 'delete'));
  });

  it('shows all override refusals and withholds apply for unsupported paths', async t => {
    const s = setup(t, { makeFiles: { ...BASE, 'src/raw.bin': Buffer.from([0, 255]) } });
    target(s);
    landChange(s, { 'README.md': 'new root file\n', 'src/logo.png': Buffer.from([0, 255]) });
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true, deleteMakeOnly: true }, s.deps);
    assert.ok(plan.counts.modify > 0);
    assert.ok(plan.refused.unsupported.includes('README.md'));
    assert.ok(plan.refused.binary.includes('src/logo.png'));
    assert.ok(plan.refused.binary.includes('src/raw.bin'));
    assert.equal(plan.counts.unsupported, 3);
    assert.equal(plan.planPath, undefined);
    assert.deepEqual(s.make.writes, []);
  });

  it('refuses pending Make config and deploy-ignore edits', async t => {
    const s = setup(t);
    target(s);
    landChange(s, { [DEPLOY_IGNORE]: '/src/old.ts\n' });
    s.make.working.set('.figma/make/config.json', Buffer.from('{"dev":true}\n'));
    s.make.working.set('src/old.ts', Buffer.from('pending edit\n'));
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.deepEqual(plan.refused.pendingExcluded, ['.figma/make/config.json', 'src/old.ts']);
    assert.equal(plan.planPath, undefined);
    assert.deepEqual(s.make.writes, []);
  });

  it('refuses saved-only changes to protected Make paths', async t => {
    const configPath = '.figma/make/config.json';
    const s = setup(t, { makeFiles: { ...BASE, [configPath]: '{"version":1}\n', [DEPLOY_IGNORE]: '/src/private.ts\n' } });
    target(s);
    const clean = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.ok(clean.planPath);
    s.make.saved.set(configPath, Buffer.from('{"version":2}\n'));
    s.make.saved.set(DEPLOY_IGNORE, Buffer.from('/src/private-v2.ts\n'));
    assert.deepEqual(s.make.pending(), []);
    const refused = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.deepEqual(refused.refused.pendingExcluded, [configPath, DEPLOY_IGNORE].sort());
    assert.equal(refused.planPath, undefined);
    await refuses(deployApply(s.make, { ...s.opts, planPath: clean.planPath,
      confirmOverride: clean.digest.slice(0, 12) }, s.deps), 'DEPLOY_STALE_PLAN');
    assert.deepEqual(s.make.writes, []);
  });

  // As live in a freshly linked file: the sandbox stays on the commit the
  // GitHub link made, which has no team marker, while the tab, the sandbox's
  // working copy and the saved version all hold it. main has no marker.
  const freshlyLinked = (t, options = {}) => {
    const s = setup(t, { marker: false, ...options });
    s.make.head = 'c'.repeat(40);
    s.make.sandbox = new Map([...s.make.saved].filter(([path]) => path !== PROJECT_MARKER));
    s.make.checkpointMode = true;
    s.make.checkpointSource = s.make.head;
    return s;
  };

  it('plans, applies and verifies an override when only the sandbox commit predates the saved team marker', async t => {
    const s = freshlyLinked(t);
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const first = await deployPlan(s.make, s.opts, s.deps);
    const deployed = await deployApply(s.make, { ...s.opts, planPath: first.planPath }, s.deps);
    assert.equal((await deployVerify(s.make, { ...s.opts, receiptPath: deployed.receiptPath }, s.deps)).stage, 'deployed',
      'a normal deploy is not affected');
    assert.equal(s.make.sandbox.has(PROJECT_MARKER), false, 'the sandbox commit still predates the marker');

    landChange(s, { 'src/App.tsx': 'export const App = 3;\n' });
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.deepEqual(plan.refused.pendingExcluded, []);
    assert.ok(plan.planPath, 'the override plan is written');
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps);
    assert.equal(applied.stage, 'saved-unverified');
    assert.equal((await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps)).stage, 'deployed');
    assert.equal(s.make.saved.get(PROJECT_MARKER).toString(), MARKER, 'the marker is carried unchanged');
    assert.equal(s.make.writes.some(([, path]) => path === PROJECT_MARKER), false, 'and never written');
  });

  it('does not call Make config unsaved when the saved version already holds it and only the sandbox commit is older', async t => {
    const configPath = '.figma/make/config.json';
    const s = freshlyLinked(t, { makeFiles: { ...BASE, [configPath]: '{"version":2}\n' } });
    s.make.sandbox.set(configPath, Buffer.from('{"version":1}\n'));
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.deepEqual(plan.refused.pendingExcluded, []);
    assert.ok(plan.planPath);
  });

  it('refuses the final save when protected content changed after the last write, and creates no version', async t => {
    const configPath = '.figma/make/config.json';
    const oldPath = '.figma/make/old.json';
    const cases = {
      'config edited': [configPath, make => make.working.set(configPath, Buffer.from('{"version":3}\n'))],
      'config deleted': [configPath, make => make.working.delete(configPath)],
      'config back to the sandbox commit\'s older name with new content': [oldPath, make => make.working.set(oldPath, Buffer.from('{"late":true}\n'))],
      'marker edited': [PROJECT_MARKER, make => make.working.set(PROJECT_MARKER, Buffer.from(`${MARKER}\n`))],
    };
    for (const [name, [path, change]] of Object.entries(cases)) {
      const s = freshlyLinked(t, { makeFiles: { ...BASE, [configPath]: '{"version":2}\n' } });
      s.make.sandbox.set(configPath, Buffer.from('{"version":1}\n'));
      // The saved version deleted this one; only the sandbox commit still has it.
      s.make.sandbox.set(oldPath, Buffer.from('{"old":true}\n'));
      landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
      const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
      assert.deepEqual(plan.refused.pendingExcluded, [], name);
      const { version, savedVersion } = s.make;
      s.make.hooks.afterWrite = written => { if (written === 'src/App.tsx') change(s.make); };
      await refuses(deployApply(s.make, { ...s.opts, planPath: plan.planPath, confirmOverride: plan.digest.slice(0, 12) }, s.deps),
        'DEPLOY_WRITE_FAILED', new RegExp(`refused the save before creating a version.*${path.replaceAll('.', '\\.')}`));
      assert.deepEqual([s.make.version, s.make.savedVersion], [version, savedVersion], name);
      const pinned = s.make.saveOptions.at(-1).plannedContent;
      assert.deepEqual([...pinned].sort(), [[configPath, sha256('{"version":2}\n')], [oldPath, null], [PROJECT_MARKER, sha256(MARKER)]].sort(), name);
    }
  });

  it('pins no tracked .npmrc at the final save: it is never read', async t => {
    const s = freshlyLinked(t, { makeFiles: { ...BASE, '.npmrc': 'registry=fixture\n' }, make: { uninventoried: true } });
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.ok(plan.planPath);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath, confirmOverride: plan.digest.slice(0, 12) }, s.deps);
    assert.equal(applied.stage, 'saved-unverified');
    assert.deepEqual([...s.make.saveOptions.at(-1).plannedContent.keys()], [PROJECT_MARKER]);
    assert.equal(s.make.calls.some(([kind, path]) => kind === 'read' && path === '.npmrc'), false);
  });

  it('still refuses a protected path the saved version does not hold as served, whatever the sandbox commit holds', async t => {
    const other = Buffer.from(`${MARKER}\n`);
    const cases = {
      'a marker never saved': make => { make.saved.delete(PROJECT_MARKER); },
      'a marker edited since the save': make => { make.working.set(PROJECT_MARKER, other); },
      'an unsaved marker the sandbox commit happens to hold': make => {
        make.working.set(PROJECT_MARKER, other);
        make.sandbox.set(PROJECT_MARKER, other);
      },
    };
    for (const [name, change] of Object.entries(cases)) {
      const s = freshlyLinked(t);
      landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
      change(s.make);
      const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
      assert.deepEqual(plan.refused.pendingExcluded, [PROJECT_MARKER], name);
      assert.equal(plan.planPath, undefined, name);
      assert.deepEqual(s.make.writes, [], name);
    }
  });

  it('still refuses a tracked .npmrc whose saved and sandbox commits differ, because its working copy is never read', async t => {
    const s = freshlyLinked(t, { makeFiles: { ...BASE, '.npmrc': 'registry=new\n' }, make: { uninventoried: true } });
    s.make.sandbox.set('.npmrc', Buffer.from('registry=old\n'));
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.ok(plan.refused.pendingExcluded.includes('.npmrc'));
    assert.equal(plan.planPath, undefined);
  });

  it('does not withhold the plan for an unchanged tracked .npmrc the inventory never reads', async t => {
    const makeFiles = { ...BASE, '.npmrc': 'registry=fixture\n' };
    const s = setup(t, { makeFiles, make: { uninventoried: true } });
    target(s);
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.deepEqual(plan.refused.pendingExcluded, []);
    assert.ok(plan.planPath, 'the override plan is written');
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps);
    assert.equal(applied.stage, 'saved-unverified');
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
    assert.equal(verified.stage, 'deployed');
    assert.equal(s.make.saved.get('.npmrc').toString(), 'registry=fixture\n');
    // A normal deploy with the same tracked .npmrc is not refused as unsaved either.
    const normal = setup(t, { makeFiles, make: { uninventoried: true } });
    landChange(normal);
    const normalPlan = await deployPlan(normal.make, normal.opts, normal.deps);
    const deployed = await deployApply(normal.make, { ...normal.opts, planPath: normalPlan.planPath }, normal.deps);
    assert.equal(deployed.stage, 'deployed');
    assert.equal((await deployVerify(normal.make, { ...normal.opts, receiptPath: deployed.receiptPath }, normal.deps)).stage, 'deployed');
  });

  it('saves a normal dependency deploy on a project with an unchanged tracked .npmrc', async t => {
    const pkg = { ...PKG, dependencies: { react: '^19.0.0' } };
    const s = setup(t, { makeFiles: { ...BASE, 'pnpm-lock.yaml': lockFor(PKG), '.npmrc': 'registry=fixture\n' },
      make: { uninventoried: true } });
    s.make.install = next => ({ 'pnpm-lock.yaml': lockFor(next) });
    landChange(s, { 'package.json': pkg, 'pnpm-lock.yaml': lockFor(pkg) });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.equal(s.make.saved.get('package.json').toString(), text(pkg));
    assert.equal(s.make.saved.get('.npmrc').toString(), 'registry=fixture\n');
  });

  it('restores a kept Make-only file a reload put back to its saved copy when aborting a refused save', async t => {
    const s = setup(t, { makeFiles: { ...BASE, 'src/make-only.ts': 'served edit\n' } });
    s.make.saved.set('src/make-only.ts', Buffer.from('saved copy\n'));
    target(s);
    const original = new Map(s.make.working);
    s.make.hooks.save = 'refused';
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    assert.ok(plan.keepMakeOnly.includes('src/make-only.ts'));
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    const backup = readReceipt(error.receiptPath).reloadBackups.find(item => item.path === 'src/make-only.ts');
    assert.equal(readFileSync(backup.backupPath, 'utf8'), 'served edit\n');
    await s.make.reloadPage();
    assert.equal(s.make.working.get('src/make-only.ts').toString(), 'saved copy\n');
    const aborted = await deployAbort(s.make, { receiptPath: error.receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.deepEqual([...s.make.working].map(([path, bytes]) => [path, bytes.toString()]).sort(),
      [...original].map(([path, bytes]) => [path, bytes.toString()]).sort());
    assert.deepEqual(s.p.tags(), []);
  });

  it('allows one reload-and-resume after save refusal, then stops', async t => {
    const s = setup(t);
    target(s);
    s.make.hooks.save = 'refused';
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath,
      confirmOverride: plan.digest.slice(0, 12) }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    await refuses(deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps), 'DEPLOY_WRITE_FAILED');
    assert.equal(readReceipt(error.receiptPath).saveRefusals, 2);
    await refuses(deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps), 'DEPLOY_RECEIPT');
  });

  it('keeps the other deploy refusals under override', async t => {
    const s = setup(t);
    target(s);
    s.make.ui.busy = true;
    await refuses(deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps), 'DEPLOY_MAKE_BUSY');
    s.make.ui.busy = false;
    s.make.hasBaseline = false;
    s.make.trackerError = false;
    await refuses(deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps), 'DEPLOY_MAKE_STATE');
    s.make.trackerError = true;
    s.make.working.set(PROJECT_MARKER, Buffer.from(markerContent(KEY, 'owner/other')));
    s.make.projectMarker = async () => Buffer.from(MARKER);
    await refuses(deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps), 'DEPLOY_MAKE_STATE');
  });
});

describe('make deploy guards', () => {
  it('refuses a solo file, which has nothing to deploy from', async t => {
    const s = setup(t, { make: { marker: false } });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_SOLO', /solo mode.*nothing to deploy/);
    assert.deepEqual(s.make.writes, []);
  });

  it('reports a stale client VFS without the marker as a Make-state problem, not solo', async t => {
    const s = setup(t);
    s.make.projectMarker = async () => null;
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_STATE');
    assert.match(error.message, /disagree: the open tab \(client VFS\) has no copy; the sandbox holds \d+ bytes \(git hash [a-f0-9]{12}\); the saved version holds a copy identified by its git hash [a-f0-9]{12} \(the hash shows which copy differs\)\./);
    assert.match(error.message, /The open tab is the copy that differs from Make's saved version, so this Make session is out of step\./);
    assert.match(error.message, /No unsaved path was found by content/);
    assert.match(error.message, /close the Make file, open it again, wait until it is idle and rerun figma-cli make deploy --file ExactKey\. Nothing was deployed\.$/);
    assert.equal(error.marker.tab.present, false);
    assert.equal(error.marker.sandbox.bytes, Buffer.byteLength(MARKER));
    assert.equal(error.marker.sandbox.sha256, sha256(MARKER));
    assert.equal(error.marker.saved.blob, gitBlobSha(Buffer.from(MARKER)));
    assert.equal(error.marker.agree, false);
    assert.doesNotMatch(JSON.stringify(error.marker) + error.message, new RegExp(REPO), 'sizes and hashes only, never marker content');
    assert.deepEqual(s.make.writes, []);
  });

  it('names the sandbox as the differing copy, with the unsaved paths a reload would drop', async t => {
    const s = setup(t);
    s.make.projectMarker = async () => Buffer.from(MARKER);
    s.make.working.delete(PROJECT_MARKER);
    s.make.working.set('src/App.tsx', Buffer.from('export const App = () => "unsaved";\n'));
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_STATE');
    assert.match(error.message, /the sandbox has no copy; the saved version holds a copy/);
    assert.match(error.message, /The sandbox is the copy that differs from Make's saved version/);
    assert.match(error.message, /Make holds 1 unsaved path\(s\) \["src\/App\.tsx"\]: a reload drops them, so bring them into main first/);
    assert.equal(error.marker.sandbox.present, false);
    assert.equal(error.marker.tab.present, true);
    assert.deepEqual(s.make.writes, []);
  });

  it('tells nobody to run make mode when both copies differ from the saved version, only to stop and report', async t => {
    const s = setup(t);
    s.make.working.set(PROJECT_MARKER, Buffer.from(markerContent(KEY, 'owner/other')));
    s.make.projectMarker = async () => Buffer.from(markerContent(KEY, 'owner/third'));
    s.make.working.set('src/App.tsx', Buffer.from('export const App = () => "unsaved";\n'));
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_STATE');
    assert.match(error.message, /Both copies differ from Make's saved version/);
    assert.match(error.message, /Make holds 1 unsaved path\(s\) \["src\/App\.tsx"\] that a reload would drop; name them in the report\. Stop here/);
    assert.match(error.message, /Stop here and report this to a repo admin, with the hashes above; do not reload, retry or change the mode\. Nothing was deployed\.$/);
    assert.doesNotMatch(error.message, /close the Make file|rerun|run figma-cli make mode/);
    assert.equal(error.marker.tab.bytes, Buffer.byteLength(markerContent(KEY, 'owner/third')));
    assert.deepEqual(s.make.writes, []);
  });

  it('asks to stop and report when Make has no saved version to tell which copy is right', async t => {
    const s = setup(t);
    s.make.hasBaseline = false;
    s.make.projectMarker = async () => null;
    s.make.working.set('src/App.tsx', Buffer.from('export const App = () => "unsaved";\n'));
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_STATE');
    assert.match(error.message, /the saved version is unknown \(Make has no saved version to compare with\)/);
    assert.match(error.message, /cannot tell which copy is right\. Make holds 1 unsaved path\(s\) \["src\/App\.tsx"\] that a reload would drop; name them in the report\. Stop here and report this/);
    assert.doesNotMatch(error.message, /close the Make file/);
    assert.equal(error.marker.saved.present, null);
    assert.equal(error.marker.agree, false);
    assert.deepEqual(s.make.writes, []);
  });

  it('refuses a marker for another file', async t => {
    const s = setup(t);
    s.make.working.set(PROJECT_MARKER, Buffer.from(markerContent('OtherKey', REPO)));
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_NOT_TEAM', /OtherKey/);
  });

  it('refuses a caller who is not a repo admin, or when gh cannot tell', async t => {
    const s = setup(t, { gh: { permission: 'write' } });
    landChange(s);
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_NOT_ADMIN', /permission is write/);
    const down = setup(t, { gh: { down: true } });
    await refuses(deployPlan(down.make, down.opts, down.deps), 'DEPLOY_GH_FAILED');
  });

  it('refuses a clone that is not on a clean main equal to GitHub main', async t => {
    const s = setup(t);
    sh(s.p.clone, 'switch', '-q', '-c', 'octo/task');
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_NOT_MAIN');
    sh(s.p.clone, 'switch', '-q', 'main');
    write(s.p.clone, { 'scratch.txt': 'x' });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_DIRTY', /uncommitted or untracked/);
    rmSync(join(s.p.clone, 'scratch.txt'));
    s.p.land({ 'src/App.tsx': 'later\n' });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_NOT_CURRENT', /make pull/);
    commit(s.p.clone, { 'src/local.ts': 'x\n' });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_NOT_CURRENT');
  });

  it('refuses a clone of another repo', async t => {
    const s = setup(t, { marker: false, run: { originUrl: 'https://github.com/owner/other.git' } });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_REPO_MISMATCH', /owner\/other/);
  });

  it('refuses a main commit that did not come from a merged pull request', async t => {
    const s = setup(t, { gh: { reviewed: () => false } });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_UNREVIEWED', /merged into main/);
  });

  it('refuses when the install or the build fails, or the build leaves files behind', async t => {
    const s = setup(t, { install: () => { throw new Error('pnpm install --frozen-lockfile failed'); } });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_INSTALL_FAILED', /frozen-lockfile/);
    const b = setup(t, { run: { build: 1 } });
    await refuses(deployPlan(b.make, b.opts, b.deps), 'DEPLOY_BUILD_FAILED', /TS2304/);
    const d = setup(t, { run: { onBuild: cwd => writeFileSync(join(cwd, 'dist.js'), 'x') } });
    await refuses(deployPlan(d.make, d.opts, d.deps), 'DEPLOY_DIRTY', /\.gitignore/);
    const none = setup(t, { files: { ...BASE, 'package.json': { name: 'app' } } });
    await refuses(deployPlan(none.make, none.opts, none.deps), 'DEPLOY_BUILD_FAILED', /no build script/);
  });

  it('refuses Make with unsaved edits, no baseline, a running generation or a busy editor', async t => {
    const s = setup(t);
    s.make.working.set('src/App.tsx', Buffer.from('edited in Make\n'));
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_AHEAD', /unsaved/);
    s.make.working = new Map(s.make.saved);
    s.make.working.set('.github/notes.md', Buffer.from('unlisted\n'));
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_AHEAD', /working copy has unsaved edits/);
    s.make.working = new Map(s.make.saved);
    s.make.hasBaseline = false;
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_STATE');
    s.make.hasBaseline = true;
    s.make.generating = true;
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_BUSY', /generation/);
    s.make.generating = false;
    s.make.ui = { busy: true };
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_BUSY');
    assert.deepEqual(s.make.writes, []);
  });

  it('refuses binary, LFS and root-level changes Make cannot take', async t => {
    const bin = setup(t);
    landChange(bin, { 'src/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]) });
    await refuses(deployPlan(bin.make, bin.opts, bin.deps), 'DEPLOY_BINARY', /src\/logo\.png/);
    const lfs = setup(t);
    landChange(lfs, { '.gitattributes': '*.psd filter=lfs diff=lfs merge=lfs -text\n', 'src/art.psd': 'version https://git-lfs.github.com/spec/v1\n' });
    await refuses(deployPlan(lfs.make, lfs.opts, lfs.deps), 'DEPLOY_LFS', /src\/art\.psd/);
    const root = setup(t);
    landChange(root, { 'README.md': '# hi\n' });
    await refuses(deployPlan(root.make, root.opts, root.deps), 'DEPLOY_UNSUPPORTED_PATH', /README\.md/);
    const folder = setup(t);
    landChange(folder, { 'docs/guide.md': '# guide\n' });
    await refuses(deployPlan(folder.make, folder.opts, folder.deps), 'DEPLOY_UNSUPPORTED_PATH', /new.*top-level folder/);
  });

  it('refuses a main marker that would change the team mode', async t => {
    const s = setup(t);
    landChange(s, { [PROJECT_MARKER]: markerContent('OtherKey', REPO) });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MARKER', /OtherKey/);
  });
});

describe('make deploy dry run, apply and verify', () => {
  it('crosses many newly created folders in one apply with exact tree refreshes', async t => {
    const s = setup(t);
    const additions = Object.fromEntries(Array.from({ length: 12 }, (_, index) =>
      [`src/vendor/atomic-aui/lib/field-${index}/Input.tsx`, `export const field${index} = true;\n`]));
    landChange(s, additions);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(plan.counts.add, 12);
    let beforeEntries;
    let beforeRows;
    let checked = 0;
    s.make.hooks.beforeWrite = path => {
      if (path in additions) beforeEntries = listMakeFiles(writtenTree(s.make.working.keys()), {
        onSnapshot: snapshot => { beforeRows = snapshot.rows; },
      });
    };
    s.make.hooks.afterWrite = async path => {
      if (!(path in additions)) return;
      const entries = await listMakeFiles(writtenTree(s.make.working.keys(), { refuseFirstExpand: true }), {
        expectedChange: { beforeEntries: await beforeEntries, beforeRows, writtenPath: path },
      });
      assert.ok(entries.some(entry => entry.path === path));
      checked++;
    };
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.stage, 'deployed');
    assert.equal(checked, 12);
    assert.equal(s.make.saved.size, s.make.working.size);
  });

  it('plans without writing, then applies, records the receipt, tags main and verifies after a reload', async t => {
    const s = setup(t, { marker: false });
    const sha = landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(plan.dryRun, true);
    assert.deepEqual(plan.counts, { add: 1, modify: 1, delete: 1 });
    // Entry files go last: src/App.tsx is one.
    assert.deepEqual(plan.files, [{ path: 'src/Card.tsx', op: 'add' }, { path: 'src/old.ts', op: 'delete' }, { path: 'src/App.tsx', op: 'modify' }]);
    assert.deepEqual(plan.excluded.map(entry => entry.path), [PROJECT_MARKER]);
    assert.equal(plan.base.source, 'first-deploy');
    assert.equal(plan.tag, 'make-deploy/0');
    assert.equal(plan.mainCommit, sha);
    assert.ok(existsSync(plan.planPath));
    assert.match(plan.summary, /Nothing was changed yet/);
    assert.deepEqual(s.make.writes, []);

    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.equal(applied.stage, 'deployed');
    assert.equal(applied.makeAfter.versionNumber, 4);
    assert.equal(applied.verification, 'saved-clean-tree-matched');
    assert.deepEqual(s.make.writes.map(([kind, path]) => [kind, path]), [['write', 'src/App.tsx'], ['write', 'src/Card.tsx'], ['delete', 'src/old.ts'], ['write', 'src/App.tsx'], ['save', `deploy ${sha.slice(0, 7)}`]]);
    assert.equal(s.make.saved.get('src/Card.tsx').toString(), 'export const Card = 1;\n');
    assert.ok(!s.make.saved.has('src/old.ts'));
    assert.ok(s.make.saved.has(PROJECT_MARKER), 'Make keeps its marker when main has none');

    const receipt = readReceipt(applied.receiptPath);
    assert.ok(applied.receiptPath.startsWith(join(s.p.home, '.figma-cli', 'deploys')));
    assert.equal(receipt.schema, 'figma-cli/make-deploy-receipt@1');
    for (const field of ['deployId', 'who', 'at', 'repo', 'mainCommit', 'mainTree', 'fileKey', 'makeBefore', 'makeAfter', 'planDigest', 'files', 'excluded', 'outcome', 'verification']) {
      assert.ok(field in receipt, field);
    }
    assert.equal(receipt.who, 'octo');
    assert.equal(receipt.files.find(file => file.path === 'src/App.tsx').backupPath.endsWith('original.txt'), true);

    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    assert.equal(sh(s.p.origin, 'rev-parse', 'make-deploy/0^{commit}'), sha);
    const message = sh(s.p.origin, 'cat-file', 'tag', 'make-deploy/0');
    const shared = JSON.parse(message.slice(message.indexOf('{')));
    assert.equal(shared.mainTree, sh(s.p.origin, 'rev-parse', `${sha}^{tree}`));
    assert.equal(shared.makeAfter.versionNumber, 4);
    assert.ok(!message.includes('backupPath') && !message.includes(s.p.home), 'the tag carries no local paths');

    const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
    assert.equal(verified.verification, 'saved-clean-tree-matched, fresh-sandbox-verified');
    assert.equal(s.make.calls.filter(([kind]) => kind === 'reload').length, 1);

    const again = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(again.counts.add + again.counts.modify + again.counts.delete, 0);
    assert.equal(again.base.tag, 'make-deploy/0');
    assert.match(again.summary, /nothing to deploy/);

    const next = landChange(s, { 'src/App.tsx': 'export const App = () => "v3";\n' });
    const second = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(second.tag, 'make-deploy/1');
    assert.deepEqual(second.files, [{ path: 'src/App.tsx', op: 'modify' }]);
    const done = await deployApply(s.make, { ...s.opts, planPath: second.planPath }, s.deps);
    assert.equal(done.mainCommit, next);
    assert.deepEqual(s.p.tags().sort(), ['make-deploy/0', 'make-deploy/1']);
  });

  it('skips the repo-only _vaults/ notes, applies the rest and then reads as nothing to deploy', async t => {
    const s = setup(t, { marker: false });
    const sha = landChange(s, { 'src/App.tsx': 'export const App = () => "v2";\n', '_vaults/proto/wiki/index.md': '# vault\n',
      '_vaults/proto/wiki/make/deploy.md': '# deploy notes\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.files, [{ path: 'src/App.tsx', op: 'modify' }]);
    assert.deepEqual(plan.excluded.filter(entry => entry.path.startsWith('_vaults/')).map(entry => [entry.path, entry.reason]),
      [['_vaults/proto/wiki/index.md', 'never deployed: project vault notes stay in the repo'], ['_vaults/proto/wiki/make/deploy.md', 'never deployed: project vault notes stay in the repo']]);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.equal(applied.mainCommit, sha);
    assert.ok(![...s.make.saved.keys()].some(path => path.startsWith('_vaults')), 'Make never gets a _vaults/ folder');
    const again = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(again.counts.add + again.counts.modify + again.counts.delete, 0);
  });
  it('writes the dependency files last, package.json and then the lockfile, and waits for Make after each', async t => {
    const s = setup(t);
    landChange(s, { 'package.json': { ...PKG, dependencies: { react: '^19.0.0' } }, 'pnpm-lock.yaml': 'lockfileVersion: 9.0\nreact: 19\n', 'src/App.tsx': 'v2\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.files.map(file => file.path), ['package.json', 'pnpm-lock.yaml', 'src/App.tsx']);
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.deepEqual(s.make.calls.filter(([kind]) => ['write', 'idle'].includes(kind)).map(([kind, path]) => path ?? kind).filter((item, i, all) => item !== 'idle' || all[i - 1] !== 'idle'),
      ['src/App.tsx', 'package.json', 'idle', 'pnpm-lock.yaml', 'idle', 'src/App.tsx', 'idle']);
  });

  it('deploys a main marker for this file and team mode stays on', async t => {
    const s = setup(t);
    landChange(s, { [PROJECT_MARKER]: { ...JSON.parse(MARKER), areas: { 'src/**': ['octo'] } } });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.files, [{ path: PROJECT_MARKER, op: 'modify' }]);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.match(s.make.saved.get(PROJECT_MARKER).toString(), /areas/);
  });

  it('refuses Make edited since the last deploy (make-ahead), pointing to rescue', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    s.make.working.set('src/App.tsx', Buffer.from('an edit made in Make\n'));
    s.make.commitVersion();
    landChange(s, { 'src/main.tsx': 'changed\n' });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_AHEAD', /make rescue/);
  });

  it('takes the base from the tagged commit and refuses a tag receipt naming another tree', async t => {
    const s = setup(t);
    const sha = landChange(s);
    const forged = `deploy\n\n${JSON.stringify({ schema: 'figma-cli/make-deploy-receipt@1', mainTree: 'b'.repeat(40) })}`;
    sh(s.p.upstream, 'tag', '-a', '-m', forged, 'make-deploy/0', sha);
    sh(s.p.upstream, 'push', '-q', 'origin', 'refs/tags/make-deploy/0');
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_STATE', /receipt names main tree b{40}/);
    assert.deepEqual(s.make.writes, []);
  });

  it('refuses a stale plan: main moved, Make changed, or the tag number was taken', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    landChange(s, { 'src/main.tsx': 'newer\n' });
    await refuses(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), 'DEPLOY_MAIN_MOVED', /new dry run/);

    const m = setup(t);
    landChange(m);
    const mplan = await deployPlan(m.make, m.opts, m.deps);
    m.make.working.set('src/main.tsx', Buffer.from('saved in Make\n'));
    m.make.commitVersion();
    await refuses(deployApply(m.make, { ...m.opts, planPath: mplan.planPath }, m.deps), 'DEPLOY_STALE_PLAN');

    const c = setup(t);
    const sha = landChange(c);
    const cplan = await deployPlan(c.make, c.opts, c.deps);
    sh(c.p.upstream, 'tag', '-a', '-m', 'someone else', 'make-deploy/0', sha);
    sh(c.p.upstream, 'push', '-q', 'origin', 'refs/tags/make-deploy/0');
    await refuses(deployApply(c.make, { ...c.opts, planPath: cplan.planPath }, c.deps), 'DEPLOY_TAG_CLASH', /new dry run/);
    assert.deepEqual(c.make.writes, []);

    const tampered = setup(t);
    landChange(tampered);
    const tplan = await deployPlan(tampered.make, tampered.opts, tampered.deps);
    const body = JSON.parse(readFileSync(tplan.planPath, 'utf8'));
    body.files[0].afterSha256 = '0'.repeat(64);
    writeFileSync(tplan.planPath, JSON.stringify(body));
    await refuses(deployApply(tampered.make, { ...tampered.opts, planPath: tplan.planPath }, tampered.deps), 'DEPLOY_STALE_PLAN', /unmodified/);
  });

  it('records a tag clash after the save and plans the next deploy from that version', async t => {
    let once = true;
    const s = setup(t, { run: { onTagPush: () => {
      if (!once) return;
      once = false;
      sh(s.p.upstream, 'fetch', '-q', 'origin');
      sh(s.p.upstream, 'tag', '-a', '-m', 'raced', 'make-deploy/0', sh(s.p.upstream, 'rev-parse', 'origin/main'));
      sh(s.p.upstream, 'push', '-q', 'origin', 'refs/tags/make-deploy/0');
    } } });
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    await refuses(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), 'DEPLOY_TAG_CLASH', /taken by another deploy/);
    const receipt = JSON.parse(readFileSync(join(s.p.home, '.figma-cli', 'deploys', readdirReceipt(s.p.home)), 'utf8'));
    assert.equal(receipt.stage, 'tag-clash');
    assert.equal(receipt.outcome, 'uncertain');
    const next = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(next.base.source, 'receipt');
    assert.equal(next.tag, 'make-deploy/1');
  });
});

const readdirReceipt = home => readdirSync(join(home, '.figma-cli', 'deploys')).find(name => name.endsWith('.json'));

describe('make deploy recovery', () => {
  const interrupted = async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === 'src/Card.tsx') throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
      assert.match(error.message, /--resume .* --abort/);
      receiptPath = error.receiptPath;
      return true;
    });
    s.make.hooks.beforeWrite = null;
    return { s, plan, receiptPath };
  };

  it('blocks the next dry run until an interrupted deploy is resumed, then finishes it', async t => {
    const { s, receiptPath } = await interrupted(t);
    const receipt = readReceipt(receiptPath);
    assert.equal(receipt.stage, 'writing');
    // src/App.tsx is an entry file: only its unwired placeholder is in Make, which is not a planned write.
    // The batch [Card.tsx, old.ts] failed at its first write: Card.tsx is the one write left uncertain, nothing is confirmed.
    assert.deepEqual(receipt.completedWrites.map(write => [write.path, write.uncertain === true]), [['src/Card.tsx', true]]);
    assert.deepEqual(receipt.unwired, ['src/App.tsx']);
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_UNFINISHED', /--resume/);
    await refuses(deployVerify(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_RECEIPT', /Nothing was saved/);
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(resumed.outcome, 'ok');
    assert.deepEqual(s.make.writes.filter(([kind]) => kind !== 'save').map(([, path]) => path), ['src/App.tsx', 'src/Card.tsx', 'src/Card.tsx', 'src/old.ts', 'src/App.tsx']);
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    await refuses(deployResume(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_RECEIPT', /stage deployed/);
  });

  it('refuses to resume over content that is neither the start nor the plan', async t => {
    const { s, receiptPath } = await interrupted(t);
    s.make.working.set('src/App.tsx', Buffer.from('someone typed here\n'));
    await refuses(deployResume(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_RECEIPT', /Inspect it by hand/);
    s.make.working.set('src/main.tsx', Buffer.from('outside the plan\n'));
    await refuses(deployResume(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_MAKE_AHEAD');
  });

  // Make's code editor keeps text with LF line endings and can write that
  // buffer back over a CRLF file the deploy wrote (an Illustrator SVG).
  const CRLF_SVG = '<svg>\r\n  <path d="M0 0"/>\r\n</svg>\r\n';
  const lineEndingsRewritten = async (t, editorView = CRLF_SVG.replace(/\r\n/g, '\n')) => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'v2\n', 'src/assets/plate.svg': CRLF_SVG, 'src/zz.ts': 'z\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === 'src/zz.ts') throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => { receiptPath = error.receiptPath; return true; });
    s.make.hooks.beforeWrite = null;
    assert.ok(s.make.working.get('src/assets/plate.svg').equals(Buffer.from(CRLF_SVG)), 'the deploy wrote main\'s exact bytes');
    s.make.working.set('src/assets/plate.svg', Buffer.from(editorView));
    return { s, receiptPath };
  };

  it('aborts when Make\'s editor rewrote a deployed CRLF file with LF line endings', async t => {
    const { s, receiptPath } = await lineEndingsRewritten(t);
    const before = new Map(s.make.saved);
    const aborted = await deployAbort(s.make, { receiptPath, dir: s.p.clone }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.deepEqual([...s.make.working.keys()].sort(), [...before.keys()].sort());
    for (const [path, bytes] of before) assert.ok(s.make.working.get(path).equals(bytes), path);
    assert.ok(s.make.calls.some(([kind, path]) => kind === 'delete' && path === 'src/assets/plate.svg'));
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 0);
  });

  it('resumes over a deployed CRLF file Make rewrote with LF by writing main\'s exact bytes again', async t => {
    const { s, receiptPath } = await lineEndingsRewritten(t);
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(resumed.outcome, 'ok');
    assert.ok(s.make.saved.get('src/assets/plate.svg').equals(Buffer.from(CRLF_SVG)), 'the saved version holds main\'s CRLF bytes');
    assert.equal(s.make.writes.filter(([kind, path]) => kind === 'write' && path === 'src/assets/plate.svg').length, 2);
  });

  it('still refuses a deployed CRLF file with one real character changed, or with no clone to compare against', async t => {
    const { s, receiptPath } = await lineEndingsRewritten(t, CRLF_SVG.replace(/\r\n/g, '\n').replace('M0 0', 'M0 1'));
    const writes = s.make.writes.length;
    await refuses(deployAbort(s.make, { receiptPath, dir: s.p.clone }, s.deps), 'DEPLOY_RECEIPT', /neither started from nor planned in \["src\/assets\/plate\.svg"\]/);
    await refuses(deployResume(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_RECEIPT', /Inspect it by hand/);
    // A trailing-newline difference is not a line-ending rewrite either.
    s.make.working.set('src/assets/plate.svg', Buffer.from(CRLF_SVG.replace(/\r\n/g, '\n').replace(/\n$/, '')));
    await refuses(deployAbort(s.make, { receiptPath, dir: s.p.clone }, s.deps), 'DEPLOY_RECEIPT', /plate\.svg/);
    // Without main's bytes the LF copy cannot be told from a designer edit.
    s.make.working.set('src/assets/plate.svg', Buffer.from(CRLF_SVG.replace(/\r\n/g, '\n')));
    const elsewhere = temp(t);
    await refuses(deployAbort(s.make, { receiptPath, dir: elsewhere }, s.deps), 'DEPLOY_RECEIPT', /plate\.svg.*--abort with --dir <local clone>/s);
    assert.equal(s.make.writes.length, writes, 'nothing was changed');
  });

  const editorRewritesLf = async (t, times) => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'v2\n', 'src/assets/plate.svg': CRLF_SVG, 'src/zz.ts': 'z\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let left = times;
    s.make.hooks.afterWrite = path => {
      if (path !== 'src/assets/plate.svg' || left-- <= 0) return;
      s.make.working.set(path, Buffer.from(CRLF_SVG.replace(/\r\n/g, '\n')));
    };
    return { s, plan };
  };

  it('writes main\'s CRLF bytes again before saving when Make\'s editor turned a confirmed write into LF', async t => {
    const { s, plan } = await editorRewritesLf(t, 1);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.ok(s.make.saved.get('src/assets/plate.svg').equals(Buffer.from(CRLF_SVG)), 'the saved version holds main\'s CRLF bytes');
    assert.equal(s.make.writes.filter(([kind, path]) => kind === 'write' && path === 'src/assets/plate.svg').length, 2);
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 1);
  });

  it('refuses to save when Make\'s editor keeps turning a deployed CRLF file into LF', async t => {
    const { s, plan } = await editorRewritesLf(t, Infinity);
    let receiptPath;
    await refuses(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(error => { receiptPath = error.receiptPath; throw error; }),
      'DEPLOY_WRITE_FAILED', /src\/assets\/plate\.svg.*No version was saved\. Run .*--resume/s);
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 0);
    assert.equal(readReceipt(receiptPath).outcome, 'uncertain');
  });

  it('only recognises a line-ending rewrite of UTF-8 text', () => {
    const binary = Buffer.from([0xff, 0xfe, 0x0d, 0x0a, 0x00, 0x0d, 0x0a]);
    const stripped = Buffer.from([0xff, 0xfe, 0x0a, 0x00, 0x0a]);
    const text = Buffer.from(CRLF_SVG);
    const lf = Buffer.from(CRLF_SVG.replace(/\r\n/g, '\n'));
    const classifyOne = (planned, working) => {
      const file = { path: 'src/a.bin', op: 'add', beforeBlob: null, afterBlob: gitBlobSha(planned), beforeSha256: null, afterSha256: sha256(planned) };
      const status = { workingFlat: new Map([[file.path, { blob: gitBlobSha(working) }]]), workingSha256: new Map([[file.path, sha256(working)]]) };
      return classify({ makeBefore: {}, plan: { files: [file] } }, status, () => planned)[0].state;
    };
    assert.equal(classifyOne(text, lf), 'after-eol');
    assert.equal(classifyOne(binary, stripped), 'other');
  });

  it('aborts an interrupted deploy by restoring the written paths from backups', async t => {
    const { s, receiptPath } = await interrupted(t);
    const before = new Map(s.make.saved);
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.deepEqual([...s.make.working.keys()].sort(), [...before.keys()].sort());
    for (const [path, bytes] of before) assert.ok(s.make.working.get(path).equals(bytes), path);
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 0);
    const next = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(next.counts.modify, 1);
  });

  it('keeps the restored list across a partial abort and its retry', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'v2\n', 'src/Board.tsx': 'board\n', 'src/Card.tsx': 'card\n', 'src/old.ts': null });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === 'src/old.ts') throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_WRITE_FAILED';
    });
    s.make.hooks.beforeWrite = path => { if (path === 'src/Card.tsx') throw new Error('Make operation timed out.'); };
    await refuses(deployAbort(s.make, { receiptPath }, s.deps), 'DEPLOY_WRITE_FAILED');
    assert.deepEqual(readReceipt(receiptPath).restored, ['src/App.tsx', 'src/Board.tsx']);
    // A previous CLI release could replace this list on the next abort run.
    const damaged = readReceipt(receiptPath);
    damaged.restored = ['src/Board.tsx'];
    writeFileSync(receiptPath, JSON.stringify(damaged));
    s.make.hooks.beforeWrite = null;
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.deepEqual(new Set(readReceipt(receiptPath).restored), new Set(['src/App.tsx', 'src/Board.tsx', 'src/Card.tsx']));
    assert.equal((await s.make.projectStatus()).workingTree, readReceipt(receiptPath).makeBefore.tree);
  });

  it('does not count a path whose only apply write was uncertain and never landed as restored, and lists it apart', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'v2\n', 'src/Board.tsx': 'board\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const boardBefore = s.make.working.get('src/Board.tsx');
    s.make.hooks.beforeWrite = path => {
      if (path === 'src/Board.tsx') throw Object.assign(new Error('Make operation timed out.'), { backupPath: join(s.p.home, 'uncertain-board') });
    };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_WRITE_FAILED';
    });
    s.make.hooks.beforeWrite = null;
    assert.ok(readReceipt(receiptPath).completedWrites.some(write => write.path === 'src/Board.tsx' && write.uncertain));
    assert.deepEqual(s.make.working.get('src/Board.tsx'), boardBefore, 'the uncertain write never landed');
    // A previous abort run left a non-empty list, so recovery runs.
    const damaged = readReceipt(receiptPath);
    damaged.restored = ['src/App.tsx'];
    writeFileSync(receiptPath, JSON.stringify(damaged));
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.deepEqual(readReceipt(receiptPath).restored, ['src/App.tsx']);
    assert.deepEqual(aborted.restoredUncertain, ['src/Board.tsx']);
  });

  it('keeps a path whose uncertain write landed and a partial abort restored, listed apart as at saved content', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'v2\n', 'src/Board.tsx': 'board\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => {
      if (path === 'src/Board.tsx') {
        s.make.working.set(path, Buffer.from('board\n'));
        throw Object.assign(new Error('Make operation timed out.'), { backupPath: join(s.p.home, 'uncertain-board') });
      }
    };
    s.make.hooks.readBack = 'fails';
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_WRITE_FAILED';
    });
    s.make.hooks.readBack = null;
    assert.equal(s.make.working.get('src/Board.tsx').toString(), 'board\n', 'the uncertain write landed');
    // The partial abort removes the board, then reports an error and stops.
    s.make.hooks.beforeWrite = path => {
      if (path === 'src/Board.tsx') {
        s.make.working.delete(path);
        throw new Error('Make operation timed out.');
      }
    };
    await refuses(deployAbort(s.make, { receiptPath }, s.deps), 'DEPLOY_WRITE_FAILED');
    assert.deepEqual(readReceipt(receiptPath).restored, ['src/App.tsx']);
    s.make.hooks.beforeWrite = null;
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.deepEqual(readReceipt(receiptPath).restored, ['src/App.tsx']);
    assert.deepEqual(aborted.restoredUncertain, ['src/Board.tsx']);
    assert.deepEqual(readReceipt(receiptPath).restoredUncertain, ['src/Board.tsx']);
    assert.match(aborted.summary, /1 more whose write outcome is uncertain/);
    assert.equal((await s.make.projectStatus()).workingTree, readReceipt(receiptPath).makeBefore.tree);
  });

  it('waits and rechecks the plan when Make changes pending files under an abort delete', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === 'src/old.ts') throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_WRITE_FAILED';
    });
    let once = true;
    s.make.hooks.beforeWrite = path => {
      if (path === 'src/Card.tsx' && once) {
        once = false;
        s.make.install = () => ({ 'src/App.tsx': 'export const App = () => "v2";\n' });
        s.make.installing = true;
      }
    };
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.equal(once, false);
    assert.equal((await s.make.projectStatus()).workingTree, readReceipt(receiptPath).makeBefore.tree);
    assert.ok(s.make.calls.filter(([kind, path]) => kind === 'delete' && path === 'src/Card.tsx').length >= 2);
  });

  it('reports a working-copy mismatch and leaves the abort unfinished', async t => {
    const { s, receiptPath } = await interrupted(t);
    const projectStatus = s.make.projectStatus.bind(s.make);
    s.make.projectStatus = async () => {
      const status = await projectStatus();
      return { ...status, makeFlat: new Map([...status.makeFlat, ['src/App.tsx', { mode: '100644', blob: 'f'.repeat(40) }]]) };
    };
    await refuses(deployAbort(s.make, { receiptPath }, s.deps), 'DEPLOY_WRITE_FAILED', /unsaved paths \["src\/App\.tsx"\]/);
    const receipt = readReceipt(receiptPath);
    assert.equal(receipt.stage, 'writing');
    assert.equal(receipt.outcome, 'uncertain');
    assert.deepEqual(receipt.restored, ['src/App.tsx']);
  });

  it('refuses to abort for a caller who is not a repo admin', async t => {
    const { s, receiptPath } = await interrupted(t);
    const writes = s.make.writes.length;
    await refuses(deployAbort(s.make, { receiptPath }, { ...s.deps, gh: fakeGh({ permission: 'write' }).gh }), 'DEPLOY_NOT_ADMIN');
    assert.equal(s.make.writes.length, writes);
    assert.equal(readReceipt(receiptPath).stage, 'writing');
  });

  it('verify does not adopt a saved version that holds Make edits, and keeps the receipt blocking', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.save = 'uncertain';
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_SAVE_UNCERTAIN';
    });
    s.make.hooks.save = null;
    const before = readReceipt(receiptPath);
    s.make.working.set('src/main.tsx', Buffer.from('a designer edit\n'));
    s.make.commitVersion();
    await refuses(deployVerify(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_VERIFY_FAILED', /not this deploy's.*stays at stage/);
    const after = readReceipt(receiptPath);
    assert.equal(after.stage, before.stage);
    assert.equal(after.makeAfter, null);
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_UNFINISHED', /--verify/);
    assert.deepEqual(s.p.tags(), []);
  });

  it('never retries a save whose outcome is unknown; verify finalises it after a reload', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.save = 'uncertain';
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      assert.equal(error.code, 'DEPLOY_SAVE_UNCERTAIN');
      assert.match(error.message, /Never retry the save/);
      receiptPath = error.receiptPath;
      return true;
    });
    s.make.hooks.save = null;
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 1);
    await refuses(deployResume(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_RECEIPT', /--verify/);
    await refuses(deployAbort(s.make, { receiptPath }, s.deps), 'DEPLOY_RECEIPT');
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_UNFINISHED', /--verify/);
    assert.deepEqual(s.p.tags(), []);
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(verified.outcome, 'ok');
    assert.equal(verified.makeAfter.versionNumber, 4);
    assert.match(verified.verification, /fresh-sandbox-verified/);
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 1);
  });

  it('says in the receipt and the last line whether comments work, and verify only reads that', async t => {
    const s = setup(t);
    landChange(s);
    s.make.hooks.noEntry = true;
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok', 'a missing entry never fails a good deploy');
    assert.equal(applied.makeAfter.commentEntry.state, 'missing');
    assert.match(applied.summary, new RegExp(`Comments: OFF for new comments\\..*version 4\\..*make comments repair --file ${KEY}$`));
    assert.equal(readReceipt(applied.receiptPath).makeAfter.commentEntry.state, 'missing');
    s.make.entries.add(s.make.savedVersion);
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
    assert.match(verified.summary, /Comments: the Make chat has the entry for version 4; commenting UI unverified/);
    assert.equal(readReceipt(applied.receiptPath).makeAfter.commentEntry.state, 'present');
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 1);
  });

  it('verify after an uncertain save finds the version ID and says that its entry is missing', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.save = 'uncertain';
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => { receiptPath = error.receiptPath; return true; });
    s.make.hooks.save = null;
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.deepEqual({ id: verified.makeAfter.versionId, number: verified.makeAfter.versionNumber, comments: verified.makeAfter.commentEntry.state },
      { id: 'id-4', number: 4, comments: 'missing' });
    assert.match(verified.summary, /Comments: OFF/);
  });

  it('keeps a version Make created but did not confirm, and verify confirms it', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.save = 'unconfirmed';
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      assert.equal(error.code, 'DEPLOY_SAVE_UNCERTAIN');
      receiptPath = error.receiptPath;
      return true;
    });
    s.make.hooks.save = null;
    assert.equal(readReceipt(receiptPath).makeAfter.versionNumber, 4);
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(verified.stage, 'deployed');
  });

  it('verify pushes a pending tag even after Make has changed since the checked save', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let pushFails = true;
    const run = (command, args, options) => {
      if (pushFails && command === 'git' && args[0] === 'push') { pushFails = false; return { status: 1, stdout: '', stderr: 'network down' }; }
      return s.deps.run(command, args, options);
    };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, { ...s.deps, run }), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_TAG_FAILED';
    });
    assert.equal(readReceipt(receiptPath).stage, 'tag-pending');
    s.make.working.set('src/main.tsx', Buffer.from('a designer edit\n'));
    s.make.commitVersion();
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(verified.stage, 'deployed');
    assert.equal(verified.outcome, 'ok');
    assert.equal(verified.verification, 'saved-clean-tree-matched');
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    landChange(s, { 'src/App.tsx': 'v3\n' });
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_AHEAD', /make rescue/);
  });

  // A normal deploy whose tag push failed once: its receipt is at tag-pending.
  const tagPending = async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let pushFails = true;
    const run = (command, args, options) => {
      if (pushFails && command === 'git' && args[0] === 'push') { pushFails = false; return { status: 1, stdout: '', stderr: 'network down' }; }
      return s.deps.run(command, args, options);
    };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, { ...s.deps, run }), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_TAG_FAILED';
    });
    assert.equal(readReceipt(receiptPath).stage, 'tag-pending');
    return { s, receiptPath, verify: () => deployVerify(s.make, { ...s.opts, receiptPath }, s.deps) };
  };

  it('verify keeps a pending tag while the sandbox head is behind the saved pointer, then pushes it once head is back', async t => {
    const { s, receiptPath, verify } = await tagPending(t);
    const deployed = s.make.savedVersion;
    s.make.working.set('src/main.tsx', Buffer.from('a designer edit\n'));
    s.make.commitVersion();
    const saved = s.make.savedVersion;
    s.make.head = deployed;
    await refuses(verify(), 'DEPLOY_VERIFY_FAILED', /head \w+ is not its saved pointer \w+ and its checkpoint metadata is missing.*stays at tag-pending/);
    assert.equal(readReceipt(receiptPath).stage, 'tag-pending');
    assert.deepEqual(s.p.tags(), []);
    s.make.head = saved;
    assert.equal((await verify()).stage, 'deployed');
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
  });

  it('verify keeps a pending tag through an unsaved Make edit and pushes it after the edit is saved', async t => {
    const { s, receiptPath, verify } = await tagPending(t);
    const reload = s.make.reloadPage.bind(s.make);
    // The older plain-save model can have an unsaved write with HEAD ahead of the saved pointer.
    s.make.reloadPage = async () => { s.make.calls.push(['reload']); return { reloaded: true }; };
    s.make.working.set('src/main.tsx', Buffer.from('an unsaved designer edit\n'));
    s.make.head = 'e'.repeat(40);
    await refuses(verify(), 'DEPLOY_VERIFY_FAILED', /unsaved change.*stays at tag-pending/);
    assert.equal(readReceipt(receiptPath).stage, 'tag-pending');
    assert.deepEqual(s.p.tags(), []);
    s.make.commitVersion();
    s.make.reloadPage = reload;
    const verified = await verify();
    assert.equal(verified.stage, 'deployed');
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
  });

  it('treats its own tag as pushed when the push reported failure after GitHub took it', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let dropOnce = true;
    const run = (command, args, options) => {
      const result = s.deps.run(command, args, options);
      if (dropOnce && command === 'git' && args[0] === 'push' && result.status === 0) { dropOnce = false; return { status: 1, stdout: '', stderr: 'connection reset' }; }
      return result;
    };
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, { ...s.deps, run });
    assert.equal(applied.stage, 'deployed');
    assert.equal(applied.outcome, 'ok');
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
  });

  it('verify finishes a tag-pending receipt whose earlier push did land', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let pushes = 0;
    let hideTags = false;
    const run = (command, args, options) => {
      if (command === 'git' && args[0] === 'push' && pushes++ === 0) {
        s.deps.run(command, args, options);
        hideTags = true;
        return { status: 1, stdout: '', stderr: 'connection reset' };
      }
      if (hideTags && command === 'git' && args[0] === 'ls-remote') { hideTags = false; return { status: 0, stdout: '', stderr: '' }; }
      return s.deps.run(command, args, options);
    };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, { ...s.deps, run }), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_TAG_FAILED';
    });
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(verified.stage, 'deployed');
    assert.equal(verified.outcome, 'ok');
  });

  it('verify records saved-drift when Make moved past a saved version whose drift check could not run', async t => {
    const s = setup(t);
    landChange(s);
    const first = await deployPlan(s.make, s.opts, s.deps);
    await deployApply(s.make, { ...s.opts, planPath: first.planPath }, s.deps);
    landChange(s, { 'src/App.tsx': 'v3\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const status = s.make.projectStatus.bind(s.make);
    s.make.projectStatus = async () => {
      if (s.make.calls.at(-1)?.[0] === 'save') { s.make.projectStatus = status; throw new Error('Make operation timed out.'); }
      return status();
    };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_DRIFT';
    });
    assert.equal(readReceipt(receiptPath).stage, 'saved');
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_UNFINISHED', /--verify/);
    s.make.working.set('src/main.tsx', Buffer.from('a designer edit\n'));
    s.make.commitVersion();
    await refuses(deployVerify(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_VERIFY_FAILED', /moved past version/);
    const receipt = readReceipt(receiptPath);
    assert.equal(receipt.stage, 'saved-drift');
    assert.equal(receipt.outcome, 'uncertain');
    assert.equal(receipt.makeAfter.versionNumber, 5);
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_MAKE_AHEAD', /make rescue/);
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
  });

  it('reports a verify that finds Make no longer holding the deploy', async t => {
    const s = setup(t);
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    s.make.working.set('src/App.tsx', Buffer.from('changed later\n'));
    s.make.commitVersion();
    await refuses(deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps), 'DEPLOY_VERIFY_FAILED', /no longer holds/);
    assert.equal(readReceipt(applied.receiptPath).outcome, 'ok');
  });
});

describe('make deploy with dependency changes and Make\'s own install', () => {
  const NEW_PKG = { ...PKG, dependencies: { react: '^19.0.0' } };
  // Make holds a consistent lockfile; main changes package.json, its lockfile
  // and one source file. Make's install rewrites the lockfile for whatever
  // package.json it then holds, as `install(pkg)` decides.
  const dependencyChange = (t, install = pkg => ({ 'pnpm-lock.yaml': lockFor(pkg) })) => {
    const files = { ...BASE, 'pnpm-lock.yaml': lockFor(PKG) };
    const s = setup(t, { files });
    s.make.install = install;
    landChange(s, { 'package.json': NEW_PKG, 'pnpm-lock.yaml': lockFor(NEW_PKG), 'src/App.tsx': 'v2\n' });
    return s;
  };
  const lock = s => s.make.working.get('pnpm-lock.yaml').toString();

  it('completes a deploy whose lockfile write makes Make reinstall and revert the lockfile', async t => {
    const s = dependencyChange(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.equal(s.make.saved.get('pnpm-lock.yaml').toString(), lockFor(NEW_PKG));
    assert.equal(s.make.saved.get('package.json').toString(), text(NEW_PKG));
    assert.deepEqual(s.make.calls.filter(([kind]) => kind === 'save').length, 1);
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
    assert.match(verified.summary, /Verified after a fresh reload/);
  });

  // L1: Make's install has already replaced the lockfile when package.json's idle wait ends; the lockfile
  // write starts from the hash that wait read, so it is not refused and no re-read is needed first.
  it('writes the lockfile from the hash Make holds after its install, with no refused attempt and no re-read', async t => {
    const s = dependencyChange(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const planned = plan.files.find(file => file.path === 'pnpm-lock.yaml');
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    const lockWrites = s.make.expectations.filter(([path]) => path === 'pnpm-lock.yaml');
    assert.equal(lockWrites.length, 1, 'one lockfile write attempt, none refused');
    assert.equal(lockWrites[0][1], sha256(text(lockFor(NEW_PKG))), 'the lockfile write starts from the hash Make held after its install');
    assert.notEqual(lockWrites[0][1], planned.beforeSha256, 'not the plan\'s before hash');
    const calls = s.make.calls.map(([kind, path]) => (kind === 'write' ? `write ${path}` : kind));
    const lockAt = calls.indexOf('write pnpm-lock.yaml');
    const entryAt = calls.indexOf('write src/App.tsx', lockAt);
    assert.ok(lockAt > calls.indexOf('write package.json') && entryAt > lockAt, 'package.json, then the lockfile, then the entry file');
    assert.ok(!calls.slice(calls.indexOf('write package.json'), entryAt).includes('status'), 'no whole-project re-read from the package.json write through the lockfile write to the entry file write');
    assert.equal(s.make.saved.get('pnpm-lock.yaml').toString(), lockFor(NEW_PKG));
    assert.equal(s.make.saved.get('package.json').toString(), text(NEW_PKG));
  });

  it('keeps the refuse, wait and re-read path when the lockfile moves again after the idle probe', async t => {
    const s = dependencyChange(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let once = true;
    s.make.hooks.beforeWrite = path => {
      if (path !== 'pnpm-lock.yaml' || !once) return;
      once = false;
      s.make.working.set('pnpm-lock.yaml', Buffer.from('moved after the probe\n'));
    };
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    const lockWrites = s.make.expectations.filter(([path]) => path === 'pnpm-lock.yaml');
    assert.equal(lockWrites[0][1], sha256(text(lockFor(NEW_PKG))), 'the first attempt used the probe\'s hash and was refused');
    assert.equal(lockWrites[1][1], sha256('moved after the probe\n'), 'the retry starts from the hash of the fresh read');
    assert.equal(s.make.saved.get('pnpm-lock.yaml').toString(), lockFor(NEW_PKG));
  });

  // R6: with nothing written after the lockfile, reconcile's own wait is the only one.
  it('waits for Make once after the last dependency write, not twice', async t => {
    const s = setup(t, { files: { ...BASE, 'pnpm-lock.yaml': lockFor(PKG) } });
    s.make.install = pkg => ({ 'pnpm-lock.yaml': lockFor(pkg) });
    landChange(s, { 'package.json': NEW_PKG, 'pnpm-lock.yaml': lockFor(NEW_PKG) });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.files.map(file => file.path), ['package.json', 'pnpm-lock.yaml']);
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    const calls = s.make.calls.map(([kind, path]) => (kind === 'write' ? `write ${path}` : kind));
    const from = calls.indexOf('write pnpm-lock.yaml');
    const next = calls.indexOf('status', from);
    const between = calls.slice(from + 1, next);
    // A wait after a dependency write is the same run of probes each time (Make's install lands, then two that agree):
    // the one after package.json is the measure, and only that many follow the lockfile write before reconcile's re-read.
    const afterPackage = calls.slice(calls.indexOf('write package.json') + 1, from);
    assert.ok(afterPackage.length > 0 && afterPackage.every(kind => kind === 'idle'));
    assert.deepEqual(between, afterPackage, 'one idle wait between the lockfile write and the next re-read');
  });

  it('does not replay a confirmed lockfile write whose tracker settlement timed out', async t => {
    const s = dependencyChange(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let once = true;
    s.make.hooks.afterWrite = path => {
      if (path !== 'pnpm-lock.yaml' || !once) return;
      once = false;
      throw Object.assign(new Error('Make pending tracker did not settle before the operation deadline.'),
        { code: 'MAKE_TRACKER_UNSETTLED', confirmedWrite: { path } });
    };
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.deepEqual(s.make.writes.filter(([kind]) => kind === 'write').map(([, path]) => path),
      ['src/App.tsx', 'package.json', 'pnpm-lock.yaml', 'src/App.tsx'], 'the unwired entry file first, the lockfile once (no refused first attempt: it starts from the hash Make holds), the entry file last');
    assert.equal(s.make.saved.get('pnpm-lock.yaml').toString(), lockFor(NEW_PKG));
  });

  it('waits and re-checks when Make\'s install lands under a write, then retries that path', async t => {
    const s = dependencyChange(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    // A reaction lands while src/App.tsx is written: the listed pending set
    // changes (package.json) and the lockfile is neither main's nor Make's.
    let once = true;
    s.make.hooks.beforeWrite = path => {
      if (path === 'src/App.tsx' && once) {
        once = false;
        s.make.install = () => ({ 'package.json': NEW_PKG, 'pnpm-lock.yaml': 'regenerated by Make\n' });
        s.make.installing = true;
      }
      else s.make.install = pkg => ({ 'pnpm-lock.yaml': lockFor(pkg) });
    };
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.deepEqual(s.make.writes.filter(([kind]) => kind === 'write').map(([, path]) => path),
      ['src/App.tsx', 'src/App.tsx', 'package.json', 'pnpm-lock.yaml', 'src/App.tsx']);
    assert.equal(s.make.saved.get('package.json').toString(), text(NEW_PKG));
    assert.equal(s.make.saved.get('pnpm-lock.yaml').toString(), lockFor(NEW_PKG));
  });

  it('writes a regenerated lockfile again once Make is idle, and stops when Make keeps changing it', async t => {
    // Make resolves the new package.json to a lockfile other than main's.
    const s = dependencyChange(t, pkg => ({ 'pnpm-lock.yaml': pkg.equals(Buffer.from(text(NEW_PKG))) ? `${lockFor(pkg)}# make resolved\n` : lockFor(pkg) }));
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED', error.message);
      assert.match(error.message, /keeps changing \["pnpm-lock\.yaml"\]/);
      receiptPath = error.receiptPath;
      return true;
    });
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 0, 'never saves');
    assert.ok(s.make.writes.filter(([, path]) => path === 'pnpm-lock.yaml').length > 2, 'the lockfile was written again');
    assert.equal(readReceipt(receiptPath).stage, 'written');
    // Abort restores everything, including the lockfile Make regenerated.
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    for (const [path, bytes] of s.make.saved) assert.ok(s.make.working.get(path).equals(bytes), path);
  });

  // The Hinge failure: the lockfile was written, Make's install regenerated
  // it, and a later write stopped. Nothing was saved.
  const regeneratedAfterStop = async t => {
    const s = dependencyChange(t, null);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => {
      if (path === 'package.json') {
        s.make.working.set('pnpm-lock.yaml', Buffer.from('regenerated by Make\n'));
        throw new Error('Make operation timed out.');
      }
    };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED', error.message);
      receiptPath = error.receiptPath;
      return true;
    });
    s.make.hooks.beforeWrite = null;
    assert.equal(lock(s), 'regenerated by Make\n');
    return { s, receiptPath };
  };

  it('aborts over a planned lockfile Make regenerated, restoring it from its backup', async t => {
    const { s, receiptPath } = await regeneratedAfterStop(t);
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.deepEqual([...s.make.working.keys()].sort(), [...s.make.saved.keys()].sort());
    for (const [path, bytes] of s.make.saved) assert.ok(s.make.working.get(path).equals(bytes), path);
    assert.ok(readReceipt(receiptPath).restored.includes('pnpm-lock.yaml'));
  });

  it('restores package.json before the lockfile and waits out both install reactions', async t => {
    const s = dependencyChange(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === 'pnpm-lock.yaml') throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_WRITE_FAILED';
    });
    s.make.hooks.beforeWrite = null;
    const start = s.make.calls.length;
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.deepEqual(s.make.calls.slice(start).filter(([kind]) => kind === 'write').map(([, path]) => path),
      ['src/App.tsx', 'package.json', 'pnpm-lock.yaml']);
    assert.equal((await s.make.projectStatus()).workingTree, readReceipt(receiptPath).makeBefore.tree);
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 0);
  });

  it('records a lockfile restore whose write landed before it reported an error', async t => {
    const s = dependencyChange(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === 'pnpm-lock.yaml') throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      receiptPath = error.receiptPath;
      return error.code === 'DEPLOY_WRITE_FAILED';
    });
    s.make.hooks.beforeWrite = path => {
      if (path === 'pnpm-lock.yaml') {
        s.make.working.set(path, s.make.saved.get(path));
        throw new Error('Make operation timed out.');
      }
    };
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.equal(lock(s), s.make.saved.get('pnpm-lock.yaml').toString());
    assert.deepEqual(new Set(readReceipt(receiptPath).restored), new Set(['src/App.tsx', 'package.json', 'pnpm-lock.yaml']));
  });

  it('resumes over a planned lockfile Make regenerated', async t => {
    const { s, receiptPath } = await regeneratedAfterStop(t);
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(resumed.outcome, 'ok');
    assert.equal(s.make.saved.get('pnpm-lock.yaml').toString(), lockFor(NEW_PKG));
    assert.equal(s.make.saved.get('package.json').toString(), text(NEW_PKG));
  });

  it('resumes over a lockfile Make\'s install already set to main\'s, writing it through the client', async t => {
    const s = dependencyChange(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === 'pnpm-lock.yaml') throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => {
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED', error.message);
      receiptPath = error.receiptPath;
      return true;
    });
    s.make.hooks.beforeWrite = null;
    assert.equal(lock(s), lockFor(NEW_PKG));
    assert.ok(!s.make.clientWrote.has('pnpm-lock.yaml'));
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(resumed.outcome, 'ok');
    assert.equal(s.make.saved.get('pnpm-lock.yaml').toString(), lockFor(NEW_PKG));
    assert.equal(s.make.saved.get('package.json').toString(), text(NEW_PKG));
  });

  it('names an unbacked lockfile that keeps the working tree different, and finishes once Make holds the saved lockfile', async t => {
    const s = dependencyChange(t);
    s.make.saved.set('package.json', Buffer.from(text(NEW_PKG)));
    s.make.working = new Map(s.make.saved);
    s.make.working.set('pnpm-lock.yaml', Buffer.from(lockFor(NEW_PKG)));
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === 'pnpm-lock.yaml') throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => { receiptPath = error.receiptPath; return true; });
    s.make.hooks.beforeWrite = null;
    assert.ok(!readReceipt(receiptPath).completedWrites.some(write => write.path === 'pnpm-lock.yaml'), 'main\'s lockfile is not backed up as the original');
    const status = await s.make.projectStatus();
    const message = new RegExp(`differs from saved tree ${readReceipt(receiptPath).makeBefore.tree} in pnpm-lock\\.yaml \\(working sha256 ${status.workingSha256.get('pnpm-lock.yaml')}, ` +
      `saved blob ${status.makeFlat.get('pnpm-lock.yaml').blob}\\)\\. The receipt has no backup of it.*check make status\\. If the lockfile still differs, restore saved version .* from Make's version history; do not edit the lockfile by hand\\. Once the lockfile matches the saved version again, run --abort once more to close the receipt\\.`);
    for (let run = 1; run <= 2; run++) {
      await assert.rejects(deployAbort(s.make, { receiptPath }, s.deps), error => {
        assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, /Run --abort again/);
        return true;
      });
    }
    assert.equal(readReceipt(receiptPath).stage, 'writing');
    assert.deepEqual(readReceipt(receiptPath).restored, ['src/App.tsx']);
    assert.equal(lock(s), lockFor(NEW_PKG));
    for (const [path, bytes] of s.make.saved) if (path !== 'pnpm-lock.yaml') assert.ok(s.make.working.get(path).equals(bytes), path);
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_UNFINISHED');
    s.make.working.set('pnpm-lock.yaml', s.make.saved.get('pnpm-lock.yaml'));
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.equal((await s.make.projectStatus()).workingTree, readReceipt(receiptPath).makeBefore.tree);
  });

  it('still refuses unplanned content in a non-dependency file, a path outside the plan, or a lockfile with no backup', async t => {
    const { s, receiptPath } = await regeneratedAfterStop(t);
    s.make.working.set('src/App.tsx', Buffer.from('someone typed here\n'));
    await refuses(deployAbort(s.make, { receiptPath }, s.deps), 'DEPLOY_RECEIPT', /neither started from nor planned in \["src\/App\.tsx"\]/);
    await refuses(deployResume(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_RECEIPT', /Inspect it by hand/);
    s.make.working.set('src/App.tsx', Buffer.from('v2\n'));
    s.make.working.set('src/main.tsx', Buffer.from('outside the plan\n'));
    await refuses(deployAbort(s.make, { receiptPath }, s.deps), 'DEPLOY_MAKE_AHEAD');
    await refuses(deployResume(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_MAKE_AHEAD');

    // The lockfile's start was backed up before any write; without that
    // backup abort refuses rather than guess.
    const n = dependencyChange(t, null);
    const plan = await deployPlan(n.make, n.opts, n.deps);
    n.make.hooks.beforeWrite = path => { if (path === 'src/App.tsx') throw new Error('Make operation timed out.'); };
    let early;
    await assert.rejects(deployApply(n.make, { ...n.opts, planPath: plan.planPath }, n.deps), error => { early = error.receiptPath; return true; });
    n.make.hooks.beforeWrite = null;
    assert.ok(readReceipt(early).completedWrites.some(write => write.path === 'pnpm-lock.yaml' && write.backupOnly));
    rmSync(join(n.p.home, '.figma-cli', 'deploys', 'backups'), { recursive: true, force: true });
    n.make.working.set('pnpm-lock.yaml', Buffer.from('regenerated by Make\n'));
    const writes = n.make.writes.length;
    await refuses(deployAbort(n.make, { receiptPath: early }, n.deps), 'DEPLOY_RECEIPT', /No backup of pnpm-lock\.yaml/);
    assert.equal(n.make.writes.length, writes, 'nothing was changed');
  });

  it('plans from a version that kept the old lockfile while Make\'s install holds main\'s, and saves it through the client', async t => {
    const s = dependencyChange(t);
    // Make saved main's package.json with the old lockfile; its install then
    // put main's lockfile in the working copy, unsaved and unlisted.
    s.make.saved.set('package.json', Buffer.from(text(NEW_PKG)));
    s.make.saved.set('src/App.tsx', Buffer.from('v2\n'));
    s.make.working = new Map(s.make.saved);
    s.make.working.set('pnpm-lock.yaml', Buffer.from(lockFor(NEW_PKG)));
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.files, [{ path: 'pnpm-lock.yaml', op: 'modify' }]);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.equal(s.make.saved.get('pnpm-lock.yaml').toString(), lockFor(NEW_PKG));
    // Any other lockfile content in the working copy is still an edit.
    const other = dependencyChange(t);
    other.make.working.set('pnpm-lock.yaml', Buffer.from('typed in Make\n'));
    await refuses(deployPlan(other.make, other.opts, other.deps), 'DEPLOY_MAKE_AHEAD', /pnpm-lock\.yaml/);
  });

  it('stops when Make\'s reaction under a write changes a path outside the plan', async t => {
    const s = dependencyChange(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => {
      if (path === 'src/App.tsx') { s.make.install = () => ({ 'src/main.tsx': 'changed by Make\n' }); s.make.installing = true; }
    };
    await refuses(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), 'DEPLOY_MAKE_AHEAD', /outside the deploy \["src\/main\.tsx"\]/);
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 0);
  });
});

// The LMA shape: main carries repo-only development files, Make carries
// Make-only template files at the root, and main's deploy ignore list names both.
const MAKE_ONLY = { 'AGENTS.md': '# Make agent notes\n', 'CLAUDE.md': '# Make claude notes\n', '.gitattributes': '* text=auto\n', '.mise.toml': '[tools]\n' };
const REPO_DEV = { 'README.md': '# proto\n', 'playwright.config.ts': 'export default {};\n', 'playwright.pages.config.ts': 'export default {};\n',
  'docs/guide.md': '# guide\n', 'docs/deep/notes.md': '# notes\n', 'scripts/check.sh': 'echo ok\n', 'tests/app.spec.ts': 'test();\n' };
const IGNORE = '# Repo-only development files\n/docs/\n/scripts/\n/tests/\n/README.md\n/playwright*.config.ts\n\n' +
  '# Make-only template files\n/.gitattributes\n/.mise.toml\n/AGENTS.md\n/CLAUDE.md\n';
const ignoredSetup = t => setup(t, { makeFiles: { ...BASE, ...MAKE_ONLY } });

describe('make deploy ignore list', () => {
  it('matches gitignore-style patterns on a path or any of its folders, and always the list itself', () => {
    const ignored = ignoreMatcher(ignorePatterns(Buffer.from(IGNORE)));
    for (const path of ['docs/guide.md', 'docs/deep/notes.md', 'tests/app.spec.ts', 'README.md', 'playwright.config.ts', 'playwright.shell.config.ts',
      'AGENTS.md', '.mise.toml', DEPLOY_IGNORE]) assert.equal(ignored(path), true, path);
    for (const path of ['src/docs/x.md', 'src/README.md', 'src/AGENTS.md', 'docsite/a.md', 'package.json', 'src/App.tsx', PROJECT_MARKER]) {
      assert.equal(ignored(path), false, path);
    }
    const unanchored = ignoreMatcher(['docs/', '*.md', '!keep.md']);
    assert.equal(unanchored('src/docs/a.ts'), true);
    assert.equal(unanchored('src/keep.md'), false);
    assert.equal(ignoreMatcher([])('docs/a.md'), false);
    assert.throws(() => ignorePatterns(Buffer.from([0xff, 0xfe, 0x00])), error => error.code === 'DEPLOY_IGNORE');
  });

  it('reads a list saved with a UTF-8 byte order mark', () => {
    const patterns = ignorePatterns(Buffer.from(`\uFEFF/docs/\n/AGENTS.md\n`));
    assert.deepEqual(patterns, ['/docs/', '/AGENTS.md']);
    assert.equal(ignoreMatcher(patterns)('docs/guide.md'), true);
    assert.deepEqual(ignorePatterns(Buffer.from(`\uFEFF# comment\n/docs/\n`)), ['/docs/']);
  });

  it('never writes or deletes Make\'s own .figma/make config or files under .figma/design-context', async t => {
    const MAKE_CONFIG = { '.figma/make/dev.json': '{"dev":1}\n', '.figma/make/site.json': '{"site":1}\n' };
    const s = setup(t, { makeFiles: { ...BASE, ...MAKE_CONFIG } });
    landChange(s, { '.figma/design-context/x.json': '{"x":1}\n', 'src/App.tsx': 'v2\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.files, [{ path: 'src/App.tsx', op: 'modify' }]);
    const reason = path => plan.excluded.find(entry => entry.path === path)?.reason;
    for (const path of Object.keys(MAKE_CONFIG)) assert.match(reason(path), /Make manages its own config/, path);
    assert.match(reason('.figma/design-context/x.json'), /never deployed/);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.ok(!s.make.writes.some(([, path]) => String(path).startsWith('.figma/')), 'nothing under .figma is written or deleted');
    for (const [path, content] of Object.entries(MAKE_CONFIG)) assert.equal(s.make.saved.get(path).toString(), content, `Make keeps ${path}`);
    assert.equal(s.make.saved.has('.figma/design-context/x.json'), false);
    const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
    assert.equal(verified.verification, 'saved-clean-tree-matched, fresh-sandbox-verified');
  });

  it('refuses the LMA shape without a list, exactly as before', async t => {
    const s = ignoredSetup(t);
    landChange(s, { ...REPO_DEV, 'src/App.tsx': 'v2\n' });
    await assert.rejects(deployPlan(s.make, s.opts, s.deps), error => {
      assert.equal(error.code, 'DEPLOY_UNSUPPORTED_PATH');
      assert.deepEqual(error.paths, [...Object.keys(MAKE_ONLY), ...Object.keys(REPO_DEV)].sort());
      return true;
    });
    assert.deepEqual(s.make.writes, []);
  });

  it('plans, applies, verifies and redeploys with excluded paths left as they are on each side', async t => {
    const s = ignoredSetup(t);
    const sha = landChange(s, { ...REPO_DEV, [DEPLOY_IGNORE]: IGNORE, 'src/App.tsx': 'v2\n', 'src/old.ts': null });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.files, [{ path: 'src/old.ts', op: 'delete' }, { path: 'src/App.tsx', op: 'modify' }]);
    assert.equal(plan.excludedCount, 12);
    assert.deepEqual(plan.excluded.map(entry => entry.path), [DEPLOY_IGNORE, ...Object.keys(MAKE_ONLY), ...Object.keys(REPO_DEV)].sort());
    const reason = path => plan.excluded.find(entry => entry.path === path).reason;
    assert.match(reason('docs/guide.md'), /stays in the repo, never created in Make/);
    assert.match(reason('AGENTS.md'), /Make keeps its own, never deleted/);
    assert.match(reason(DEPLOY_IGNORE), /ignore list stays in the repo/);
    assert.equal(plan.ignore.path, DEPLOY_IGNORE);
    assert.ok(plan.ignore.patterns.includes('/docs/') && !plan.ignore.patterns.some(line => line.startsWith('#')));
    assert.match(plan.summary, /12 excluded path\(s\) stay as they are on each side/);

    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.outcome, 'ok');
    assert.equal(applied.excludedCount, 12);
    assert.deepEqual(s.make.writes.map(([kind, path]) => [kind, path]), [['write', 'src/App.tsx'], ['delete', 'src/old.ts'], ['write', 'src/App.tsx'], ['save', `deploy ${sha.slice(0, 7)}`]]);
    for (const [path, content] of Object.entries(MAKE_ONLY)) assert.equal(s.make.saved.get(path).toString(), content, `Make keeps ${path}`);
    assert.ok(![...s.make.saved.keys()].some(path => path in REPO_DEV || path === DEPLOY_IGNORE), 'Make never gets repo-only files');
    const receipt = readReceipt(applied.receiptPath);
    assert.equal(receipt.excludedCount, 12);
    assert.equal(receipt.excluded.length, 12);
    const message = sh(s.p.origin, 'cat-file', 'tag', 'make-deploy/0');
    assert.equal(JSON.parse(message.slice(message.indexOf('{'))).excludedCount, 12);

    const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
    assert.equal(verified.verification, 'saved-clean-tree-matched, fresh-sandbox-verified');

    // The tag's tree holds docs/ and no AGENTS.md: still not make-ahead.
    const again = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(again.base.tag, 'make-deploy/0');
    assert.equal(again.counts.add + again.counts.modify + again.counts.delete, 0);
    assert.match(again.summary, /nothing to deploy\. 12 excluded/);
    landChange(s, { 'src/App.tsx': 'v3\n', 'docs/guide.md': '# guide v2\n', 'tests/more.spec.ts': 'more();\n' });
    const second = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(second.files, [{ path: 'src/App.tsx', op: 'modify' }]);
    const done = await deployApply(s.make, { ...s.opts, planPath: second.planPath }, s.deps);
    assert.equal(done.tag.name, 'make-deploy/1');
  });

  it('still refuses every unsupported path the list does not name', async t => {
    const s = ignoredSetup(t);
    landChange(s, { ...REPO_DEV, [DEPLOY_IGNORE]: '/docs/\n/AGENTS.md\n', 'NOTES.md': '# root\n', 'tools/run.ts': 'x\n' });
    await assert.rejects(deployPlan(s.make, s.opts, s.deps), error => {
      assert.equal(error.code, 'DEPLOY_UNSUPPORTED_PATH');
      assert.deepEqual(error.paths, ['.gitattributes', '.mise.toml', 'CLAUDE.md', 'NOTES.md', 'README.md', 'playwright.config.ts',
        'playwright.pages.config.ts', 'scripts/check.sh', 'tests/app.spec.ts', 'tools/run.ts']);
      return true;
    });
    const bad = ignoredSetup(t);
    landChange(bad, { [DEPLOY_IGNORE]: Buffer.from([0xff, 0xfe, 0x00]) });
    await refuses(deployPlan(bad.make, bad.opts, bad.deps), 'DEPLOY_IGNORE', /not UTF-8/);
    assert.deepEqual([...s.make.writes, ...bad.make.writes], []);
  });

  it('meets the guards again when main drops a pattern after a deploy', async t => {
    const s = ignoredSetup(t);
    landChange(s, { ...REPO_DEV, [DEPLOY_IGNORE]: IGNORE, 'src/App.tsx': 'v2\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    landChange(s, { [DEPLOY_IGNORE]: IGNORE.replace('/AGENTS.md\n', '') });
    // AGENTS.md was outside the last deploy, so it is not make-ahead; deleting it is a root delete.
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_UNSUPPORTED_PATH', /\["AGENTS\.md"\]/);
  });

  it('resumes an interrupted deploy and checks drift without the excluded paths', async t => {
    const s = ignoredSetup(t);
    landChange(s, { ...REPO_DEV, [DEPLOY_IGNORE]: IGNORE, 'src/App.tsx': 'v2\n', 'src/Card.tsx': 'card\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = path => { if (path === 'src/Card.tsx') throw new Error('Make operation timed out.'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => { receiptPath = error.receiptPath; return error.code === 'DEPLOY_WRITE_FAILED'; });
    s.make.hooks.beforeWrite = null;
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(resumed.stage, 'deployed');
    const receipt = readReceipt(receiptPath);
    const status = await s.make.projectStatus();
    const mainFlat = new Map([...status.makeFlat, ...Object.keys(REPO_DEV).map(path => [path, { mode: '100644', blob: 'f'.repeat(40) }])]);
    for (const path of Object.keys(MAKE_ONLY)) mainFlat.delete(path);
    assert.deepEqual(driftProblems(status, receipt, mainFlat), []);
    // A Make-only file the list names, added later, is outside the check too; any other path is not.
    for (const flat of [status.makeFlat, status.workingFlat]) flat.set('scripts/later.sh', { mode: '100644', blob: 'e'.repeat(40) });
    assert.deepEqual(driftProblems(status, receipt, mainFlat), []);
    // Make's own config may differ from the saved copy; any other unsaved path may not.
    status.workingFlat.set('.figma/make/site.json', { mode: '100644', blob: 'd'.repeat(40) });
    assert.deepEqual(driftProblems(status, receipt, mainFlat), []);
    assert.match(driftProblems(status, { ...receipt, mode: 'override-make' }, mainFlat).join(), /unsaved path\(s\).*\.figma\/make\/site\.json/);
    status.workingFlat.set('src/unsaved.ts', { mode: '100644', blob: 'd'.repeat(40) });
    assert.match(driftProblems(status, receipt, mainFlat).join(), /unsaved path\(s\) \["src\/unsaved\.ts"\]/);
    status.workingFlat.delete('src/unsaved.ts');
    for (const flat of [status.makeFlat, status.workingFlat]) flat.set('src/extra.ts', { mode: '100644', blob: 'e'.repeat(40) });
    assert.match(driftProblems(status, receipt, mainFlat).join(), /src\/extra\.ts/);
  });
});

// The LMA deploy (figma-cli 8c9f907): Make's only public/ file is deleted
// while main adds files below public/. Run first, that delete dropped public/
// from Make's tree and every later public/ create refused.
describe('make deploy across a top-level folder it empties', () => {
  const FONT = { 'public/fonts/OFL.txt': 'SIL Open Font License\n', 'public/fonts/inter.css': '@font-face { font-family: Inter; }\n' };
  const CHANGE = { '.github/workflows/build.yml': 'on: push\n', 'src/App.tsx': 'export const App = () => "v2";\n', 'public/favicon.svg': null, ...FONT };
  const start = t => {
    const s = setup(t, { files: { ...BASE, 'public/favicon.svg': '<svg/>\n' } });
    landChange(s, CHANGE);
    return s;
  };
  // The receipt 8c9f907 left: its order ran the delete before the public/
  // adds, and the first of those refused once public/ was gone.
  const lmaReceipt = async t => {
    const s = start(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.beforeWrite = () => { throw new Error('stopped before the old write order'); };
    let receiptPath;
    await assert.rejects(deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps), error => { receiptPath = error.receiptPath; return true; });
    s.make.hooks.beforeWrite = null;
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    const backupDir = join(s.p.home, '.figma-cli', 'deploys', 'backups', receipt.deployId);
    const done = [];
    for (const path of ['.github/workflows/build.yml', 'src/App.tsx', 'public/favicon.svg']) {
      const file = receipt.plan.files.find(item => item.path === path);
      const result = file.op === 'delete'
        ? await s.make.deleteDurable(path, { expectedSha256: file.beforeSha256, backupDir })
        : await s.make.writeDurable(path, CHANGE[path], { expectedSha256: file.beforeSha256 ?? undefined, backupDir });
      done.push({ path, op: file.op, backupPath: result.backupPath ?? null });
    }
    await assert.rejects(s.make.writeDurable('public/fonts/OFL.txt', FONT['public/fonts/OFL.txt'], { backupDir }),
      /cannot prove public\/fonts\/OFL\.txt absent: only files below an existing top-level folder/);
    receipt.completedWrites = done;
    receipt.error = 'Make cannot prove public/fonts/OFL.txt absent: only files below an existing top-level folder can be created or deleted.';
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    assert.ok(![...s.make.working.keys()].some(path => path.startsWith('public/')));
    return { s, receiptPath };
  };

  it('applies the adds below the folder before deleting its only file, and keeps dependency files last', async t => {
    const s = start(t);
    const pkg = `${JSON.stringify({ ...PKG, version: '2.0.0' }, null, 2)}\n`;
    s.p.land({ 'package.json': pkg });
    s.p.pull();
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.counts, { add: 3, modify: 2, delete: 1 });
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.stage, 'deployed');
    assert.deepEqual(s.make.writes.filter(([kind]) => kind !== 'save').map(([kind, path]) => `${kind} ${path}`), [
      'write src/App.tsx', 'write .github/workflows/build.yml', 'write public/fonts/OFL.txt', 'write public/fonts/inter.css',
      'delete public/favicon.svg', 'write package.json', 'write src/App.tsx']);
    assert.deepEqual([...s.make.saved.keys()].filter(path => path.startsWith('public/')).sort(), Object.keys(FONT).sort());
  });

  it('resumes the receipt whose delete emptied the folder and creates every file below it', async t => {
    const { s, receiptPath } = await lmaReceipt(t);
    const before = s.make.writes.length;
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.equal(resumed.outcome, 'ok');
    assert.deepEqual(s.make.writes.slice(before).filter(([kind]) => kind !== 'save').map(([kind, path]) => `${kind} ${path}`),
      ['write public/fonts/OFL.txt', 'write public/fonts/inter.css']);
    for (const [path, content] of Object.entries(FONT)) assert.equal(s.make.saved.get(path).toString(), content);
    assert.equal(s.make.saved.has('public/favicon.svg'), false);
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    assert.equal((await deployVerify(s.make, { ...s.opts, receiptPath }, s.deps)).outcome, 'ok');
  });

  it('aborts the receipt, restoring the deleted file into the emptied folder before the adds go', async t => {
    const { s, receiptPath } = await lmaReceipt(t);
    const before = s.make.writes.length;
    const aborted = await deployAbort(s.make, { receiptPath }, s.deps);
    assert.equal(aborted.outcome, 'aborted');
    assert.deepEqual(s.make.writes.slice(before).map(([kind, path]) => `${kind} ${path}`),
      ['write public/favicon.svg', 'write src/App.tsx', 'delete .github/workflows/build.yml']);
    assert.deepEqual(s.make.changed(), []);
    assert.equal(s.make.calls.filter(([kind]) => kind === 'save').length, 0);
  });

  it('still refuses a new top-level folder and a new root file the saved base does not hold', async t => {
    const s = start(t);
    await assert.rejects(s.make.writeDurable('docs/probe.md', 'x\n', { baseFolders: ['public', 'src'] }), /cannot prove docs\/probe\.md absent/);
    await assert.rejects(s.make.writeDurable('NOTES.md', 'x\n', { baseFolders: ['NOTES.md'] }), /cannot prove NOTES\.md absent/);
    s.p.land({ 'docs/guide.md': 'guide\n' });
    s.p.pull();
    await refuses(deployPlan(s.make, s.opts, s.deps), 'DEPLOY_UNSUPPORTED_PATH', /docs\/guide\.md/);
  });
});

describe('make deploy source size warnings', () => {
  it('warns about an oversized authored file on dry run and apply without changing the plan', async t => {
    // public/ already exists: Make cannot take a new top-level folder.
    const s = setup(t, { files: { ...BASE, 'public/themes/dark.css': 'body {}\n' } });
    const big = `${Array.from({ length: 1600 }, (_, i) => `export const v${i} = ${i};`).join('\n')}\n`;
    landChange(s, { 'src/Workspace.tsx': big, 'src/vendor/lib/Huge.tsx': big, 'public/themes/dark.css': big,
      'scripts/big.ts': big, [DEPLOY_IGNORE]: '/scripts/\n' });
    const warnings = [];
    const deps = { ...s.deps, warn: message => warnings.push(message) };
    const plan = await deployPlan(s.make, s.opts, deps);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^src\/Workspace\.tsx is large \(\d+ KB, 1,600 lines\)\. .*split it into smaller modules by feature area\.$/);
    assert.deepEqual(plan.sizeWarnings, warnings);
    assert.ok(plan.files.some(file => file.path === 'src/Workspace.tsx'), 'the large file still deploys');
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, deps);
    assert.equal(applied.stage, 'deployed');
    assert.equal(warnings.filter(w => w === warnings[0]).length, 2, 'apply warns again');
    assert.equal(warnings.length, 3);
    assert.match(warnings[2], /should reload it now/);
  });

  it('prints nothing for a project without large files', async t => {
    const s = setup(t);
    landChange(s);
    const warnings = [];
    const plan = await deployPlan(s.make, s.opts, { ...s.deps, warn: message => warnings.push(message) });
    assert.deepEqual(warnings, []);
    assert.equal(Object.hasOwn(plan, 'sizeWarnings'), false);
  });
});

// Entry files go last (2026-11-09 deploy strategy): a first deploy writes everything else, saves, then
// writes the entry files and saves; an existing app has its entry files unwired while it is updated and
// wired back last. Fake Make and local git only.
describe('make deploy entry files last', () => {
  const placeholder = path => entryPlaceholder(path);
  const FIRST = { 'package.json': PKG, 'pnpm-lock.yaml': 'lockfileVersion: 9.0\n', 'src/old.ts': 'export const old = 1;\n' };
  const firstSetup = (t, extra = {}) => setup(t, { files: { ...BASE, 'src/Card.tsx': 'export const Card = 1;\n', ...extra }, makeFiles: FIRST });
  const UPDATE = { 'src/App.tsx': 'export const App = () => "v2";\n', 'src/main.tsx': 'import { App } from "./App";\nimport "./Card";\n',
    'src/Card.tsx': 'export const Card = 1;\n', 'src/old.ts': null };
  const sequence = make => make.calls.filter(([kind]) => ['write', 'delete', 'save'].includes(kind)).map(([kind, path, paths]) => (kind === 'save' ? `save ${path} ${paths.join(',')}` : `${kind} ${path}`));
  const savedEqualsMain = s => {
    const tracked = sh(s.p.clone, 'ls-files').split('\n').filter(Boolean).sort();
    assert.deepEqual([...s.make.saved.keys()].sort(), tracked);
    for (const path of tracked) assert.equal(s.make.saved.get(path).toString(), readFileSync(join(s.p.clone, path), 'utf8'), path);
    assert.deepEqual(s.make.pending(), []);
  };
  const interruptAt = async (s, plan, path, nth = 1) => {
    let seen = 0;
    s.make.hooks.beforeWrite = target => { if (target === path && ++seen === nth) throw new Error('Make operation timed out.'); };
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED', error.message);
    s.make.hooks.beforeWrite = null;
    return error.receiptPath;
  };

  it('orders the plan by local imports (relative, dynamic, import.meta.glob), cycles by path, and puts the entry files last', async t => {
    const s = setup(t);
    landChange(s, {
      'src/App.tsx': 'import { a } from "./lib/a";\nexport const App = a;\n',
      'src/main.tsx': 'import { App } from "./App";\nimport "./util";\n',
      'src/api/index.jsx': 'import { m1 } from "../mocks/m1";\nexport default m1;\n',
      'src/lib/a.ts': 'import { b } from "./b";\nexport const a = b;\n',
      'src/lib/b.ts': 'import { a } from "./a";\nexport const b = 1;\n',
      'src/mocks/m1.ts': 'export const m1 = 1;\n',
      'src/pages/lazy.tsx': 'import { util } from "../util";\nexport default util;\n',
      'src/routes.ts': 'export const lazy = () => import("./pages/lazy");\nexport const all = import.meta.glob("./mocks/*.ts", { eager: true });\n',
      'src/util.ts': 'export const util = 1;\n',
      'src/old.ts': null,
    });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.files.map(file => file.path), ['src/lib/a.ts', 'src/lib/b.ts', 'src/mocks/m1.ts', 'src/api/index.jsx', 'src/util.ts',
      'src/pages/lazy.tsx', 'src/routes.ts', 'src/old.ts', 'src/App.tsx', 'src/main.tsx']);
    assert.deepEqual(plan.entry, { list: ['src/App.tsx', 'src/main.tsx'], files: ['src/App.tsx', 'src/main.tsx'], mode: 'unwire', unwire: ['src/App.tsx', 'src/main.tsx'] });
    assert.match(plan.summary, /unwired placeholders first and wired back last/);
  });

  it('first deploy: writes batch 1, saves it, then writes the entry files and saves again', async t => {
    const s = firstSetup(t);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(plan.entry.mode, 'two-batch');
    assert.deepEqual(plan.files.map(file => file.path), ['src/Card.tsx', 'src/App.tsx', 'src/main.tsx']);
    const hashed = [];
    const save = s.make.saveCheckedVersion.bind(s.make);
    s.make.saveCheckedVersion = (title, paths, options) => { hashed.push([...options.plannedContent.keys()]); return save(title, paths, options); };
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    // Each save's exact-hash check covers only what that save commits.
    assert.deepEqual(hashed, [['src/Card.tsx'], ['src/App.tsx', 'src/main.tsx']]);
    const sha7 = plan.mainCommit.slice(0, 7);
    assert.deepEqual(sequence(s.make), ['write src/Card.tsx', `save deploy ${sha7} (batch 1) src/Card.tsx`, 'write src/App.tsx', 'write src/main.tsx',
      `save deploy ${sha7} src/App.tsx,src/main.tsx`]);
    assert.equal(applied.stage, 'deployed');
    assert.equal(s.make.version, 5);
    savedEqualsMain(s);
    const receipt = readReceipt(applied.receiptPath);
    assert.equal(receipt.batchSaved.versionNumber, 4);
    assert.equal(receipt.makeAfter.versionNumber, 5);
    assert.deepEqual(s.p.tags(), ['make-deploy/0']);
    assert.equal((await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps)).stage, 'deployed');
  });

  it('existing app: unwires each entry file, writes the updates, wires the real entry files back, then saves once', async t => {
    const s = setup(t);
    landChange(s, UPDATE);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(plan.entry.mode, 'unwire');
    const seen = [];
    s.make.hooks.afterWrite = path => { seen.push([path, s.make.working.get(path).toString()]); };
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.deepEqual(sequence(s.make), ['write src/App.tsx', 'write src/main.tsx', 'write src/Card.tsx', 'delete src/old.ts', 'write src/App.tsx', 'write src/main.tsx',
      `save deploy ${plan.mainCommit.slice(0, 7)} src/App.tsx,src/Card.tsx,src/main.tsx,src/old.ts`]);
    assert.deepEqual(seen.map(([path]) => path), ['src/App.tsx', 'src/main.tsx', 'src/Card.tsx', 'src/App.tsx', 'src/main.tsx']);
    assert.equal(seen[0][1], placeholder('src/App.tsx'));
    assert.equal(seen[1][1], placeholder('src/main.tsx'));
    for (const [, content] of [seen[0], seen[1]]) assert.doesNotMatch(content, /from "\.|import "\./);
    assert.equal(seen[3][1], UPDATE['src/App.tsx']);
    assert.equal(seen[4][1], UPDATE['src/main.tsx']);
    assert.equal(applied.stage, 'deployed');
    savedEqualsMain(s);
    for (const [path] of s.make.saved) assert.notEqual(s.make.saved.get(path).toString(), placeholder('src/main.tsx'));
    assert.ok(readReceipt(applied.receiptPath).completedWrites.every(write => ['src/Card.tsx', 'src/old.ts', 'src/App.tsx', 'src/main.tsx'].includes(write.path)));
    assert.equal(readReceipt(applied.receiptPath).completedWrites.filter(write => write.path === 'src/App.tsx').length, 1);
  });

  it('writes the entry files after package.json and the lockfile', async t => {
    const s = setup(t);
    landChange(s, { ...UPDATE, 'package.json': { ...PKG, dependencies: { react: '^19.0.0' } }, 'pnpm-lock.yaml': 'lockfileVersion: 9.0\nreact: 19\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.deepEqual(plan.files.map(file => file.path), ['src/Card.tsx', 'src/old.ts', 'package.json', 'pnpm-lock.yaml', 'src/App.tsx', 'src/main.tsx']);
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.deepEqual(sequence(s.make).filter(line => !line.startsWith('save')), ['write src/App.tsx', 'write src/main.tsx', 'write src/Card.tsx', 'delete src/old.ts',
      'write package.json', 'write pnpm-lock.yaml', 'write src/App.tsx', 'write src/main.tsx']);
    savedEqualsMain(s);
  });

  it('only orders a plan whose entry files are all it changes', async t => {
    const s = setup(t);
    landChange(s, { 'src/App.tsx': 'export const App = () => "v2";\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    assert.equal(plan.entry.mode, 'last');
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.deepEqual(sequence(s.make).map(line => line.replace(/ [0-9a-f]{7}/, '')), ['write src/App.tsx', 'save deploy src/App.tsx']);
    savedEqualsMain(s);
  });

  it('takes a custom entry list, skips one the plan lacks, and keeps the default entries as ordinary files', async t => {
    const s = setup(t, { files: { ...BASE, 'src/index.tsx': 'export default 1;\n' }, makeFiles: { ...BASE, 'src/index.tsx': 'export default 0;\n' } });
    landChange(s, { 'src/index.tsx': 'export default 2;\n', 'src/App.tsx': 'export const App = () => "v2";\n', 'src/Card.tsx': 'export const Card = 1;\n' });
    const plan = await deployPlan(s.make, { ...s.opts, entries: ['src/missing.tsx', './src/index.tsx'] }, s.deps);
    assert.deepEqual(plan.entry, { list: ['src/missing.tsx', 'src/index.tsx'], files: ['src/index.tsx'], mode: 'unwire', unwire: ['src/index.tsx'] });
    assert.deepEqual(plan.files.map(file => file.path), ['src/App.tsx', 'src/Card.tsx', 'src/index.tsx']);
    const seen = [];
    s.make.hooks.afterWrite = path => { seen.push([path, s.make.working.get(path).toString()]); };
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.deepEqual(seen, [['src/index.tsx', placeholder('src/index.tsx')], ['src/App.tsx', 'export const App = () => "v2";\n'],
      ['src/Card.tsx', 'export const Card = 1;\n'], ['src/index.tsx', 'export default 2;\n']]);
    savedEqualsMain(s);
  });

  describe('interruptions', () => {
    const updateSetup = async t => {
      const s = setup(t);
      landChange(s, UPDATE);
      return { s, plan: await deployPlan(s.make, s.opts, s.deps) };
    };

    it('resumes after an interruption while unwiring', async t => {
      const { s, plan } = await updateSetup(t);
      const receiptPath = await interruptAt(s, plan, 'src/main.tsx');
      assert.equal(s.make.working.get('src/App.tsx').toString(), placeholder('src/App.tsx'));
      assert.equal(s.make.working.get('src/main.tsx').toString(), BASE['src/main.tsx']);
      assert.equal(readReceipt(receiptPath).phase, 'unwire');
      const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
      assert.equal(resumed.stage, 'deployed');
      savedEqualsMain(s);
    });

    it('resumes after an interruption while the unwired entry files are in Make and the updates are written', async t => {
      const { s, plan } = await updateSetup(t);
      const receiptPath = await interruptAt(s, plan, 'src/Card.tsx');
      assert.equal(s.make.working.get('src/main.tsx').toString(), placeholder('src/main.tsx'));
      assert.equal(readReceipt(receiptPath).phase, 'updates');
      const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
      assert.equal(resumed.stage, 'deployed');
      assert.deepEqual(sequence(s.make).slice(-3).map(line => line.replace(/ [0-9a-f]{7}.*/, '')), ['write src/App.tsx', 'write src/main.tsx', 'save deploy']);
      savedEqualsMain(s);
    });

    it('resumes after an interruption while wiring the real entry files back', async t => {
      const { s, plan } = await updateSetup(t);
      const receiptPath = await interruptAt(s, plan, 'src/main.tsx', 2);
      assert.equal(s.make.working.get('src/App.tsx').toString(), UPDATE['src/App.tsx']);
      assert.equal(s.make.working.get('src/main.tsx').toString(), placeholder('src/main.tsx'));
      assert.equal(readReceipt(receiptPath).phase, 'wire');
      const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
      assert.equal(resumed.stage, 'deployed');
      savedEqualsMain(s);
    });

    it('resumes a write whose reply was uncertain for an unwired entry file (the placeholder landed)', async t => {
      const { s, plan } = await updateSetup(t);
      s.make.hooks.afterWrite = path => { if (path === 'src/App.tsx') throw new Error('Make operation timed out.'); };
      const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
      s.make.hooks.afterWrite = null;
      assert.equal(s.make.working.get('src/App.tsx').toString(), placeholder('src/App.tsx'));
      assert.equal((await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps)).stage, 'deployed');
      savedEqualsMain(s);
    });

    it('aborts while the unwired entry files are in Make, restoring the original entry files', async t => {
      const { s, plan } = await updateSetup(t);
      const receiptPath = await interruptAt(s, plan, 'src/Card.tsx');
      const aborted = await deployAbort(s.make, { ...s.opts, receiptPath }, s.deps);
      assert.equal(aborted.stage, 'aborted');
      assert.deepEqual([...s.make.working].map(([path, bytes]) => [path, bytes.toString()]).sort(), [...s.make.saved].map(([path, bytes]) => [path, bytes.toString()]).sort());
      assert.equal(s.make.working.get('src/App.tsx').toString(), BASE['src/App.tsx']);
      assert.equal(s.make.working.get('src/main.tsx').toString(), BASE['src/main.tsx']);
      assert.equal(s.make.version, 3);
    });

    it('first deploy: resumes after an interruption in batch 1', async t => {
      const s = firstSetup(t, { 'src/Zed.tsx': 'export const Zed = 1;\n' });
      const plan = await deployPlan(s.make, s.opts, s.deps);
      const receiptPath = await interruptAt(s, plan, 'src/Zed.tsx');
      assert.equal(readReceipt(receiptPath).phase, 'batch1');
      assert.equal(s.make.version, 3);
      const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
      assert.equal(resumed.stage, 'deployed');
      assert.equal(s.make.version, 5);
      savedEqualsMain(s);
    });

    it('first deploy: an interruption after batch 1 was saved resumes into the entry files; abort refuses', async t => {
      const s = firstSetup(t);
      const plan = await deployPlan(s.make, s.opts, s.deps);
      const receiptPath = await interruptAt(s, plan, 'src/App.tsx');
      const receipt = readReceipt(receiptPath);
      assert.equal(receipt.phase, 'batch2');
      assert.equal(receipt.batchSaved.versionNumber, 4);
      assert.equal(s.make.saved.has('src/App.tsx'), false);
      assert.equal(s.make.saved.has('src/Card.tsx'), true);
      await refuses(deployAbort(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_RECEIPT', /first batch .* version 4/);
      await refuses(deployVerify(s.make, { ...s.opts, receiptPath }, s.deps), 'DEPLOY_RECEIPT', /first batch was saved \(version 4\)/);
      const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
      assert.equal(resumed.stage, 'deployed');
      assert.equal(s.make.version, 5);
      assert.deepEqual(sequence(s.make).slice(-3).map(line => line.replace(/ [0-9a-f]{7}/, '')), ['write src/App.tsx', 'write src/main.tsx', 'save deploy src/App.tsx,src/main.tsx']);
      savedEqualsMain(s);
    });

    it('first deploy: a refused batch save resumes and saves batch 1 once, and abort still restores', async t => {
      const s = firstSetup(t);
      const plan = await deployPlan(s.make, s.opts, s.deps);
      s.make.hooks.save = 'refused';
      const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
      assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
      assert.equal(readReceipt(error.receiptPath).stage, 'written');
      const aborted = await deployAbort(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
      assert.equal(aborted.stage, 'aborted');
      assert.deepEqual([...s.make.working.keys()].sort(), [...s.make.saved.keys()].sort());
      s.make.hooks.save = null;
      const again = await deployPlan(s.make, s.opts, s.deps);
      assert.equal((await deployApply(s.make, { ...s.opts, planPath: again.planPath }, s.deps)).stage, 'deployed');
      savedEqualsMain(s);
    });

    it('first deploy: a batch save of unknown outcome is verified, then resumes into the entry files', async t => {
      const s = firstSetup(t);
      const plan = await deployPlan(s.make, s.opts, s.deps);
      s.make.hooks.save = 'uncertain';
      const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
      assert.equal(error.code, 'DEPLOY_SAVE_UNCERTAIN');
      s.make.hooks.save = null;
      assert.equal(readReceipt(error.receiptPath).phase, 'batch1-save');
      const verified = await deployVerify(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
      assert.match(verified.summary, /first batch was saved as Make version 4/);
      assert.equal(readReceipt(error.receiptPath).batchSaved.versionGitSha, s.make.savedVersion);
      const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
      assert.equal(resumed.stage, 'deployed');
      assert.equal(s.make.version, 5);
      savedEqualsMain(s);
    });

    it('resumes a receipt written by the old plan order in the order it recorded, never re-planned', async t => {
      const { s, plan } = await updateSetup(t);
      const receiptPath = await interruptAt(s, plan, 'src/App.tsx');
      // Rewrite the receipt as the previous release wrote it: no entry record, files in rank-then-path order.
      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
      delete receipt.plan.entry;
      delete receipt.phase;
      receipt.plan.files = ['src/App.tsx', 'src/Card.tsx', 'src/main.tsx', 'src/old.ts'].map(path => receipt.plan.files.find(file => file.path === path));
      receipt.plan.digest = planDigest(receipt.plan);
      receipt.planDigest = receipt.plan.digest;
      receipt.files = receipt.plan.files.map(({ path, op, beforeSha256, afterSha256 }) => ({ path, op, beforeSha256, afterSha256, backupPath: null }));
      writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
      const before = s.make.calls.length;
      const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
      assert.equal(resumed.stage, 'deployed');
      assert.deepEqual(sequence({ calls: s.make.calls.slice(before) }).map(line => line.replace(/ [0-9a-f]{7}.*/, '')),
        ['write src/App.tsx', 'write src/Card.tsx', 'write src/main.tsx', 'delete src/old.ts', 'save deploy']);
      savedEqualsMain(s);
    });
  });
});

describe('make deploy batched writes', () => {
  const NAMES = Array.from({ length: 6 }, (_, i) => `src/gen/f0${i}.ts`);
  const OLD = Object.fromEntries(NAMES.map((path, i) => [path, `export const f${i} = "old";\n`]));
  const NEW = Object.fromEntries(NAMES.map((path, i) => [path, `export const f${i} = "new";\n`]));
  const batches = make => make.calls.filter(([kind]) => kind === 'batch').map(([, paths]) => paths);
  const order = make => make.calls.filter(([kind]) => ['write', 'delete'].includes(kind)).map(([kind, path]) => `${kind} ${path}`);
  const receiptFile = s => join(s.p.home, '.figma-cli', 'deploys', readdirReceipt(s.p.home));
  const savedIs = (s, contents) => { for (const [path, content] of Object.entries(contents)) assert.equal(s.make.saved.get(path)?.toString(), content, path); assert.deepEqual(s.make.pending(), []); };

  it('writes non-dependency files in batches of at most 25 in planned order, and each dependency file alone at its own position', async t => {
    const s = setup(t);
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`src/gen/g${String(i).padStart(2, '0')}.ts`, `export const g${i} = ${i};\n`]));
    landChange(s, { ...many, 'src/old.ts': null, 'package.json': { ...PKG, dependencies: { react: '^19.0.0' } }, 'pnpm-lock.yaml': 'lockfileVersion: 9.0\nreact: 19\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.equal(applied.stage, 'deployed');
    // 30 adds and the delete form one run, cut at 25; package.json and the lockfile follow, each alone.
    assert.deepEqual(batches(s.make).map(paths => paths.length), [25, 6]);
    assert.equal(batches(s.make).flat().some(path => ['package.json', 'pnpm-lock.yaml'].includes(path)), false);
    assert.deepEqual(order(s.make), plan.files.map(file => `${file.op === 'delete' ? 'delete' : 'write'} ${file.path}`));
    assert.deepEqual(order(s.make).slice(-2), ['write package.json', 'write pnpm-lock.yaml']);
    assert.deepEqual(batches(s.make).flat(), plan.files.map(file => file.path).filter(path => !['package.json', 'pnpm-lock.yaml'].includes(path)));
    assert.deepEqual([...s.make.saved.keys()].filter(path => path.startsWith('src/gen/')).length, 30);
  });

  it('writes a VENDOR.json alone at its plan position, between the batches of the files around it, and a resume does the same', async t => {
    const VENDOR = 'src/vendor/atomic-aui/VENDOR.json';
    const before = { 'src/vendor/atomic-aui/Button.tsx': 'export const Button = "old";\n', [VENDOR]: '{"commit":"old","files":{}}\n', 'src/vendor/atomic-aui/tokens.ts': 'export const tokens = "old";\n' };
    const after = { 'src/vendor/atomic-aui/Button.tsx': 'export const Button = "new";\n', [VENDOR]: '{"commit":"new","files":{}}\n', 'src/vendor/atomic-aui/tokens.ts': 'export const tokens = "new";\n',
      'src/vendor/atomic-aui/zoom.ts': 'export const zoom = 1;\n' };
    const run = async (t2, interrupt) => {
      const s = setup(t2, { files: { ...BASE, ...before } });
      landChange(s, after);
      const plan = await deployPlan(s.make, s.opts, s.deps);
      const paths = plan.files.map(file => file.path);
      const at = paths.indexOf(VENDOR);
      assert.ok(at > 0 && at < paths.length - 1, 'the plan writes files before and after VENDOR.json');
      let result;
      if (interrupt) {
        s.make.hooks.beforeWrite = path => { if (path === VENDOR) throw new Error('Make page connection closed.'); };
        const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
        assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
        s.make.hooks.beforeWrite = null;
        result = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
      } else result = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
      assert.equal(result.stage, 'deployed');
      assert.deepEqual(batches(s.make), [paths.slice(0, at), paths.slice(at + 1)], 'VENDOR.json is in no batch and cuts the run');
      assert.deepEqual([...new Set(order(s.make))], paths.map(path => `write ${path}`), 'the files are written in plan order');
      savedIs(s, after);
    };
    await run(t, false);
    await t.test('after an interruption at VENDOR.json', t2 => run(t2, true));
  });

  it('records one confirmed write per file after a batch: no uncertain mark is left, and each modified file keeps its backup', async t => {
    const s = setup(t, { files: { ...BASE, ...OLD } });
    landChange(s, NEW);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    const receipt = readReceipt(applied.receiptPath);
    assert.deepEqual(batches(s.make), [plan.files.map(file => file.path)]);
    assert.deepEqual(receipt.completedWrites.map(write => write.path), plan.files.map(file => file.path));
    assert.equal(receipt.completedWrites.some(write => write.uncertain || write.batch), false);
    assert.ok(receipt.completedWrites.every(write => existsSync(write.backupPath)));
    assert.equal(receipt.writeRun.completedWrites, NAMES.length);
    assert.ok(receipt.files.every(file => existsSync(file.backupPath)));
    savedIs(s, NEW);
  });

  it('marks every file of a batch uncertain before it starts', async t => {
    const s = setup(t, { files: { ...BASE, ...OLD } });
    landChange(s, NEW);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let atStart;
    const write = s.make.writeDurableBatch.bind(s.make);
    s.make.writeDurableBatch = async (...args) => { atStart = readReceipt(receiptFile(s)).completedWrites; return write(...args); };
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    assert.deepEqual(atStart.map(item => [item.path, item.uncertain === true, item.backupPath]), plan.files.map(file => [file.path, true, null]));
    assert.equal(new Set(atStart.map(item => item.batch)).size, 1);
  });

  it('a hard stop after the third write leaves the whole batch uncertain; a resume counts what landed by hash and completes to main\'s bytes', async t => {
    const s = setup(t, { files: { ...BASE, ...OLD } });
    landChange(s, NEW);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let seen = 0;
    let snapshot;
    s.make.hooks.readBack = 'fails'; // the process is gone: nothing reads the batch back
    s.make.hooks.afterWrite = () => {
      if (++seen === 3) { snapshot = readFileSync(receiptFile(s), 'utf8'); throw new Error('process killed'); }
    };
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    s.make.hooks.afterWrite = null;
    s.make.hooks.readBack = null;
    // As after kill -9: the receipt is what it was when the third write finished.
    writeFileSync(error.receiptPath, snapshot);
    const killed = readReceipt(error.receiptPath);
    assert.deepEqual(killed.completedWrites.map(item => [item.path, item.uncertain === true]), NAMES.map(path => [path, true]));
    assert.equal(new Set(killed.completedWrites.map(item => item.batch)).size, 1);
    assert.equal(NAMES.filter(path => s.make.working.get(path).toString() === NEW[path]).length, 3, 'three writes landed');
    assert.deepEqual(deployStatus({ receiptPath: error.receiptPath }).completedWrites, 0);
    const mark = s.make.calls.length;
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
    assert.equal(resumed.stage, 'deployed');
    // Only the three files that had not landed are written again.
    assert.deepEqual(s.make.calls.slice(mark).filter(([kind]) => kind === 'write').map(([, path]) => path), NAMES.slice(3));
    const landed = s.make.settleOptions.find(options => options.landedContent?.size).landedContent;
    assert.deepEqual([...landed.keys()].sort(), NAMES.slice(0, 3));
    savedIs(s, NEW);
    const final = readReceipt(error.receiptPath);
    assert.equal(final.outcome, 'ok');
  });

  it('prints a progress line for every file of a confirmed batch, then for the files it never reached', async t => {
    const s = setup(t, { files: { ...BASE, ...OLD } });
    landChange(s, NEW);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    // The third write's reply is lost but its bytes landed: the batch is confirmed and the last three files follow in a new batch.
    let failed = false;
    s.make.hooks.afterWrite = path => { if (path === NAMES[2] && !failed) { failed = true; throw new Error('Make page connection closed.'); } };
    const lines = [];
    const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, { ...s.deps, progress: line => lines.push(line) });
    assert.equal(applied.stage, 'deployed');
    assert.deepEqual(batches(s.make), [NAMES, NAMES.slice(3)]);
    assert.deepEqual(lines.filter(line => /^\d+\/\d+ /.test(line)).map(line => line.replace(/ \(\d+s\)$/, '')),
      plan.files.map((file, index) => `${index + 1}/${plan.files.length} ${file.path}`));
    savedIs(s, NEW);
  });

  // A receipt as two interruptions leave it: `earlier` are the uncertain entries of the first one, then the
  // second batch marked all six files again and was killed after its third write.
  async function interruptedTwice(t, earlier) {
    const s = setup(t, { files: { ...BASE, ...OLD } });
    landChange(s, NEW);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let seen = 0;
    s.make.hooks.readBack = 'fails';
    s.make.hooks.afterWrite = () => { if (++seen === 3) throw new Error('process killed'); };
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    s.make.hooks.afterWrite = null;
    s.make.hooks.readBack = null;
    const receipt = readReceipt(error.receiptPath);
    const mark = (file, batch) => ({ path: file.path, op: file.op, backupPath: null, uncertain: true, ...(batch ? { batch } : {}) });
    receipt.completedWrites = [...earlier(receipt.plan.files, mark), ...receipt.plan.files.map(file => mark(file, '2026-11-26T10:00:00.000Z'))];
    writeFileSync(error.receiptPath, JSON.stringify(receipt));
    return { s, receiptPath: error.receiptPath };
  }
  const landedPaths = s => [...((s.make.settleOptions ?? []).find(options => options.landedContent?.size)?.landedContent.keys() ?? [])].sort();

  it('a second interrupted batch over the files of the first still counts what landed: each path is judged by its latest uncertain entry', async t => {
    const { s, receiptPath } = await interruptedTwice(t, (files, mark) => files.map(file => mark(file, '2026-11-26T09:00:00.000Z')));
    assert.equal(NAMES.filter(path => s.make.working.get(path).toString() === NEW[path]).length, 3, 'three writes landed');
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.deepEqual(landedPaths(s), NAMES.slice(0, 3));
    assert.equal(resumed.stage, 'deployed');
    savedIs(s, NEW);
  });

  it('an older uncertain entry without a batch stamp does not hide the interrupted batch that held its file again', async t => {
    const { s, receiptPath } = await interruptedTwice(t, (files, mark) => [mark(files[0])]);
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath }, s.deps);
    assert.deepEqual(landedPaths(s), NAMES.slice(0, 3));
    assert.equal(resumed.stage, 'deployed');
    savedIs(s, NEW);
  });

  it('an uncertain write outside the interrupted batch still disables the rule', async t => {
    const { s, receiptPath } = await interruptedTwice(t, () => [{ path: 'src/App.tsx', op: 'modify', backupPath: null, uncertain: true }]);
    await deployResume(s.make, { ...s.opts, receiptPath }, s.deps).catch(() => {});
    assert.deepEqual(landedPaths(s), []);
  });

  it('a stop after the third write leaves the first two confirmed, the third uncertain and the rest unwritten, and a resume completes', async t => {
    const s = setup(t, { files: { ...BASE, ...OLD } });
    landChange(s, NEW);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    s.make.hooks.afterWrite = path => { if (path === NAMES[2]) throw new Error('Make operation timed out.'); };
    s.make.hooks.readBack = 'fails'; // Make stays unreachable, so the follow-up read cannot confirm the third file
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    assert.match(error.message, /Make durable batch write outcome is uncertain: Make operation timed out/);
    assert.match(error.message, /The read-back after it also failed/);
    const receipt = readReceipt(error.receiptPath);
    assert.deepEqual(receipt.completedWrites.map(item => [item.path, item.uncertain === true]), [[NAMES[0], false], [NAMES[1], false], [NAMES[2], true]]);
    assert.ok(receipt.completedWrites.every(item => existsSync(item.backupPath)), 'every recorded write keeps its backup');
    assert.deepEqual(NAMES.slice(3).map(path => s.make.working.get(path).toString()), NAMES.slice(3).map(path => OLD[path]));
    assert.equal(s.make.calls.some(call => call[0] === 'write' && NAMES.slice(3).includes(call[1])), false, 'nothing after the failure is written');
    s.make.hooks.afterWrite = null;
    s.make.hooks.readBack = null;
    const resumed = await deployResume(s.make, { ...s.opts, receiptPath: error.receiptPath }, s.deps);
    assert.equal(resumed.stage, 'deployed');
    savedIs(s, NEW);
  });

  it('an abort after a hard stop mid-batch restores every file of the batch to its original bytes', async t => {
    const s = setup(t, { files: { ...BASE, ...OLD } });
    landChange(s, NEW);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    let seen = 0;
    let snapshot;
    s.make.hooks.readBack = 'fails';
    s.make.hooks.afterWrite = () => { if (++seen === 3) { snapshot = readFileSync(receiptFile(s), 'utf8'); throw new Error('process killed'); } };
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    s.make.hooks.afterWrite = null;
    s.make.hooks.readBack = null;
    writeFileSync(error.receiptPath, snapshot);
    await deployAbort(s.make, { receiptPath: error.receiptPath, dir: s.p.clone }, s.deps);
    for (const path of NAMES) assert.equal(s.make.working.get(path).toString(), OLD[path], path);
    assert.deepEqual(s.make.pending(), []);
  });

  it('a file that changed before the batch refuses it before any write, and leaves no uncertain mark', async t => {
    const s = setup(t, { files: { ...BASE, ...OLD } });
    landChange(s, NEW);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    // Someone edits one file after the plan was checked and before the first write.
    s.make.hooks.expandTree = () => { s.make.working.set(NAMES[4], Buffer.from('edited by hand\n')); };
    const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
    assert.match(error.message, /SHA-256 does not match: src\/gen\/f04\.ts/);
    assert.match(error.message, /No version was saved/);
    assert.equal(s.make.calls.some(call => ['write', 'delete'].includes(call[0])), false);
    assert.deepEqual(readReceipt(error.receiptPath).completedWrites, []);
    assert.equal(NAMES.every(path => path === NAMES[4] || s.make.working.get(path).toString() === OLD[path]), true);
  });

  it('an override deploy keeps one write at a time, each after its own check of Make against the plan, with no batch', async t => {
    const s = setup(t, { files: { ...BASE, ...OLD } });
    landChange(s, { 'src/App.tsx': 'export const App = 2;\n' });
    const first = await deployPlan(s.make, s.opts, s.deps);
    rmSync((await deployApply(s.make, { ...s.opts, planPath: first.planPath }, s.deps)).receiptPath);
    landChange(s, NEW);
    s.make.head = 'b'.repeat(40);
    s.make.sandbox = new Map(s.make.working);
    s.make.savedCommitMissing = true;
    const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
    const mark = s.make.calls.length;
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath, confirmOverride: plan.digest.slice(0, 12) }, s.deps);
    const calls = s.make.calls.slice(mark);
    assert.equal(calls.some(([kind]) => kind === 'batch'), false);
    assert.deepEqual(calls.filter(([kind]) => kind === 'write').map(([, path]) => path), NAMES);
    // Before every write the whole of Make is read again and checked against the plan.
    assert.ok(calls.filter(([kind]) => kind === 'status').length >= NAMES.length);
  });

  it('writes the first batch, saves it, and then the entry files alone at the end', async t => {
    const s = setup(t, { files: { ...BASE, ...OLD, 'src/main.tsx': 'import { App } from "./App";\n' } });
    landChange(s, { ...NEW, 'src/App.tsx': 'export const App = () => "v2";\n', 'src/main.tsx': 'import { App } from "./App";\nimport "./gen/f00";\n' });
    const plan = await deployPlan(s.make, s.opts, s.deps);
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    const entries = ['src/App.tsx', 'src/main.tsx'];
    // The placeholders go alone first; then the updates in one batch; then the entry files, the last batch.
    assert.deepEqual(batches(s.make).map(paths => paths.slice().sort()), [NAMES, entries]);
    assert.deepEqual(order(s.make).slice(-2).map(line => line.split(' ')[1]).sort(), entries);
    savedIs(s, { ...NEW, 'src/App.tsx': 'export const App = () => "v2";\n' });
  });
});


describe('make deploy: Make changed its own dependency files', () => {
  const withVite = range => ({ ...PKG, devDependencies: { vite: range, typescript: '5.9.2' } });
  const files = { ...BASE, 'package.json': withVite('^8.0.5') };
  const viteBump = s => s.make.working.set('package.json', Buffer.from(text(withVite('~8.1.7'))));

  it('names the changed dependency lines and the next step when only package.json is unsaved', async t => {
    const s = setup(t, { files });
    viteBump(s);
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.match(error.message, /^Make lists 1 unsaved change\(s\) \["package\.json"\]\. Only dependency files differ, so Make changed this itself/);
    assert.match(error.message, /package\.json vite \^8\.0\.5 -> ~8\.1\.7\. Bring it into main through a pull request, then use the reviewed override: figma-cli make deploy --file ExactKey --override-make\. Nothing was deployed\.$/);
    assert.doesNotMatch(error.message, /typescript/, 'only the lines that changed');
    assert.deepEqual(s.make.writes, []);
  });

  it('also names a lockfile Make regenerated, which Make never lists', async t => {
    const s = setup(t, { files });
    viteBump(s);
    s.make.working.set('pnpm-lock.yaml', Buffer.from('lockfileVersion: 9.0\n# regenerated\n'));
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.match(error.message, /package\.json vite \^8\.0\.5 -> ~8\.1\.7; pnpm-lock\.yaml \(regenerated by Make's install\)\./);
  });

  it('keeps today\'s refusal when any other path is unsaved too', async t => {
    const s = setup(t, { files });
    viteBump(s);
    s.make.working.set('src/App.tsx', Buffer.from('export const App = () => "mine";\n'));
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.equal(error.message, 'Make lists 2 unsaved change(s) ["package.json","src/App.tsx"]. Nothing was deployed.');
  });

  it('keeps today\'s refusal for an unlisted non-dependency edit next to a listed package.json', async t => {
    const s = setup(t, { files });
    viteBump(s);
    s.make.working.set('.hidden/notes.txt', Buffer.from('made in Make\n'));
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.equal(error.message, 'Make lists 1 unsaved change(s) ["package.json"]. Nothing was deployed.');
  });

  it('adds the lines to the unlisted-edit refusal too, and changes no decision', async t => {
    const s = setup(t, { files });
    s.make.pending = () => [];
    viteBump(s);
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.match(error.message, /^Make's working copy has unsaved edits in \["package\.json"\]\. Only dependency files differ.*vite \^8\.0\.5 -> ~8\.1\.7/);
    // Nothing else changed: the same status without it plans.
    const clean = setup(t, { files });
    await deployPlan(clean.make, clean.opts, clean.deps).catch(cause => assert.notEqual(cause.code, 'DEPLOY_MAKE_AHEAD'));
  });

  it('does not blame Make for a package.json changed outside its dependency lines, nor for one it cannot read', async t => {
    const someone = 'Make lists 1 unsaved change(s) ["package.json"]. package.json differs outside its dependency lines, so it is ' +
      'someone\'s edit, not Make\'s own install: bring it into main through review. Nothing was deployed.';
    const scripts = setup(t, { files });
    scripts.make.working.set('package.json', Buffer.from(text({ ...withVite('^8.0.5'), scripts: { build: 'vite build --mode x' } })));
    const edited = await deployPlan(scripts.make, scripts.opts, scripts.deps).catch(cause => cause);
    assert.equal(edited.code, 'DEPLOY_MAKE_AHEAD');
    assert.equal(edited.message, someone);
    const both = setup(t, { files });
    both.make.working.set('package.json', Buffer.from(text({ ...withVite('~8.1.7'), scripts: { build: 'vite build --mode x' } })));
    const mixed = await deployPlan(both.make, both.opts, both.deps).catch(cause => cause);
    assert.equal(mixed.message, someone, 'a dependency bump next to a scripts edit is still someone\'s edit');
    const broken = setup(t, { files });
    viteBump(broken);
    broken.make.readSaved = async () => { throw new Error('Make is busy'); };
    const unread = await deployPlan(broken.make, broken.opts, broken.deps).catch(cause => cause);
    assert.equal(unread.code, 'DEPLOY_MAKE_AHEAD');
    assert.equal(unread.message, 'Make lists 1 unsaved change(s) ["package.json"]. Nothing was deployed.');
  });

  it('adds no note for a listed package.json that holds no change once parsed', async t => {
    const plain = 'Make lists 1 unsaved change(s) ["package.json"]. Nothing was deployed.';
    const stale = setup(t, { files });
    stale.make.pending = () => ['package.json'];
    const listed = await deployPlan(stale.make, stale.opts, stale.deps).catch(cause => cause);
    assert.equal(listed.code, 'DEPLOY_MAKE_AHEAD');
    assert.equal(listed.message, plain, 'Make still lists it, but its content equals the saved one');
    const reformatted = setup(t, { files });
    reformatted.make.working.set('package.json', Buffer.from(JSON.stringify(withVite('^8.0.5'))));
    const formatting = await deployPlan(reformatted.make, reformatted.opts, reformatted.deps).catch(cause => cause);
    assert.equal(formatting.code, 'DEPLOY_MAKE_AHEAD');
    assert.equal(formatting.message, plain, 'whitespace alone is nobody\'s dependency change and nobody\'s edit');
  });

  // Make keeps listing saved checkpoint additions after a restart (#62).
  const checkpointed = t => {
    const s = setup(t, { files: { ...files, 'src/saved.ts': 'saved\n' } });
    s.make.checkpointMode = true;
    s.make.checkpointSource = s.make.head = 'c'.repeat(40);
    s.make.sandbox.delete('src/saved.ts');
    return s;
  };

  it('names the lines when Make still lists a saved checkpoint addition next to its package.json', async t => {
    const s = checkpointed(t);
    viteBump(s);
    assert.deepEqual(s.make.pending(), ['package.json', 'src/saved.ts']);
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.deepEqual(error.paths, ['package.json']);
    assert.match(error.message, /Only dependency files differ, so Make changed this itself.*package\.json vite \^8\.0\.5 -> ~8\.1\.7\./);
    assert.deepEqual(s.make.writes, []);
  });

  it('does not list a saved checkpoint addition as unsaved in the marker refusal', async t => {
    const s = checkpointed(t);
    s.make.projectMarker = async () => null;
    assert.deepEqual(s.make.pending(), ['src/saved.ts']);
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(error.code, 'DEPLOY_MAKE_STATE');
    assert.match(error.message, /No unsaved path was found by content, so a reload should lose nothing\./);
    assert.doesNotMatch(error.message, /src\/saved\.ts/);
  });

  // Make saved its own change (an AI turn or a server-side checkpoint), so
  // nothing is unsaved but its saved tree is ahead of the last deploy.
  const deployedThenSaved = async (t, edits) => {
    const s = setup(t, { files });
    landChange(s);
    const plan = await deployPlan(s.make, s.opts, s.deps);
    await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
    edits(s);
    s.make.commitVersion();
    landChange(s, { 'src/main.tsx': 'changed\n' });
    const writes = s.make.writes.length;
    const error = await deployPlan(s.make, s.opts, s.deps).catch(cause => cause);
    assert.equal(s.make.writes.length, writes);
    return error;
  };

  it('names the lines from the last deploy when Make saved its own dependency change', async t => {
    const error = await deployedThenSaved(t, s => {
      viteBump(s);
      s.make.working.set('pnpm-lock.yaml', Buffer.from('lockfileVersion: 9.0\n# regenerated\n'));
      s.make.clientWrote.add('pnpm-lock.yaml');
    });
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.deepEqual(error.paths, ['package.json', 'pnpm-lock.yaml']);
    assert.match(error.message, /^Make was edited outside deploys since make-deploy\/0: 2 path\(s\) differ from what was deployed \["package\.json","pnpm-lock\.yaml"\]\. Deploy refuses to overwrite them \(make-ahead\)\. Only dependency files differ, so Make changed this itself/);
    assert.match(error.message, /package\.json vite \^8\.0\.5 -> ~8\.1\.7; pnpm-lock\.yaml \(regenerated by Make's install\)\. Bring it into main through a pull request, then use the reviewed override: figma-cli make deploy --file ExactKey --override-make\.$/);
    assert.doesNotMatch(error.message, /make rescue|typescript/);
  });

  it('keeps the rescue advice when Make saved another edit next to its dependency change', async t => {
    const error = await deployedThenSaved(t, s => {
      viteBump(s);
      s.make.working.set('src/App.tsx', Buffer.from('an edit made in Make\n'));
    });
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.match(error.message, /\["package\.json","src\/App\.tsx"\]\. Deploy refuses to overwrite them \(make-ahead\)\. Bring them into main first with the coming make rescue step, then deploy\.$/);
    assert.doesNotMatch(error.message, /Only dependency files differ|vite/);
  });

  it('keeps the rescue advice and names someone\'s edit when a saved package.json changed outside its dependency lines', async t => {
    const error = await deployedThenSaved(t, s => {
      s.make.working.set('package.json', Buffer.from(text({ ...withVite('^8.0.5'), scripts: { build: 'vite build --mode x' } })));
    });
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.match(error.message, /\(make-ahead\)\. Bring them into main first with the coming make rescue step, then deploy\. package\.json differs outside its dependency lines, so it is someone's edit, not Make's own install: bring it into main through review\.$/);
    assert.doesNotMatch(error.message, /Make changed this itself|--override-make/);
  });

  it('keeps only the rescue advice when a saved package.json differs from the last deploy in formatting alone', async t => {
    const error = await deployedThenSaved(t, s => s.make.working.set('package.json', Buffer.from(JSON.stringify(withVite('^8.0.5')))));
    assert.equal(error.code, 'DEPLOY_MAKE_AHEAD');
    assert.match(error.message, /\["package\.json"\]\. Deploy refuses to overwrite them \(make-ahead\)\. Bring them into main first with the coming make rescue step, then deploy\.$/);
  });
});

it('readiness ignores only Make-managed unsaved config', () => {
  const entry = blob => ({ mode: '100644', blob });
  const managed = '.figma/make/site.json';
  const status = { persistence: { mode: 'git', hasBaseline: true, savedVersion: 'a'.repeat(40), pendingCount: 0, pendingPaths: [], isLoading: false, error: false },
    head: 'a'.repeat(40), treeSource: 'saved-version', makeFlat: new Map([[managed, entry('old')]]), workingFlat: new Map([[managed, entry('new')]]) };
  assert.doesNotThrow(() => requireMakeReady(status, {}));
  for (const path of ['src/other.ts', '.figma/make-other/site.json']) {
    status.workingFlat.set(path, entry('new'));
    assert.throws(() => requireMakeReady(status, {}), error => error.code === 'DEPLOY_MAKE_AHEAD' && error.message.includes(path) && !error.message.includes(managed));
    status.workingFlat.delete(path);
  }
});


const managedConfig = t => {
  const s = setup(t);
  const path = '.figma/make/site.json';
  s.make.saved.set(path, Buffer.from('{}\n'));
  s.make.sandbox.set(path, Buffer.from('{}\n'));
  s.make.working.set(path, Buffer.from('{"site":true}\n'));
  landChange(s);
  return { s, path };
};
const touches = (s, path) => s.make.calls.some(([kind, target]) => ['write', 'delete'].includes(kind) && target === path);


it('deploy saves with Make-managed working config unsaved and never writes it', async t => {
  const { s, path } = managedConfig(t);
  const plan = await deployPlan(s.make, s.opts, s.deps);
  assert.equal(plan.files.some(file => file.path === path), false);
  const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
  assert.equal(applied.stage, 'deployed');
  assert.equal(touches(s, path), false);
});


it('abort finishes with Make-managed working config unsaved and leaves it alone', async t => {
  const { s, path } = managedConfig(t);
  const original = [...s.make.working].map(([file, bytes]) => [file, bytes.toString()]).sort();
  const plan = await deployPlan(s.make, s.opts, s.deps);
  s.make.hooks.save = 'refused';
  const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
  assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
  assert.equal(readReceipt(error.receiptPath).stage, 'written');
  const aborted = await deployAbort(s.make, { receiptPath: error.receiptPath }, s.deps);
  assert.equal(aborted.outcome, 'aborted');
  assert.equal(readReceipt(error.receiptPath).outcome, 'aborted');
  assert.deepEqual([...s.make.working].map(([file, bytes]) => [file, bytes.toString()]).sort(), original);
  assert.equal(touches(s, path), false);
});

it('a checkpoint with saved additions is ready for a normal deploy', async t => {
  const files = { ...BASE, 'src/saved.ts': 'saved\n' };
  const s = setup(t, { files });
  s.make.checkpointMode = true;
  s.make.checkpointSource = s.make.head = 'c'.repeat(40);
  s.make.sandbox.delete('src/saved.ts');
  assert.deepEqual(s.make.pending(), ['src/saved.ts']);
  landChange(s, { 'src/new.ts': 'new\n' });
  const plan = await deployPlan(s.make, s.opts, s.deps);
  const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps);
  assert.equal(applied.stage, 'deployed');
  assert.deepEqual(s.make.pending(), ['src/new.ts', 'src/saved.ts']);
  assert.deepEqual(s.p.tags(), ['make-deploy/0']);
  assert.equal((await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps)).stage, 'deployed');
});

it('abort closes a normal receipt when a checkpoint addition is a path Make never lists', async t => {
  const s = setup(t);
  s.make.checkpointMode = true;
  s.make.checkpointSource = s.make.head = 'c'.repeat(40);
  s.make.sandbox.delete(PROJECT_MARKER);
  assert.deepEqual(s.make.pending(), []);
  const original = [...s.make.working].map(([file, bytes]) => [file, bytes.toString()]).sort();
  landChange(s, { 'src/new.ts': 'new\n' });
  const plan = await deployPlan(s.make, s.opts, s.deps);
  s.make.hooks.save = 'refused';
  const error = await deployApply(s.make, { ...s.opts, planPath: plan.planPath }, s.deps).catch(cause => cause);
  assert.equal(error.code, 'DEPLOY_WRITE_FAILED');
  const aborted = await deployAbort(s.make, { receiptPath: error.receiptPath }, s.deps);
  assert.equal(aborted.outcome, 'aborted');
  assert.equal(readReceipt(error.receiptPath).outcome, 'aborted');
  assert.deepEqual([...s.make.working].map(([file, bytes]) => [file, bytes.toString()]).sort(), original);
  assert.equal(s.make.version, 3);
});

it('verify adopts an earlier re-save receipt when the checkpoint pointer stayed unchanged', async t => {
  const s = setup(t);
  landChange(s, { 'src/new.ts': 'new\n' });
  const sourceHead = s.make.head;
  const sourceTree = new Map(s.make.saved);
  const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
  const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath, confirmOverride: plan.digest.slice(0, 12) }, s.deps);
  s.make.checkpointMode = true;
  s.make.checkpointSource = s.make.head = sourceHead;
  s.make.sandbox = sourceTree;
  const receipt = readReceipt(applied.receiptPath);
  receipt.stage = 'save-uncertain';
  receipt.outcome = 'uncertain';
  receipt.resave = { state: 'attempted', previousVersionGitSha: receipt.makeAfter.versionGitSha,
    versionGitSha: receipt.makeAfter.versionGitSha, versionNumber: receipt.makeAfter.versionNumber,
    paths: ['src/new.ts'] };
  writeFileSync(applied.receiptPath, JSON.stringify(receipt));
  const verified = await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps);
  assert.equal(verified.stage, 'deployed');
  assert.equal(readReceipt(applied.receiptPath).resave.state, 'confirmed');
  assert.deepEqual(s.p.tags(), ['make-deploy/0']);
  assert.equal(s.make.writes.filter(([kind]) => kind === 'save').length, 1);
});

it('verify keeps an earlier uncertain re-save read-only until its successor is proven', async t => {
  const s = setup(t);
  landChange(s, { 'src/new.ts': 'new\n' });
  const plan = await deployPlan(s.make, { ...s.opts, overrideMake: true }, s.deps);
  const applied = await deployApply(s.make, { ...s.opts, planPath: plan.planPath, confirmOverride: plan.digest.slice(0, 12) }, s.deps);
  const receipt = readReceipt(applied.receiptPath);
  receipt.stage = 'save-uncertain';
  receipt.outcome = 'uncertain';
  receipt.resave = { state: 'attempted', previousVersionGitSha: receipt.makeAfter.versionGitSha, paths: ['src/new.ts'] };
  writeFileSync(applied.receiptPath, JSON.stringify(receipt));
  s.make.commitVersion();
  const landed = s.make.savedVersion;
  s.make.parentsOf.set(landed, ['f'.repeat(40)]);
  await refuses(deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps),
    'DEPLOY_SAVE_UNCERTAIN', /not a direct successor/);
  s.make.parentsOf.set(landed, [receipt.resave.previousVersionGitSha]);
  assert.equal((await deployVerify(s.make, { ...s.opts, receiptPath: applied.receiptPath }, s.deps)).stage, 'deployed');
  assert.equal(s.make.writes.filter(([kind]) => kind === 'save').length, 1);
});
