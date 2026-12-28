import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitBlobSha } from '../src/git-tree.js';
import { addMarkerState, unsavedStatusLine } from '../src/make-marker-state.js';
import { buildStatus, checkWriteMode, detectMode, differingPaths, lfsMatcher, linkedRepo, linkStorePath, parseMarker, readGithub,
  recordLinkedRepo, relationOf, requireWritableMode, statusExitCode, treeOf, workingFlat } from '../src/make-project.js';

const KEY = 'ExactKey';
const REPO = 'owner/proto';
const marker = value => Buffer.from(JSON.stringify(value));
const blob = text => gitBlobSha(Buffer.from(text));
const sha = c => c.repeat(40);
const flat = files => new Map(Object.entries(files).map(([path, text]) => [path, { mode: '100644', blob: blob(text) }]));

describe('a tab that lost its saved version', () => {
  const state = { mode: 'git', hasBaseline: true, savedVersion: sha('a'), pendingPaths: [], pendingCount: 0, isLoading: false, error: false };
  const make = (extra = {}) => ({ persistence: state, treeSource: 'saved-version', savedMissing: false, head: sha('b'), makeTree: sha('c'),
    makeFlat: flat({ 'src/App.tsx': 'old' }), workingFlat: flat({ 'src/App.tsx': 'saved' }), headFlat: flat({ 'src/App.tsx': 'old' }),
    lfsPaths: [], isLfs: () => false, excluded: [], ...extra });
  const status = value => buildStatus({ fileKey: KEY, make: value, marker: parseMarker(null, KEY) });
  const report = value => addMarkerState(status(value), { make: value, vfsMarker: null, fileKey: KEY });

  it('says the unsaved list is not trustworthy and asks for a reload by the person', () => {
    const lost = report(make({ treeSource: 'sandbox-head', savedMissing: true }));
    assert.equal(lost.make.savedVersionReadable, false);
    assert.equal(lost.make.unsavedPaths, null);
    assert.equal(unsavedStatusLine(lost.make.unsavedPaths), 'Unsaved paths: unknown until the Make tab is reloaded');
    const line = lost.attention.find(item => item.includes('cannot be read from this tab'));
    assert.match(line, /older sandbox commit .* may all be saved already.*nobody has unsaved edits.*reload that tab/);
    assert.doesNotMatch(lost.attention.join('\n'), /working copy differs from its saved tree/);
    assert.equal(lost.ok, false);
    const unknown = report(make({ persistence: null, treeSource: 'sandbox-head' }));
    assert.equal(unknown.make.savedVersionReadable, false);
    assert.equal(unknown.make.unsavedPaths, null);
    assert.match(unknown.attention.join('\n'), /saving mode or pending state is unavailable\..*reload that tab/);
  });

  it('stays quiet for a readable saved version and for a file that was never saved', () => {
    const readable = report(make());
    assert.equal(readable.make.savedVersionReadable, true);
    assert.deepEqual(readable.make.unsavedPaths, ['src/App.tsx']);
    assert.equal(unsavedStatusLine(readable.make.unsavedPaths), 'Unsaved by content: src/App.tsx');
    assert.doesNotMatch(readable.attention.join('\n'), /reload that tab/);
    assert.match(readable.attention.join('\n'), /working copy differs from its saved tree/);
    const never = report(make({ persistence: { ...state, hasBaseline: false, savedVersion: null }, treeSource: 'sandbox-head' }));
    assert.equal(never.make.savedVersionReadable, null);
    assert.deepEqual(never.make.unsavedPaths, ['src/App.tsx']);
    assert.equal(unsavedStatusLine(never.make.unsavedPaths), 'Unsaved by content: src/App.tsx');
    assert.doesNotMatch(never.attention.join('\n'), /reload that tab/);
    assert.match(never.attention.join('\n'), /working copy differs from its saved tree/);
  });
});

describe('team marker and mode detection', () => {
  it('detects solo, team, ambiguous and invalid modes', () => {
    assert.equal(detectMode(parseMarker(null, KEY)).mode, 'solo');
    assert.equal(detectMode(parseMarker(null, KEY), { repo: REPO }).mode, 'ambiguous');
    const team = detectMode(parseMarker(marker({ fileKey: KEY, repo: REPO }), KEY));
    assert.deepEqual(team, { mode: 'team', repo: REPO, trunk: 'main', source: 'marker' });
    assert.match(detectMode(parseMarker(marker({ fileKey: KEY, repo: REPO }), KEY), { repo: 'other/repo' }).repoConflict, /differs/);
    assert.equal(detectMode(parseMarker(marker({ fileKey: KEY, repo: REPO, trunk: 'develop' }), KEY)).trunk, 'develop');
    for (const bytes of [Buffer.from('{'), Buffer.from([0xff]), marker([]), marker({ fileKey: KEY }),
      marker({ fileKey: KEY, repo: 'no-slash' }), marker({ repo: REPO }), marker({ fileKey: KEY, repo: REPO, schema: 'x@9' }),
      marker({ fileKey: KEY, repo: REPO, trunk: '../x' })]) {
      assert.equal(detectMode(parseMarker(bytes, KEY)).mode, 'invalid', bytes.toString());
    }
    const other = detectMode(parseMarker(marker({ fileKey: 'Other', repo: REPO }), KEY));
    assert.equal(other.mode, 'invalid');
    assert.match(other.reason, /names file Other, not the open file ExactKey/);
  });

  it('refuses writes in team, invalid and ambiguous mode unless --solo, and allows solo', () => {
    assert.deepEqual(requireWritableMode({ mode: 'solo' }), {});
    assert.throws(() => requireWritableMode({ mode: 'team', repo: REPO, trunk: 'main' }, { solo: true }),
      error => error.code === 'MAKE_TEAM_MODE' && /this file deploys from owner\/proto; say "start a task"/i.test(error.message));
    assert.throws(() => requireWritableMode({ mode: 'invalid', reason: 'bad' }, { solo: true }), { code: 'MAKE_MARKER_INVALID' });
    assert.throws(() => requireWritableMode({ mode: 'ambiguous', reason: 'r' }), error => error.code === 'MAKE_MODE_AMBIGUOUS' && /--solo/.test(error.message));
    assert.match(requireWritableMode({ mode: 'ambiguous', reason: 'r' }, { solo: true }).warning, /ambiguous/);
  });

  it('the command gate reads the marker from the client before any write', async () => {
    const client = bytes => ({ fileKey: KEY, projectMarker: async () => bytes });
    assert.equal((await checkWriteMode(client(null))).mode.mode, 'solo');
    await assert.rejects(checkWriteMode(client(marker({ fileKey: KEY, repo: REPO }))), { code: 'MAKE_TEAM_MODE' });
    await assert.rejects(checkWriteMode(client(null), { repo: REPO }), { code: 'MAKE_MODE_AMBIGUOUS' });
    assert.ok((await checkWriteMode(client(null), { repo: REPO, solo: true })).warning);
    await assert.rejects(checkWriteMode(client(marker({ fileKey: 'Other', repo: REPO }))), { code: 'MAKE_MARKER_INVALID' });
  });

  it('a repo link recorded by make status --repo makes a marker-less write ambiguous', async t => {
    const home = mkdtempSync(join(tmpdir(), 'figma-cli-make-link-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const client = bytes => ({ fileKey: KEY, projectMarker: async () => bytes });
    const solo = await checkWriteMode(client(null), { home });
    assert.equal(solo.mode.mode, 'solo');
    assert.match(solo.note, /only through \.figma-cli\/project\.json or a prior make status --repo/);
    recordLinkedRepo(KEY, REPO, { home });
    assert.equal(linkedRepo(KEY, { home }), REPO);
    assert.equal(linkedRepo('OtherKey', { home }), null);
    await assert.rejects(checkWriteMode(client(null), { home }), { code: 'MAKE_MODE_AMBIGUOUS' });
    const forced = await checkWriteMode(client(null), { home, solo: true });
    assert.equal(forced.mode.source, 'linked');
    assert.match(forced.warning, /owner\/proto exists but Make holds no/);
    assert.equal(forced.note, undefined);
    await assert.rejects(checkWriteMode(client(marker({ fileKey: KEY, repo: REPO })), { home, solo: true }), { code: 'MAKE_TEAM_MODE' });
    assert.equal((await checkWriteMode(client(null), { home: join(home, 'empty') })).mode.mode, 'solo');
    mkdirSync(join(home, 'bad', '.figma-cli'), { recursive: true });
    writeFileSync(linkStorePath(join(home, 'bad')), '{');
    await assert.rejects(checkWriteMode(client(null), { home: join(home, 'bad') }), /make-repos\.json is unreadable/);
  });
});

describe('trees, modes and LFS', () => {
  it('keeps base modes only for unchanged blobs', () => {
    const base = new Map([['run.sh', { mode: '100755', blob: blob('a') }], ['edit.ts', { mode: '100755', blob: blob('b') }]]);
    const inventory = new Map([['run.sh', { blob: blob('a') }], ['edit.ts', { blob: blob('changed') }], ['new.ts', { blob: blob('n') }]]);
    assert.deepEqual([...workingFlat(inventory, base)], [
      ['run.sh', { mode: '100755', blob: blob('a') }], ['edit.ts', { mode: '100644', blob: blob('changed') }],
      ['new.ts', { mode: '100644', blob: blob('n') }]]);
    assert.notEqual(treeOf(base), treeOf(new Map([...base].map(([p, e]) => [p, { ...e, mode: '100644' }]))), 'modes change the tree SHA');
  });

  it('matches LFS patterns from .gitattributes', () => {
    const isLfs = lfsMatcher('# assets\n*.png filter=lfs diff=lfs merge=lfs -text\n/media/** filter=lfs\n*.txt text\n');
    assert.equal(isLfs('public/a.png'), true);
    assert.equal(isLfs('media/x/y.mov'), true);
    assert.equal(isLfs('notes.txt'), false);
    assert.equal(lfsMatcher(undefined)('a.png'), false);
  });

  it('classifies every relation', () => {
    assert.equal(relationOf({ make: 'a', main: 'a', base: null }), 'in-sync');
    assert.equal(relationOf({ make: 'a', main: 'b', base: null }), 'no-base');
    assert.equal(relationOf({ make: 'a', main: 'b', base: 'a' }), 'git-ahead');
    assert.equal(relationOf({ make: 'b', main: 'a', base: 'a' }), 'make-ahead');
    assert.equal(relationOf({ make: 'b', main: 'c', base: 'a' }), 'diverged');
    assert.equal(relationOf({ make: null, main: 'a' }), 'unknown');
    assert.deepEqual(differingPaths(flat({ a: '1', b: '2' }), flat({ a: '1', c: '3' })), ['b', 'c']);
  });
});

// A fake gh: every path is a GET of a recorded response.
function fakeGh(routes) {
  const calls = [];
  const gh = async ([path]) => {
    calls.push(path);
    if (!(path in routes)) throw new Error(`unexpected gh api ${path}`);
    const value = routes[path];
    if (value instanceof Error) throw value;
    return structuredClone(value);
  };
  return { gh, calls };
}
const ghTree = files => ({ truncated: false, tree: [...files].map(([path, { mode, blob: s }]) => ({ path, mode, type: 'blob', sha: s })) });

function repoRoutes({ main, base, commits, pulls = {}, permissions = { admin: true, push: true, pull: true }, tag = 'annotated', receiptTree, compareStatus = 'ahead' }) {
  const mainTree = treeOf(main);
  const routes = {
    [`repos/${REPO}`]: { default_branch: 'main', permissions },
    user: { login: 'designer' },
    [`repos/${REPO}/commits/main`]: { sha: sha('m'.replace('m', 'a')), commit: { tree: { sha: mainTree } } },
    [`repos/${REPO}/git/trees/${mainTree}?recursive=1`]: ghTree(main),
    [`repos/${REPO}/git/matching-refs/tags/make-deploy/`]: [],
  };
  if (base) {
    const baseTree = treeOf(base);
    routes[`repos/${REPO}/git/matching-refs/tags/make-deploy/`] = [
      { ref: 'refs/tags/make-deploy/1', object: { type: 'commit', sha: sha('0') } },
      tag === 'annotated' ? { ref: 'refs/tags/make-deploy/2', object: { type: 'tag', sha: sha('9') } }
        : { ref: 'refs/tags/make-deploy/2', object: { type: 'commit', sha: sha('b') } },
    ];
    routes[`repos/${REPO}/git/tags/${sha('9')}`] = { object: { type: 'commit', sha: sha('b') },
      message: `deploy 2\n\n${JSON.stringify({ schema: 'figma-cli/make-deploy-receipt@1', mainTree: receiptTree ?? baseTree })}\n` };
    routes[`repos/${REPO}/git/commits/${sha('b')}`] = { tree: { sha: baseTree } };
    routes[`repos/${REPO}/git/trees/${receiptTree ?? baseTree}?recursive=1`] = ghTree(base);
    routes[`repos/${REPO}/compare/${sha('b')}...${sha('a')}`] = { status: compareStatus, ahead_by: commits.length, commits };
  } else routes[`repos/${REPO}/commits?sha=${sha('a')}&per_page=100`] = commits;
  for (const commit of commits) routes[`repos/${REPO}/commits/${commit.sha}/pulls`] = pulls[commit.sha] || [];
  return routes;
}

function makeSide({ saved, working = saved, state = {}, history = null, lfs = [] }) {
  const persistence = { mode: 'git', hasBaseline: true, savedVersion: sha('c'), pendingCount: 0, pendingPaths: [],
    isLoading: false, error: false, ...state };
  return { persistence, history, head: sha('c'), makeTree: treeOf(saved), treeSource: 'saved-version', makeFlat: saved,
    workingFlat: working, workingTree: treeOf(working), fileCount: working.size, excluded: ['.npmrc'],
    excludeSource: '.git/info/exclude', lfsPaths: lfs, isLfs: path => lfs.includes(path) };
}

async function status({ make, routes, markerBytes = marker({ fileKey: KEY, repo: REPO }), repo = REPO }) {
  const { gh, calls } = fakeGh(routes);
  const parsed = parseMarker(markerBytes, KEY);
  let github, githubError;
  try { github = await readGithub(repo, { gh }); } catch (error) { githubError = error.message; }
  return { result: buildStatus({ fileKey: KEY, make, marker: parsed, repo, github, githubError }), calls };
}

const merged = number => [{ merged_at: '2026-10-14T00:00:00Z', base: { ref: 'main' }, html_url: `https://github.com/${REPO}/pull/${number}` }];

describe('make status', () => {
  const A = flat({ 'src/App.tsx': 'a', '.figma-cli/project.json': 'm' });
  const B = flat({ 'src/App.tsx': 'b', '.figma-cli/project.json': 'm' });

  it('reports a saved-content pending entry as stale while preserving the raw tracker', () => {
    const path = 'src/App.tsx';
    const listed = (working, vfs) => ({ ...makeSide({ saved: A, working, state: { pendingCount: 1, pendingPaths: [path] } }),
      pendingVfsBlobs: new Map([[path, vfs.get(path).blob]]) });
    const result = buildStatus({ fileKey: KEY, make: listed(A, A), marker: parseMarker(null, KEY) });
    assert.equal(result.make.pendingCount, 0);
    assert.deepEqual(result.make.pendingPaths, []);
    assert.equal(result.make.rawPendingCount, 1);
    assert.deepEqual(result.make.stalePendingPaths, [path]);
    assert.equal(result.attention.some(item => item.includes('pending change')), false);
    const edited = buildStatus({ fileKey: KEY, make: listed(B, B), marker: parseMarker(null, KEY) });
    assert.equal(edited.make.pendingCount, 1);
    const editorOnly = buildStatus({ fileKey: KEY, make: listed(A, B), marker: parseMarker(null, KEY) });
    assert.equal(editorOnly.make.pendingCount, 1, 'an edit only the client VFS holds yet is still pending');
    assert.deepEqual(editorOnly.make.stalePendingPaths, []);
  });
  describe('team marker copies', () => {
    const MARKER_TEXT = JSON.stringify({ fileKey: KEY, repo: REPO, trunk: 'main' });
    const bytes = Buffer.from(MARKER_TEXT);
    const saved = flat({ 'src/App.tsx': 'a', '.figma-cli/project.json': MARKER_TEXT });
    const report = ({ working = saved, markerBytes = bytes, vfs = bytes, vfsError, state, makeFlat = saved, treeSource } = {}) => {
      const make = { ...makeSide({ saved: makeFlat, working, state }), markerBytes, ...(treeSource ? { treeSource } : {}) };
      return addMarkerState(buildStatus({ fileKey: KEY, make, marker: parseMarker(markerBytes, KEY) }),
        { make, vfsMarker: vfsError ? undefined : vfs, vfsMarkerError: vfsError, fileKey: KEY });
    };

    it('reports tab, sandbox and saved copies, and agree, with no attention when all three match', () => {
      const result = report();
      assert.equal(result.marker.agree, true);
      assert.deepEqual(result.marker.tab, { present: true, bytes: bytes.length, sha256: result.marker.tab.sha256, blob: blob(MARKER_TEXT) });
      assert.equal(result.marker.sandbox.blob, result.marker.saved.blob);
      assert.equal(result.marker.saved.blob, blob(MARKER_TEXT));
      assert.deepEqual(result.attention, []);
      assert.equal(result.ok, true);
      assert.deepEqual(result.make.unsavedPaths, []);
      assert.doesNotMatch(JSON.stringify(result.marker), new RegExp(`${REPO}|trunk`), 'the marker is reported by size and hash, never content');
    });

    it('raises an attention line naming the open tab when only its copy is missing', () => {
      const result = report({ vfs: null });
      assert.equal(result.marker.agree, false);
      assert.deepEqual(result.marker.tab, { present: false });
            assert.match(result.attention.at(-1), /disagree: the open tab \(client VFS\) has no copy; the sandbox holds \d+ bytes.*The open tab is the copy that differs from Make's saved version/);
      assert.equal(statusExitCode(result), 2);
    });

    it('names the sandbox, and lists unsaved paths by content, when its copy differs', () => {
      const config = text => flat({ '.figma/make/site.json': text });
      const result = report({ working: new Map([...flat({ 'src/App.tsx': 'b' }), ...config('y')]), markerBytes: null, makeFlat: new Map([...saved, ...config('x')]) });
      assert.match(result.attention.at(-1), /the sandbox has no copy.*The sandbox is the copy that differs/);
      assert.match(result.attention.at(-1), /Make holds 1 unsaved path\(s\) \["src\/App\.tsx"\]: a reload drops them/);
      assert.deepEqual(result.make.unsavedPaths, ['.figma-cli/project.json', 'src/App.tsx'], 'by content, Make-managed config left out');
    });

    it('says stop and report when both copies differ from the saved version, or the saved version is unknown', () => {
      const both = report({ vfs: Buffer.from('{"a":1}'), markerBytes: Buffer.from('{"b":2}'), working: new Map([...saved, ...flat({ 'src/App.tsx': 'b' })]) });
      assert.match(both.attention.at(-1), /Both copies differ from Make's saved version.*Make holds 1 unsaved path\(s\) \["src\/App\.tsx"\] that a reload would drop; name them in the report\. Stop here and report this to a repo admin, with the hashes above/);
      assert.doesNotMatch(both.attention.at(-1), /close the Make file/);
      const unknown = report({ vfs: null, treeSource: 'sandbox-head', working: new Map([...saved, ...flat({ 'src/App.tsx': 'b' })]) });
      assert.deepEqual(unknown.marker.saved, { present: null });
      assert.equal(unknown.make.unsavedPaths, null);
      assert.match(unknown.attention.at(-1), /the saved version is unknown.*cannot tell which copy is right\. What Make holds unsaved could not be read\. Stop here and report this/);
      assert.doesNotMatch(unknown.attention.at(-1), /src\/App\.tsx/);
      const agreeing = report({ treeSource: 'sandbox-head' });
      assert.equal(agreeing.marker.agree, true, 'an unknown saved copy leaves agreement to the tab and the sandbox');
      assert.deepEqual(agreeing.attention, []);
    });

    it('flags a marker that both copies hold but the saved version does not, and an unreadable tab copy', () => {
      const unsaved = report({ makeFlat: flat({ 'src/App.tsx': 'a' }) });
      assert.equal(unsaved.marker.agree, false);
      assert.match(unsaved.attention.at(-1), /is not what Make's saved version holds: the open tab and the sandbox agree.*the saved version has none\. It is an unsaved change\./);
      const unreadable = report({ vfsError: 'Make is busy' });
      assert.equal(unreadable.marker.agree, null);
      assert.deepEqual(unreadable.marker.tab, { present: null, error: 'Make is busy' });
      assert.match(unreadable.attention.at(-1), /copy of \.figma-cli\/project\.json could not be read: Make is busy/);
    });

    it('lists an edit only the open tab holds, but not a stale pending entry Make already saved', () => {
      const listed = vfsBlob => {
        const make = { ...makeSide({ saved, state: { pendingCount: 1, pendingPaths: ['src/App.tsx'] } }), markerBytes: bytes,
          pendingVfsBlobs: new Map([['src/App.tsx', vfsBlob]]) };
        return addMarkerState(buildStatus({ fileKey: KEY, make, marker: parseMarker(bytes, KEY) }), { make, vfsMarker: null, fileKey: KEY });
      };
      const stale = listed(blob('a'));
      assert.deepEqual(stale.make.stalePendingPaths, ['src/App.tsx']);
      assert.match(stale.attention.at(-1), /No unsaved path was found by content, so a reload should lose nothing\./);
      assert.doesNotMatch(stale.attention.at(-1), /src\/App\.tsx/);
      const editorOnly = listed(blob('b'));
      assert.deepEqual(editorOnly.make.pendingPaths, ['src/App.tsx']);
      assert.deepEqual(editorOnly.make.unsavedPaths, [], 'the sandbox has not seen the edit yet');
      assert.match(editorOnly.attention.at(-1), /Make holds 1 unsaved path\(s\) \["src\/App\.tsx"\]: a reload drops them/);
    });

    it('lists a saved checkpoint addition Make still lists once the open tab has edited it', () => {
      const withAddition = new Map([...saved, ...flat({ 'src/saved.ts': 'S' })]);
      const listed = vfsBlob => {
        const make = { ...makeSide({ saved: withAddition, state: { pendingCount: 1, pendingPaths: ['src/saved.ts'] } }), markerBytes: bytes,
          headRef: 'ref: refs/heads/main', headFlat: saved, checkpoint: { activeRef: 'refs/heads/main', sourceCommit: sha('c') },
          pendingVfsBlobs: new Map([['src/saved.ts', vfsBlob]]) };
        return addMarkerState(buildStatus({ fileKey: KEY, make, marker: parseMarker(bytes, KEY) }), { make, vfsMarker: null, fileKey: KEY });
      };
      const edited = listed(blob('T'));
      assert.deepEqual(edited.make.pendingPaths, ['src/saved.ts']);
      assert.match(edited.attention.at(-1), /Make holds 1 unsaved path\(s\) \["src\/saved\.ts"\]: a reload drops them/);
      const untouched = listed(blob('S'));
      assert.deepEqual(untouched.make.stalePendingPaths, ['src/saved.ts']);
      assert.match(untouched.attention.at(-1), /No unsaved path was found by content, so a reload should lose nothing\./);
    });
  });

  const C = flat({ 'src/App.tsx': 'c', '.figma-cli/project.json': 'm' });
  const reviewed = [{ sha: sha('d'), author: { login: 'dev' } }];

  it('in-sync with reviewed commits and an admin caller exits 0, using only GET paths', async () => {
    const { result, calls } = await status({ make: makeSide({ saved: A }),
      routes: repoRoutes({ main: A, base: A, commits: reviewed, pulls: { [sha('d')]: merged(4) } }) });
    assert.equal(result.github.relation, 'in-sync');
    assert.equal(result.github.base.tag, 'make-deploy/2', 'the highest tag number wins');
    assert.equal(result.github.base.receipt, 'parsed');
    assert.equal(result.github.base.flat, undefined, 'internal trees are not reported');
    assert.equal(result.github.permission, 'admin');
    assert.equal(result.github.mayDeploy, true);
    assert.equal(result.github.mirror.state, 'safe');
    assert.deepEqual(result.attention, []);
    assert.equal(statusExitCode(result), 0);
    assert.equal(result.mode.mode, 'team');
    assert.ok(calls.every(path => !path.includes(' ')));
  });

  it('compares without the team marker when main holds none, as make deploy does', async () => {
    const plain = flat({ 'src/App.tsx': 'a' });
    const { result } = await status({ make: makeSide({ saved: A }), routes: repoRoutes({ main: plain, base: plain, commits: [] }) });
    assert.equal(result.github.relation, 'in-sync');
    assert.equal(result.github.markerOutsideMain, true);
    assert.deepEqual(result.github.differingPaths, []);
    const edited = await status({ make: makeSide({ saved: B }), routes: repoRoutes({ main: plain, base: plain, commits: [] }) });
    assert.equal(edited.result.github.relation, 'make-ahead');
  });

  it('leaves the repo-only _vaults/ notes out of the comparison, as make deploy does', async () => {
    const withVault = flat({ 'src/App.tsx': 'a', '.figma-cli/project.json': 'm', '_vaults/proto/wiki/index.md': 'v' });
    const { result } = await status({ make: makeSide({ saved: A }), routes: repoRoutes({ main: withVault, base: withVault, commits: [] }) });
    assert.equal(result.github.relation, 'in-sync');
    assert.deepEqual(result.github.differingPaths, []);
  });

  it('reports make-ahead, git-ahead and diverged against the receipt base', async () => {
    const cases = [[B, A, A, 'make-ahead'], [A, B, A, 'git-ahead'], [B, C, A, 'diverged']];
    for (const [saved, main, base, relation] of cases) {
      const { result } = await status({ make: makeSide({ saved }), routes: repoRoutes({ main, base, commits: [] }) });
      assert.equal(result.github.relation, relation);
      assert.deepEqual(result.github.differingPaths, ['src/App.tsx']);
      assert.equal(statusExitCode(result), 2);
      assert.ok(result.attention.includes(`Make is ${relation} relative to main`));
    }
  });

  it('leaves saved-tree comparisons unknown when the saved commit is unreadable', async () => {
    for (const [sandbox, main] of [[A, A], [A, B], [B, A], [B, C]]) {
      const make = { ...makeSide({ saved: sandbox, working: B }), treeSource: 'sandbox-head', savedMissing: true };
      const { result } = await status({ make, routes: repoRoutes({ main, base: A, commits: [] }) });
      assert.equal(result.make.savedVersionReadable, false);
      assert.equal(result.github.relation, 'unknown');
      assert.equal(result.github.differingPaths, null);
      assert.doesNotMatch(result.attention.join('\n'), /working copy differs from its saved tree/);
      assert.match(result.attention.join('\n'), /reload that tab/);
      assert.equal(result.ok, false);
      assert.equal(statusExitCode(result), 2);
    }
    const make = { ...makeSide({ saved: A, working: B, lfs: ['src/App.tsx'] }), treeSource: 'sandbox-head', savedMissing: true };
    const { result } = await status({ make, routes: repoRoutes({ main: A, base: A, commits: [] }) });
    assert.equal(result.github.comparedWithoutLfs.make, null);
  });

  it('flags unreviewed commits on main without guessing which ones Make made', async () => {
    const commits = [{ sha: sha('d'), author: { login: 'figma[bot]' } }, { sha: sha('e'), author: { login: 'admin' } },
      { sha: sha('f'), author: { login: 'dev' } }];
    const { result } = await status({ make: makeSide({ saved: A }),
      routes: repoRoutes({ main: B, base: A, commits, pulls: { [sha('f')]: merged(7),
        [sha('e')]: [{ merged_at: null, base: { ref: 'main' } }, { merged_at: 'x', base: { ref: 'release' } }] } }) });
    assert.deepEqual(result.github.unreviewed, [
      { sha: sha('d'), author: 'figma[bot]', fromMake: true },
      { sha: sha('e'), author: 'admin', fromMake: false },
    ]);
    assert.ok(result.attention.includes('2 commit(s) on main did not come from a merged PR'));
  });

  it('judges mirror safety on the working copy, including unsaved edits', async () => {
    const make = (saved, working) => makeSide({ saved, working, state: { pendingCount: working === saved ? 0 : 1 } });
    const nonMake = [{ sha: sha('e'), author: { login: 'dev' } }];
    const bot = [{ sha: sha('d'), author: { login: 'figma[bot]' } }];
    let { result } = await status({ make: make(A, B), routes: repoRoutes({ main: B, base: A, commits: nonMake }) });
    assert.equal(result.github.mirror.state, 'safe');
    assert.match(result.github.mirror.reason, /working copy equals main/);
    ({ result } = await status({ make: make(A, A), routes: repoRoutes({ main: B, base: A, commits: nonMake }) }));
    assert.equal(result.github.mirror.state, 'unsafe');
    assert.match(result.github.mirror.reason, /overwrite 1 path\(s\) on main that Make's saved version does not hold/);
    const nonMakeMirror = result.github.mirror;
    ({ result } = await status({ make: make(B, C), routes: repoRoutes({ main: B, base: A, commits: nonMake }) }));
    assert.equal(result.github.mirror.state, 'safe', 'main holds only what the saved version holds');
    assert.match(result.github.mirror.reason, /unsaved Make changes would be pushed/);
    ({ result } = await status({ make: make(A, A), routes: repoRoutes({ main: B, base: A, commits: bot }) }));
    assert.equal(result.github.mirror.state, 'unsafe', 'the figma[bot] login proves nothing about the content');
    assert.deepEqual(result.github.mirror, nonMakeMirror, 'the author label only changes the displayed commit');
  });

  // Make's commits carry free-text author fields, and GitHub shows whichever
  // account registered the address, or none.
  const signatures = [
    { author: { login: 'figma[bot]' } },
    { author: { login: 'someone-else' }, commit: { author: { name: 'Figma Make', email: 'noreply@figma.com' } } },
    { author: null, commit: { author: { name: 'Figma Make', email: 'noreply@figma.com' } } },
    { author: { login: 'dev' }, commit: { author: { name: 'Dev', email: 'dev@example.invalid' } } },
  ];
  const mirrorsFor = async ({ make, ...routes }) => {
    const mirrors = [];
    for (const signature of signatures) {
      const { result } = await status({ make, routes: repoRoutes({ ...routes, commits: [{ sha: sha('d'), ...signature }] }) });
      mirrors.push(result.github.mirror);
    }
    return mirrors;
  };

  it('calls a freshly linked file safe to mirror by content, whoever GitHub shows as the author', async () => {
    const plain = flat({ 'src/App.tsx': 'a' });
    const mirrors = await mirrorsFor({ make: makeSide({ saved: A }), main: plain });
    assert.deepEqual(mirrors.map(mirror => mirror.state), signatures.map(() => 'safe'));
    assert.equal(new Set(mirrors.map(mirror => mirror.reason)).size, 1, 'the reason does not depend on the author either');
  });

  it('calls content Make never saved unsafe to mirror, whoever GitHub shows as the author', async () => {
    const mirrors = await mirrorsFor({ make: makeSide({ saved: A }), main: B, base: A });
    assert.deepEqual(mirrors.map(mirror => mirror.state), signatures.map(() => 'unsafe'));
    assert.equal(new Set(mirrors.map(mirror => mirror.reason)).size, 1);
  });

  it('keeps the mirror unsafe when a Push would undo a change on main', async () => {
    const commits = [{ sha: sha('e'), author: { login: 'dev' } }];
    const pulls = { [sha('e')]: merged(9) };
    const withOld = new Map([...A, ...flat({ 'src/old.ts': 'o' })]);
    const cases = {
      'a revert to content the sandbox commit still holds': { make: { ...makeSide({ saved: B }), headFlat: A }, main: A, base: B },
      'a file main deleted': { make: makeSide({ saved: withOld }), main: A, base: withOld },
      'a team marker main removed': { make: makeSide({ saved: A }), main: flat({ 'src/App.tsx': 'a' }), base: A },
      'repo-only notes Make never holds': { make: makeSide({ saved: A }), main: new Map([...A, ...flat({ '_vaults/proto/wiki/index.md': 'v' })]), base: A },
      'a saved version Make cannot read': { make: { ...makeSide({ saved: A, working: B }), treeSource: 'sandbox-head' }, main: A, base: B },
    };
    for (const [name, { make, main, base }] of Object.entries(cases)) {
      const { result } = await status({ make, routes: repoRoutes({ main, base, commits, pulls }) });
      assert.notEqual(result.github.mirror.state, 'safe', name);
    }
  });

  it('does not call the mirror safe only because main has not moved since the deploy', async () => {
    const withPath = path => new Map([...A, ...flat({ [path]: 'v' })]);
    const vault = withPath('_vaults/proto/wiki/index.md');
    const ignore = withPath('.figma-cli/deploy-ignore');
    const image = withPath('public/a.png');
    const unreadable = { ...makeSide({ saved: A, working: B }), treeSource: 'sandbox-head' };
    const cases = {
      'repo-only notes': [makeSide({ saved: A }), vault, 'unsafe'],
      'the deploy ignore list': [makeSide({ saved: A }), ignore, 'unsafe'],
      'an LFS file Make never had': [makeSide({ saved: A, lfs: ['public/a.png'] }), image, 'unsafe'],
      'an unreadable saved version': [unreadable, A, 'unknown'],
    };
    for (const [name, [make, main, state]] of Object.entries(cases)) {
      const { result } = await status({ make, routes: repoRoutes({ main, base: main, commits: [] }) });
      assert.equal(result.github.commitsChecked, 0);
      assert.equal(result.github.mirror.state, state, name);
      assert.ok(result.attention.some(item => item.startsWith(`Mirror ${state}: `)), name);
    }
    const { result } = await status({ make: makeSide({ saved: A, working: B }), routes: repoRoutes({ main: A, base: A, commits: [] }) });
    assert.equal(result.github.mirror.state, 'safe', 'the saved version still holds everything main does');
  });

  it('without a deploy tag reports no-base and checks the whole history', async () => {
    const commits = [{ sha: sha('d'), author: { login: 'figma[bot]' } }];
    const { result, calls } = await status({ make: makeSide({ saved: A }), routes: repoRoutes({ main: B, commits }) });
    assert.equal(result.github.base, null);
    assert.equal(result.github.relation, 'no-base');
    assert.ok(calls.includes(`repos/${REPO}/commits?sha=${sha('a')}&per_page=100`));
    const insync = await status({ make: makeSide({ saved: A }), routes: repoRoutes({ main: A, commits }) });
    assert.equal(insync.result.github.relation, 'in-sync');
  });

  it('fails closed on truncation, rewritten history, a receipt mismatch and a lightweight tag', async () => {
    let { result } = await status({ make: makeSide({ saved: A }),
      routes: repoRoutes({ main: B, commits: Array.from({ length: 100 }, (_, i) => ({ sha: i.toString(16).padStart(40, '0'), author: { login: 'figma[bot]' } })) }) });
    assert.equal(result.github.truncated, true);
    assert.equal(result.github.mirror.state, 'unsafe');
    ({ result } = await status({ make: makeSide({ saved: A, working: B }),
      routes: repoRoutes({ main: A, commits: Array.from({ length: 100 }, (_, i) => ({ sha: i.toString(16).padStart(40, '0'), author: { login: 'figma[bot]' } })) }) }));
    assert.equal(result.github.truncated, true);
    assert.equal(result.github.mirror.state, 'unknown');
    ({ result } = await status({ make: makeSide({ saved: A }), routes: repoRoutes({ main: A, base: A, commits: [], compareStatus: 'diverged' }) }));
    assert.ok(result.attention.includes('main no longer descends from make-deploy/2'));
    ({ result } = await status({ make: makeSide({ saved: A }), routes: repoRoutes({ main: A, base: A, commits: [], receiptTree: treeOf(B) }) }));
    assert.match(result.github.base.receiptMismatch, /receipt mainTree/);
    ({ result } = await status({ make: makeSide({ saved: A }), routes: repoRoutes({ main: A, base: A, commits: [], tag: 'lightweight' }) }));
    assert.equal(result.github.base.receipt, 'none');
    assert.equal(result.github.relation, 'in-sync');
  });

  it('calls an unchanged Push safe even when commit review is truncated', async () => {
    const commits = Array.from({ length: 100 }, (_, i) => ({ sha: i.toString(16).padStart(40, '0'), author: { login: 'dev' } }));
    const { result } = await status({ make: makeSide({ saved: A }), routes: repoRoutes({ main: A, commits }) });
    assert.equal(result.github.truncated, true);
    assert.equal(result.github.mirror.state, 'safe');
    assert.match(result.github.mirror.reason, /working copy equals main/);
  });

  it('reports the caller permission; only admin may deploy', async () => {
    for (const [permissions, expected] of [[{ maintain: true, push: true }, 'maintain'], [{ push: true }, 'write'], [{ pull: true }, 'read'], [{}, 'none']]) {
      const { result } = await status({ make: makeSide({ saved: A }), routes: repoRoutes({ main: A, commits: [], permissions }) });
      assert.equal(result.github.permission, expected);
      assert.equal(result.github.mayDeploy, false);
    }
  });

  it('compares LFS paths outside the tree join', async () => {
    // Make's git stores the LFS pointer; GitHub holds the raw bytes.
    const png = content => new Map([...A, ['public/a.png', { mode: '100644', blob: blob(content) }]]);
    const make = makeSide({ saved: png('pointer'), lfs: ['public/a.png'] });
    const { result } = await status({ make, routes: repoRoutes({ main: png('raw'), commits: [] }) });
    assert.equal(result.github.relation, 'in-sync');
    assert.ok(result.github.comparedWithoutLfs);
    assert.ok(result.attention.some(item => /1 LFS path/.test(item)));
  });

  it('leaves LFS paths out of the working-vs-saved and mirror comparisons', async () => {
    const png = content => new Map([...A, ['public/a.png', { mode: '100644', blob: blob(content) }]]);
    const make = makeSide({ saved: png('pointer'), working: png('raw'), lfs: ['public/a.png'] });
    const { result } = await status({ make, routes: repoRoutes({ main: png('raw'), commits: [{ sha: sha('d'), author: { login: 'dev' } }],
      pulls: { [sha('d')]: merged(1) } }) });
    assert.ok(!result.attention.includes('The Make working copy differs from its saved tree'));
    assert.equal(result.github.mirror.state, 'safe');
    assert.match(result.github.mirror.reason, /equals main$/);
  });

  it('hashes submodule gitlinks instead of failing the status', async () => {
    const withSubmodule = new Map([...A, ['vendor/lib', { mode: '160000', blob: sha('e') }]]);
    const { result } = await status({ make: makeSide({ saved: withSubmodule }), routes: repoRoutes({ main: withSubmodule, commits: [] }) });
    assert.equal(result.github.relation, 'in-sync');
  });

  it('status mode uses a recorded repo link when --repo is omitted', () => {
    const result = buildStatus({ fileKey: KEY, make: makeSide({ saved: A }), marker: parseMarker(null, KEY), linked: REPO });
    assert.equal(result.mode.mode, 'ambiguous');
    assert.equal(result.mode.source, 'linked');
  });

  it('reports Make-side problems: no baseline, pending, AI-turn baseline in team mode, generation, ambiguous mode', async () => {
    const history = { generationInProgress: true, ambiguous: false, aiTurns: 3, latest: { versionNumber: 5, gitSha: sha('c') } };
    const { result } = await status({ make: makeSide({ saved: A, working: B, history, state: { hasBaseline: false, pendingCount: 2 } }),
      routes: repoRoutes({ main: A, commits: [] }) });
    for (const item of ['Make has no saved version (baseline); make save-version --first-version can create one', 'Make has 2 pending change(s)', 'A Make AI generation is running',
      'Make\'s saved version came from an AI turn, which team mode does not allow', 'The Make working copy differs from its saved tree']) {
      assert.ok(result.attention.includes(item), item);
    }
    const ambiguous = await status({ make: makeSide({ saved: A }), markerBytes: null, routes: repoRoutes({ main: A, commits: [] }) });
    assert.equal(ambiguous.result.mode.mode, 'ambiguous');
    assert.equal(statusExitCode(ambiguous.result), 2);
  });

  it('a solo file without --repo is clean, and a GitHub failure exits 1', async () => {
    const solo = buildStatus({ fileKey: KEY, make: makeSide({ saved: A }), marker: parseMarker(null, KEY) });
    assert.equal(solo.mode.mode, 'solo');
    assert.equal(solo.github, undefined);
    assert.equal(statusExitCode(solo), 0);
    const { result } = await status({ make: makeSide({ saved: A }), routes: { [`repos/${REPO}`]: new Error('HTTP 404') } });
    assert.equal(result.github.error, 'HTTP 404');
    assert.equal(statusExitCode(result), 1);
  });
});
