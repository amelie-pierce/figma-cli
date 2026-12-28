import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isIgnored, parseIgnore } from './git-tree.js';
import { batchBarred, chunkBatch, DEPENDENCY_FILES } from './make-batch.js';
import { requireGitMode, TREE_HIDDEN_ROOT_FILES } from './make-durable.js';
import { savedBaseline, savedCheckpointAdds } from './make-checkpoint.js';
import { requireLocalVendorUnedited } from './make-vendor-lock.js';
import { isSizeChecked, sizeWarnings } from './make-size.js';
import { isUninventoried, notInventoried } from './make-unread.js';
import { markerDisagreement, markerViews } from './make-marker-state.js';
import { contentDiff, dependencyAheadNote, dependencyChanges, unsavedEdits, unsavedPaths } from './make-unsaved.js';
import { describeCommentEntry } from './make-comment-entry.js';
import { reloadReminder, staleSaveNotice, staleTabNotice, untaggedDeployNotice } from './make-deploy-notices.js';
import { importOrder } from './make-deploy-order.js';
import { nextDeploySequence } from './make-deploy-runner.js';
import { install as installProject } from './make-local.js';
import { readRepoAccess } from './make-mode.js';
import { detectMode, ghRunner, isMakeManaged, isRepoOnly, lfsMatcher, parseMarker, PROJECT_EXCLUDES, PROJECT_MARKER, repoName } from './make-project.js';
import { currentBranch, defaultRun, fetchMain, projectScripts, requireNoOperation, revOf, teamContext, TRUNK } from './make-team.js';

// `make deploy`: a repo admin deploys GitHub main, from a local clone, into
// the team-mode Make file. Dry run (the default) writes a reviewed plan;
// --apply re-plans, writes the planned paths through the durable client VFS,
// saves one version `deploy <sha7>` and writes a private receipt. A normal
// deploy checks the project root and pushes the annotated make-deploy/<n>
// tag then; an override requires a fresh-reload --verify before tagging.
// --verify, --resume and --abort
// finish or undo an interrupted deploy from its receipt. The tag's receipt is
// the shared base `make status` and the next deploy compare against.

export const PLAN_SCHEMA = 'figma-cli/make-deploy-plan@1';
export const RECEIPT_SCHEMA = 'figma-cli/make-deploy-receipt@1';
export const TAG_PREFIX = 'make-deploy/';
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEPLOY_CODES = Object.freeze(['DEPLOY_SOLO', 'DEPLOY_NOT_TEAM', 'DEPLOY_REPO_MISMATCH', 'DEPLOY_NOT_ADMIN', 'DEPLOY_GH_FAILED',
  'DEPLOY_NOT_MAIN', 'DEPLOY_DIRTY', 'DEPLOY_VENDOR_EDITED', 'DEPLOY_NOT_CURRENT', 'DEPLOY_UNREVIEWED', 'DEPLOY_INSTALL_FAILED', 'DEPLOY_BUILD_FAILED',
  'DEPLOY_MAKE_BUSY', 'DEPLOY_MAKE_STATE', 'DEPLOY_CHECKPOINT_METADATA', 'DEPLOY_MAKE_AHEAD', 'DEPLOY_UNFINISHED', 'DEPLOY_BINARY', 'DEPLOY_LFS',
  'DEPLOY_UNSUPPORTED_PATH', 'DEPLOY_IGNORE', 'DEPLOY_MARKER', 'DEPLOY_NOTHING', 'DEPLOY_STALE_PLAN', 'DEPLOY_MAIN_MOVED', 'DEPLOY_TAG_CLASH',
  'DEPLOY_WRITE_FAILED', 'DEPLOY_SAVE_UNCERTAIN', 'DEPLOY_DRIFT', 'DEPLOY_TAG_FAILED', 'DEPLOY_RECEIPT', 'DEPLOY_VERIFY_FAILED',
  'DEPLOY_WRITER_LOCKED', 'DEPLOY_STALE_LOCK']);

// Receipt stages. A blocking stage must be finished (--verify, --resume or
// --abort) before the next deploy of that file plans. After saved-drift or
// tag-clash the version exists, so the next dry run plans from it.
const BLOCKING = Object.freeze(['writing', 'written', 'saving', 'save-uncertain', 'saved-unverified', 'saved', 'tag-pending']);
const KNOWN_BASE = Object.freeze(['saved-drift', 'tag-clash']);
const BEFORE_SAVE = Object.freeze(['writing', 'written']);
// A receipt left at 'saving' (the process died before or inside the save) may
// also resume: the saved-version guard in resumable() refuses it once Make
// saved a version, and the save itself pins the saved version.
const RESUMABLE = Object.freeze([...BEFORE_SAVE, 'saving']);

// Make runs its own install in the sandbox when one of these root files
// changes, and rewrites the lockfile to match package.json (live, 1 to 2.5 s
// later). createVersion commits a lockfile only when Make's client wrote it,
// not when Make's install did: a scratch deploy that wrote the lockfile before
// package.json saved the old lockfile. So package.json goes after the other
// files and the lockfiles go last, each written through the client even when
// Make's install already holds main's content; Make is waited on until idle
// after each, and a planned one Make regenerated is written again.
export const isDependency = path => DEPENDENCY_FILES.includes(path);
const isLockfile = path => TREE_HIDDEN_ROOT_FILES.includes(path);
// A lockfile Make's install already rewrote to main's content before the
// deploy started: no original to back up or restore.
const noOriginal = file => isLockfile(file.path) && file.beforeSha256 === file.afterSha256;
// Deletes follow the other writes: deleting a top-level folder's only file
// drops the folder from Make's tree, and creates under it would then refuse
// (LMA: public/favicon.svg ran before the public/fonts adds).
const writeRank = (path, removes) => (isLockfile(path) ? 3 : path === 'package.json' ? 2 : removes ? 1 : 0);
const writeOrder = removes => (a, b) => writeRank(a.path, removes(a)) - writeRank(b.path, removes(b)) || (a.path < b.path ? -1 : 1);
const byWriteOrder = writeOrder(file => file.op === 'delete');
// Abort undoes an add with a delete and a delete with a create.
const byRestoreOrder = writeOrder(file => file.op === 'add');
// Entry files (the ones that import the whole app tree) are written last, so
// Make never compiles a half-written app. Which files they are is configurable.
export const DEFAULT_ENTRIES = Object.freeze(['src/App.tsx', 'src/main.tsx']);
export const normalizeEntries = list => [...new Set((list?.length ? list : DEFAULT_ENTRIES).map(path => String(path).trim().replace(/^\.\//, '')).filter(Boolean))];
// What an entry file holds while the rest of an existing app is updated: it
// imports nothing from the app tree, so Make's build stays valid. A mounting
// entry renders nothing; any other entry is a component that renders nothing,
// exported both ways so an old importer still resolves it.
export function entryPlaceholder(path) {
  const name = path.split('/').pop().replace(/\.[^.]+$/, '');
  if (['main', 'index', 'entry'].includes(name)) {
    return `import { createRoot } from "react-dom/client";\n\ncreateRoot(document.getElementById("root")${/\.m?tsx?$/.test(path) ? '!' : ''}).render(null);\n`;
  }
  return 'export function App() {\n  return null;\n}\n\nexport default App;\n';
}
// Plan order: files in import order (a file's local imports first), then
// deletes, package.json and the lockfiles, then the entry files in list order.
function orderPlan(files, entries, texts) {
  const entryOf = file => (file.op === 'delete' ? -1 : entries.indexOf(file.path));
  const body = files.filter(file => entryOf(file) < 0 && writeRank(file.path, file.op === 'delete') === 0);
  const byPath = new Map(body.map(file => [file.path, file]));
  return [...importOrder(new Map(body.map(file => [file.path, texts.get(file.path)]))).map(path => byPath.get(path)),
    ...files.filter(file => entryOf(file) < 0 && writeRank(file.path, file.op === 'delete') > 0).sort(byWriteOrder),
    ...files.filter(file => entryOf(file) >= 0).sort((a, b) => entryOf(a) - entryOf(b))];
}
// How the entry files are written (recorded in the plan). 'two-batch': every
// entry is new to Make, so batch 1 (everything else) is saved first and the
// entries follow. 'unwire': an entry already in Make is replaced by its
// placeholder first and by the real file last. 'last': order only (an
// override saves once, so it never splits a deploy in two).
function entryPlan(files, list, overrideMake) {
  const present = list.filter(path => files.some(file => file.path === path && file.op !== 'delete'));
  const modified = present.filter(path => files.find(file => file.path === path).op === 'modify');
  const mode = !present.length || files.length === present.length ? 'last'
    : modified.length ? 'unwire' : overrideMake ? 'last' : 'two-batch';
  return { list, files: present, mode, unwire: mode === 'unwire' ? modified : [] };
}
// Top-level folders of planned paths. Each held Make files when the plan was
// built (a new top-level folder is refused), so it is in the saved base even
// when an earlier delete of this deploy emptied it.
const baseFolders = plan => [...new Set(plan.files.filter(file => file.path.includes('/')).map(file => file.path.split('/')[0]))];
// How many times one path is tried, and how many settle-and-check rounds run.
const ROUNDS = 3;
// Idle means: no busy editor, no loading state, and the persistence state and
// dependency hashes unchanged for quietMs. Live, Make never reported busy
// while its install rewrote the lockfile.
const SETTLE = Object.freeze({ quietMs: 10000, pollMs: 1000, timeoutMs: 180000 });

const sha256 = value => createHash('sha256').update(value).digest('hex');
const short = sha => String(sha).slice(0, 7);
const SHA = /^[a-f0-9]{40}$/;
const matchesOrUnder = rules => path =>
  path.split('/').some((_, index, parts) => isIgnored(rules, parts.slice(0, index + 1).join('/'), index < parts.length - 1));
const isHardExcluded = matchesOrUnder(parseIgnore(PROJECT_EXCLUDES.join('\n')));
const alwaysExcluded = path => isHardExcluded(path) || isMakeManaged(path) || isRepoOnly(path) ||
  path === '.git' || path.startsWith('.git/') || path === 'node_modules' || path.startsWith('node_modules/');
const protectedPath = (path, ignored, mainFlat) => alwaysExcluded(path) || ignored(path) ||
  (path === PROJECT_MARKER && !mainFlat.has(path));
const excludedReason = path => isRepoOnly(path) ? 'never deployed: project vault notes stay in the repo'
  : isMakeManaged(path) ? 'never deployed: Make manages its own config' : 'never deployed: Make manages it or it can hold secrets';

// main may commit DEPLOY_IGNORE: gitignore-style patterns for paths deploy
// never writes, creates or deletes on either side. Repo-only development files
// (docs, scripts, tests) stay in GitHub; Make-only files (Make's own AGENTS.md)
// stay in Make. A path is ignored when it or one of its folders matches. The
// file itself is repo-only. Patterns only remove paths from the comparison:
// every other path still meets every guard.
export const DEPLOY_IGNORE = '.figma-cli/deploy-ignore';
export function ignorePatterns(bytes) {
  if (bytes == null) return [];
  const text = decode(bytes)?.replace(/^\uFEFF/, '');
  if (text == null) fail(`main's ${DEPLOY_IGNORE} is not UTF-8 text. Fix it through a pull request. Nothing was deployed.`, 'DEPLOY_IGNORE');
  return text.split(/\r?\n/).map(line => line.replace(/(?<!\\)\s+$/, '')).filter(line => line && !line.startsWith('#'));
}
export function ignoreMatcher(patterns = []) {
  const matches = matchesOrUnder(parseIgnore(patterns.join('\n')));
  return path => path === DEPLOY_IGNORE || matches(path);
}
const ignoreOf = (flat, bytes) => {
  const entry = flat.get(DEPLOY_IGNORE);
  return entry ? ignorePatterns(bytes(entry.blob)) : [];
};

export function fail(message, code, extra = {}) {
  const error = new Error(message);
  if (code) error.code = code;
  Object.assign(error, extra);
  throw error;
}

// --- private files -----------------------------------------------------------

export const deployDir = (home = homedir()) => join(home, '.figma-cli', 'deploys');

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return path;
}

function readJson(path, what) {
  let value;
  try { value = JSON.parse(readFileSync(resolve(path), 'utf8')); }
  catch (error) { fail(`Cannot read the ${what} ${path}: ${error.message}`, 'DEPLOY_RECEIPT'); }
  return value;
}

// The digest covers everything the plan decides; who applies it does not.
export function planDigest(plan) {
  const { digest, planPath, ...core } = plan;
  return sha256(JSON.stringify(core));
}

export function readPlan(path) {
  const plan = readJson(path, 'deploy plan');
  if (plan?.schema !== PLAN_SCHEMA || plan.digest !== planDigest(plan)) {
    fail(`${path} is not an unmodified deploy plan. Run a new dry run.`, 'DEPLOY_STALE_PLAN');
  }
  return plan;
}

export function readReceipt(path) {
  const receipt = readJson(path, 'deploy receipt');
  if (receipt?.schema !== RECEIPT_SCHEMA || !receipt.plan || receipt.planDigest !== planDigest(receipt.plan)) {
    fail(`${path} is not a figma-cli deploy receipt.`, 'DEPLOY_RECEIPT');
  }
  return { ...receipt, receiptPath: resolve(path) };
}

function saveReceipt(receipt) {
  const { receiptPath, ...body } = receipt;
  writeJson(receiptPath, body);
}

// Local receipts for one Make file that are not finished.
export function openReceipts(fileKey, { home } = {}) {
  const dir = deployDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => name.endsWith('.json')).map(name => {
    try { return { ...JSON.parse(readFileSync(join(dir, name), 'utf8')), receiptPath: join(dir, name) }; }
    catch { return null; }
  }).filter(receipt => receipt?.schema === RECEIPT_SCHEMA && receipt.fileKey === fileKey && receipt.outcome === 'uncertain' && !receipt.supersededBy);
}

function inventoryFromCommit(ctx, commit, readBlob, savedProtected, source) {
  const savedSha256 = new Map();
  const savedBlobs = new Map();
  try {
    for (const [path, entry] of lsTree(ctx, commit)) {
      if (entry.type !== 'blob') throw new Error('non-file path');
      if (savedProtected(path)) savedBlobs.set(path, entry.blob);
      else savedSha256.set(path, sha256(readBlob(ctx.root, entry.blob)));
    }
  } catch {
    fail(`Make saved copy is unreadable and the ${source} files cannot be verified against GitHub main. Nothing was deployed.`, 'DEPLOY_MAKE_STATE');
  }
  return { savedSha256, savedBlobs };
}

// A remote tag is the cross-machine record when this machine has no receipt.
// The tag's commit and public receipt must name the same main tree and Make
// saved pointer before its blobs can stand in for the missing saved commit.
function savedInventoryFromTag({ fileKey, repo, savedVersion, tags, ctx, readBlob, savedProtected }) {
  const tag = tags[0];
  if (!tag) fail('Make saved copy is unreadable and no deploy record exists for this file. Nothing was deployed.', 'DEPLOY_MAKE_STATE');
  let base;
  try { base = tagBase(ctx, tag); }
  catch (error) { fail(`Make saved copy is unreadable and ${tag.name} cannot be verified: ${error.message}`, 'DEPLOY_MAKE_STATE'); }
  if (ctx.git(['cat-file', '-t', `refs/tags/${tag.name}`]) !== 'tag') {
    fail(`Make saved copy is unreadable and ${tag.name} has no annotated deploy record. Nothing was deployed.`, 'DEPLOY_MAKE_STATE');
  }
  const record = receiptJson(ctx.git(['cat-file', 'tag', `refs/tags/${tag.name}`]));
  if (record?.schema !== RECEIPT_SCHEMA || record.fileKey !== fileKey ||
      typeof record.repo !== 'string' || record.repo.toLowerCase() !== repo.toLowerCase() || record.n !== tag.n) {
    fail(`Make saved copy is unreadable and ${tag.name}'s deploy record does not identify this file and repo. Nothing was deployed.`, 'DEPLOY_MAKE_STATE');
  }
  if (record.makeAfter?.versionGitSha !== savedVersion) {
    fail(`Make saved copy is unreadable and ${tag.name}'s deploy record does not match Make's saved pointer. Nothing was deployed.`, 'DEPLOY_MAKE_STATE');
  }
  if (!SHA.test(record.mainCommit || '') || record.mainCommit !== base.commit || record.mainTree !== base.mainTree ||
      (record.makeAfter.tree != null && record.makeAfter.tree !== base.mainTree)) {
    fail(`Make saved copy is unreadable and ${tag.name}'s deploy record does not match its tagged main tree. Nothing was deployed.`, 'DEPLOY_MAKE_STATE');
  }
  return { ...inventoryFromCommit(ctx, base.commit, readBlob, savedProtected, 'deploy tag record'),
    savedInventorySource: 'deploy-tag-record' };
}

// A missing saved commit may be reconstructed from the newest completed local
// receipt, or from the newest annotated deploy tag when no usable local receipt exists.
function savedInventoryFromRecord({ fileKey, repo, savedVersion, home, tags, ctx, readBlob, savedProtected }) {
  const dir = deployDir(home);
  const newest = existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.json')).map(name => {
    try {
      const value = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      return value?.schema === RECEIPT_SCHEMA && value.fileKey === fileKey ? { name, at: value.at || '' } : null;
    } catch { return null; }
  }).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name))[0] : null;
  if (newest) {
    try {
      let receipt;
      try { receipt = readReceipt(join(dir, newest.name)); }
      catch { fail('Make saved copy is unreadable and the newest deploy record is invalid. Nothing was deployed.', 'DEPLOY_MAKE_STATE'); }
      if (receipt.repo?.toLowerCase() !== repo.toLowerCase() || receipt.outcome !== 'ok' ||
          receipt.makeAfter?.versionGitSha !== savedVersion || !SHA.test(receipt.mainCommit || '') ||
          receipt.makeAfter?.tree !== receipt.mainTree) {
        fail('Make saved copy is unreadable and the newest deploy record does not match its saved pointer or tree. Nothing was deployed.', 'DEPLOY_MAKE_STATE');
      }
      const tree = ctx.tryGit(['rev-parse', '--verify', '--quiet', `${receipt.mainCommit}^{tree}`]);
      if (tree.status !== 0 || tree.stdout.trim() !== receipt.mainTree) {
        fail('Make saved copy is unreadable and the deploy record tree does not match its GitHub main commit. Nothing was deployed.', 'DEPLOY_MAKE_STATE');
      }
      return { ...inventoryFromCommit(ctx, receipt.mainCommit, readBlob, savedProtected, 'deploy record'),
        savedInventorySource: 'deploy-record' };
    } catch (error) {
      if (!tags.length) throw error;
    }
  }
  return savedInventoryFromTag({ fileKey, repo, savedVersion, tags, ctx, readBlob, savedProtected });
}

function recoverMissingSaved(status, { fileKey, repo, home, tags, ctx, readBlob, savedProtected }) {
  if (!status.savedMissing) return;
  const savedVersion = status.persistence?.savedVersion;
  if (!SHA.test(savedVersion || '')) fail('Make saved pointer is unavailable. Nothing was deployed.', 'DEPLOY_MAKE_STATE');
  Object.assign(status, savedInventoryFromRecord({ fileKey, repo, savedVersion, home, tags, ctx, readBlob, savedProtected }));
}

const recovery = receipt => {
  const where = `--file ${receipt.fileKey} --dir <clone>`;
  if (RESUMABLE.includes(receipt.stage)) return `figma-cli make deploy ${where} --resume ${receipt.receiptPath} (or --abort to restore Make)`;
  return `figma-cli make deploy ${where} --verify ${receipt.receiptPath}`;
};

// --- the local clone and GitHub ---------------------------------------------

// Every file of a commit or tree: path → { mode, type, blob }.
export function lsTree(ctx, rev) {
  const out = ctx.git(['ls-tree', '-r', '-z', '--full-tree', rev], `Reading the files of ${short(rev)}`);
  const flat = new Map();
  for (const entry of out.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, type, blob] = entry.slice(0, tab).split(' ');
    flat.set(entry.slice(tab + 1), { mode, type, blob });
  }
  return flat;
}

export function defaultReadBlob(root, blob) {
  const result = spawnSync('git', ['cat-file', 'blob', blob], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) fail(`Reading git object ${short(blob)} failed: ${String(result.stderr).trim().split('\n').pop()}`);
  return result.stdout;
}

// Deploy tags on GitHub, newest first: [{ n, name }].
export function remoteTags(ctx) {
  const out = ctx.git(['ls-remote', '--tags', 'origin', `refs/tags/${TAG_PREFIX}*`], 'Reading the deploy tags on GitHub');
  const tags = new Map();
  for (const line of out.split('\n').filter(Boolean)) {
    const n = new RegExp(`^refs/tags/${TAG_PREFIX}(\\d+)$`).exec(line.split('\t')[1] || '')?.[1];
    if (n != null) tags.set(Number(n), `${TAG_PREFIX}${n}`);
  }
  return [...tags].sort((a, b) => b[0] - a[0]).map(([n, name]) => ({ n, name }));
}

const receiptJson = message => {
  const start = typeof message === 'string' ? message.indexOf('{') : -1;
  if (start < 0) return null;
  try { return JSON.parse(message.slice(start)); } catch { return null; }
};

// The newest tag's base: the tagged commit's tree. A receipt naming another
// tree is refused rather than trusted.
export function tagBase(ctx, tag) {
  ctx.git(['fetch', '--quiet', '--no-tags', 'origin', `+refs/tags/${tag.name}:refs/tags/${tag.name}`], `Reading ${tag.name} from GitHub`);
  const commit = revOf(ctx, `refs/tags/${tag.name}`);
  if (!commit) fail(`${tag.name} does not point at a commit.`, 'DEPLOY_MAKE_STATE');
  const annotated = ctx.git(['cat-file', '-t', `refs/tags/${tag.name}`]) === 'tag';
  const receipt = annotated ? receiptJson(ctx.git(['cat-file', 'tag', `refs/tags/${tag.name}`])) : null;
  const commitTree = ctx.git(['rev-parse', `${commit}^{tree}`]);
  if (receipt?.mainTree != null && receipt.mainTree !== commitTree) {
    fail(`${tag.name}'s receipt names main tree ${receipt.mainTree}, but the tagged commit's tree is ${commitTree}. Nothing was deployed.`, 'DEPLOY_MAKE_STATE');
  }
  return { source: 'tag', tag: tag.name, commit, mainTree: commitTree, flat: lsTree(ctx, commitTree) };
}

async function ghCall(gh, args, what) {
  try { return await gh(args); }
  catch (error) { fail(`${what} through gh failed: ${error.message}. Check gh auth status. Nothing was deployed.`, 'DEPLOY_GH_FAILED'); }
}

// Deployers are the repo's admins, read through the caller's own gh login.
export async function requireAdmin(repo, gh) {
  let access;
  try { access = await readRepoAccess(repo, { gh }); }
  catch (error) { fail(`Cannot read ${repo} through gh: ${error.message}. Check gh auth status. Nothing was deployed.`, 'DEPLOY_GH_FAILED'); }
  if (access.permission !== 'admin') {
    fail(`Only admins of ${repo} may deploy to Make; your GitHub permission is ${access.permission}. Ask a repo admin to deploy.`, 'DEPLOY_NOT_ADMIN');
  }
  return access;
}

// main is unprotected, so review is a convention; deploy takes only a commit
// that arrived through a pull request merged into main.
export async function requireMergedPr(repo, sha, gh) {
  const pulls = await ghCall(gh, [`repos/${repo}/commits/${sha}/pulls`], `Checking how main ${short(sha)} landed`);
  const pr = (Array.isArray(pulls) ? pulls : []).find(pull => pull.merged_at && pull.base?.ref === TRUNK);
  if (!pr) {
    fail(`main ${short(sha)} did not arrive through a pull request merged into main, so it is not deployed. ` +
      'Land changes through a reviewed pull request (figma-cli team pr, then team merge).', 'DEPLOY_UNREVIEWED');
  }
  return pr.html_url || null;
}

const tail = (text, lines = 15) => String(text).trim().split('\n').slice(-lines).join('\n');

export function defaultBuild(ctx) {
  const build = projectScripts(ctx.root).find(script => script.name === 'build');
  if (!build) fail('package.json has no build script, so the deploy cannot prove main builds. Add one through a pull request.', 'DEPLOY_BUILD_FAILED');
  const result = ctx.run(build.command, build.args, { cwd: ctx.root });
  if (result.status !== 0) {
    fail(`main does not build (${build.command} ${build.args.join(' ')}), so nothing was deployed. Its last lines:\n${tail(result.stdout + result.stderr)}`, 'DEPLOY_BUILD_FAILED');
  }
  return `${build.command} ${build.args.join(' ')}`;
}

function requireClean(ctx, after) {
  const dirty = ctx.git(['status', '--porcelain=v1', '--untracked-files=all']);
  if (dirty) {
    fail(after ? 'Installing or building main changed files git sees. Ignore build output in .gitignore through a pull request, then deploy again.'
      : 'The clone has uncommitted or untracked files. Deploy runs from a clean main; save or remove them first.', 'DEPLOY_DIRTY');
  }
}

// The local side of the guard list. Returns the clone context and main.
export function localMain(ctx, repo, { fetch = true } = {}) {
  requireNoOperation(ctx);
  const cloneRepo = ctx.repo();
  if (cloneRepo.toLowerCase() !== repo.toLowerCase()) {
    fail(`This clone belongs to ${cloneRepo}, but the Make file deploys from ${repo}. Run the deploy in a clone of ${repo}.`, 'DEPLOY_REPO_MISMATCH');
  }
  const branch = currentBranch(ctx);
  if (branch !== TRUNK) fail(`The clone is on ${branch ?? 'a detached HEAD'}, not ${TRUNK}. Deploy runs from main: switch to it (figma-cli make pull).`, 'DEPLOY_NOT_MAIN');
  requireClean(ctx, false);
  const origin = fetch ? fetchMain(ctx) : revOf(ctx, `refs/remotes/origin/${TRUNK}`);
  const head = revOf(ctx, 'HEAD');
  if (!origin || head !== origin) {
    fail(`Local main ${short(head)} is not GitHub's main ${short(origin)}. Run figma-cli make pull, then deploy again.`, 'DEPLOY_NOT_CURRENT');
  }
  return { commit: head, tree: ctx.git(['rev-parse', `${head}^{tree}`]) };
}

// --- Make state and the plan -------------------------------------------------

// mainFlat: a lockfile Make's own install rewrote to main's content is not an
// edit (the deploy writes it again through the client).
export function requireMakeReady(status, ui, mainFlat = new Map()) {
  if (ui?.busy || ui?.offline || ui?.readOnly === true) fail('Make is busy, offline or read-only. Wait until it is idle, then deploy again.', 'DEPLOY_MAKE_BUSY');
  let state;
  try { state = requireGitMode(status.persistence); }
  catch (error) { fail(`Make is not ready for a deploy: ${error.message}`, 'DEPLOY_MAKE_STATE'); }
  const baseline = savedBaseline(status);
  if (!baseline.ok) fail(`${baseline.reason}. Nothing was deployed.`, baseline.code, baseline.paths ? { paths: baseline.paths } : {});
  if (status.history?.generationInProgress) fail('A Make AI generation is running. Nothing was deployed.', 'DEPLOY_MAKE_BUSY');
  const unsaved = unsavedEdits(status)
    .filter(path => !(isLockfile(path) && status.workingFlat.get(path)?.blob === mainFlat.get(path)?.blob));
  if (unsaved.length) fail(`Make's working copy has unsaved edits in ${JSON.stringify(unsaved)}. Nothing was deployed.`, 'DEPLOY_MAKE_AHEAD', { paths: unsaved });
  return state;
}

// Make rewrites its own package.json (and so its lockfile). A make-ahead
// refusal that names nothing but dependency files gets dependencyAheadNote()
// for the package.json texts read() returns (from, to). Best effort: if either
// cannot be read there is no note. null when another path is named. The
// decision is unchanged.
async function dependencyNote(paths, fileKey, read) {
  if (!paths.every(isDependency)) return null;
  let changes = null;
  if (paths.includes('package.json')) {
    try {
      const [from, to] = await read();
      changes = from == null || to == null ? null : dependencyChanges(from, to);
    } catch { /* the note is optional */ }
  }
  return dependencyAheadNote({ paths, changes, fileKey });
}

// The unsaved refusals: Make lists package.json as pending; its lockfile it
// never lists, so the content diff joins the refused paths. Lines from the
// saved version to the working copy.
async function explainDependencyAhead(error, client, status) {
  if (error.code !== 'DEPLOY_MAKE_AHEAD' || !Array.isArray(error.paths) || !error.paths.length) return error;
  const all = [...new Set([...error.paths, ...unsavedEdits(status)])].sort();
  const note = await dependencyNote(all, client.fileKey, async () => {
    const saved = (await client.readSaved(['package.json'])).get('package.json');
    const working = await client.readDurable('package.json');
    return [saved, working?.exists ? working.content : null];
  });
  if (note) error.message = `${error.message.replace(/ Nothing was deployed\.$/, '')} ${note.text} Nothing was deployed.`;
  return error;
}

// Make must hold exactly what the last deploy put there. The base is the
// newest tag's mainTree; on the first deploy it is Make's saved tree itself.
// ignored: paths main's or the base's DEPLOY_IGNORE kept out of deploys.
// readPackages(): the base's and Make's saved package.json texts, for the
// dependency note when only dependency files differ.
export async function requireBase(status, base, { isLfs = () => false, ignored = () => false, fileKey, readPackages } = {}) {
  const skip = path => alwaysExcluded(path) || ignored(path) || isLfs(path) || (path === PROJECT_MARKER && !base.flat.has(PROJECT_MARKER));
  const ahead = contentDiff(status.makeFlat, base.flat, skip);
  if (!ahead.length) return;
  const note = await dependencyNote(ahead, fileKey, readPackages);
  const rescue = 'Bring them into main first with the coming make rescue step, then deploy.';
  fail(`Make was edited outside deploys since ${base.tag}: ${ahead.length} path(s) differ from what was deployed ${JSON.stringify(ahead.slice(0, 20))}. ` +
    `Deploy refuses to overwrite them (make-ahead). ${note?.own ? note.text : note ? `${rescue} ${note.text}` : rescue}`, 'DEPLOY_MAKE_AHEAD', { paths: ahead });
}

const ignoredReason = (path, m, k) => {
  if (path === DEPLOY_IGNORE) return 'never deployed: the deploy ignore list stays in the repo';
  if (!k) return `listed in ${DEPLOY_IGNORE}: stays in the repo, never created in Make`;
  if (!m) return `listed in ${DEPLOY_IGNORE}: Make keeps its own, never deleted`;
  return `listed in ${DEPLOY_IGNORE}: neither side is changed`;
};

const decode = bytes => {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.includes('\0') ? null : text;
  } catch { return null; }
};

// Compare main with the selected Make tree and decide every path. Pure apart from
// mainBytes(blob), which reads a blob from the clone.
export function buildPlan({ fileKey, repo, n, main, status, base, mainBytes, overrideMake = false, deleteMakeOnly = false, entries = DEFAULT_ENTRIES }) {
  const patterns = ignoreOf(main.flat, mainBytes);
  const ignored = ignoreMatcher(patterns);
  const gitattributes = main.flat.get('.gitattributes');
  const mainLfs = lfsMatcher(gitattributes ? mainBytes(gitattributes.blob).toString('utf8') : null);
  const isLfs = path => mainLfs(path) || (status.isLfs ? status.isLfs(path) : false);
  const makeFolders = new Set([...status.workingFlat.keys()].filter(path => path.includes('/')).map(path => path.split('/')[0]));
  const files = [];
  const texts = new Map();
  const excluded = [];
  const keepMakeOnly = [];
  const modeOnly = [];
  const refused = { binary: [], lfs: [], unsupported: [], marker: [], pendingExcluded: [] };
  const makeFlat = overrideMake ? status.workingFlat : status.makeFlat;
  if (overrideMake) {
    // A protected path is unsaved when the served copy differs from the saved
    // version. The sandbox commit can be older than both (a checkpoint keeps it
    // at its source commit), so it stands in only for a path the inventory
    // never reads (a tracked .npmrc). finish() pins what is admitted here.
    const pending = new Set(status.persistence.pendingPaths || []);
    const isProtected = path => protectedPath(path, ignored, main.flat);
    const unread = notInventoried(status.workingFlat);
    for (const path of new Set([...status.savedBlobs.keys(), ...status.headFlat.keys(), ...status.workingFlat.keys()])) {
      const served = (unread(path) ? status.headFlat : status.workingFlat).get(path)?.blob ?? null;
      if (isProtected(path) && (status.savedBlobs.get(path) ?? null) !== served) pending.add(path);
    }
    refused.pendingExcluded = [...pending].filter(isProtected).sort();
  }
  for (const path of [...new Set([...main.flat.keys(), ...makeFlat.keys()])].sort()) {
    const m = main.flat.get(path);
    const k = makeFlat.get(path);
    if (alwaysExcluded(path)) {
      excluded.push({ path, reason: excludedReason(path) });
      continue;
    }
    if (ignored(path)) { excluded.push({ path, reason: ignoredReason(path, m, k) }); continue; }
    if (path === PROJECT_MARKER && !m) { excluded.push({ path, reason: 'main has no team marker; Make keeps its own' }); continue; }
    if (overrideMake && k && !m && !deleteMakeOnly) { keepMakeOnly.push(path); continue; }
    if (m && (m.type !== 'blob' || !['100644', '100755'].includes(m.mode))) { refused.unsupported.push(`${path} (${m.type === 'commit' ? 'submodule' : 'symbolic link'})`); continue; }
    if (m?.blob === k?.blob) {
      if (m.mode !== k.mode) modeOnly.push(path);
      continue;
    }
    if (isLfs(path)) { refused.lfs.push(path); continue; }
    if (overrideMake && k && status.workingText?.get(path) === false) { refused.binary.push(path); continue; }
    const op = !k ? 'add' : !m ? 'delete' : 'modify';
    const top = path.split('/')[0];
    if ((op !== 'modify' && !path.includes('/')) || (op === 'add' && !top.startsWith('.') && !makeFolders.has(top))) {
      refused.unsupported.push(path);
      continue;
    }
    let afterSha256 = null;
    let bytes = null;
    if (m) {
      const content = mainBytes(m.blob);
      const decoded = content.length > MAX_FILE_BYTES ? null : decode(content);
      if (decoded == null) { refused.binary.push(path); continue; }
      texts.set(path, decoded);
      if (path === PROJECT_MARKER) {
        const marker = parseMarker(content, fileKey);
        if (marker.state !== 'valid' || marker.repo.toLowerCase() !== repo.toLowerCase() || marker.trunk !== TRUNK) {
          refused.marker.push(`${path} (${marker.reason || `names ${marker.repo} (${marker.trunk})`})`);
          continue;
        }
      }
      afterSha256 = sha256(content);
      bytes = content.length;
    }
    const beforeSha256 = k ? status.workingSha256?.get(path) : null;
    if (k && !/^[a-f0-9]{64}$/.test(beforeSha256 || '')) fail(`Make's content hash for ${path} is unavailable.`, 'DEPLOY_MAKE_STATE');
    files.push({ path, op, beforeBlob: k?.blob ?? null, afterBlob: m?.blob ?? null, beforeSha256, afterSha256, bytes });
  }
  files.splice(0, files.length, ...orderPlan(files, entries, texts));
  if (!overrideMake && refused.marker.length) fail(`main's ${PROJECT_MARKER} would change this file's team mode (${refused.marker[0]}). Fix it in main through a pull request.`, 'DEPLOY_MARKER');
  if (!overrideMake && refused.binary.length) {
    fail(`Deploy writes UTF-8 text only (at most 2 MiB a file); main has binary or large files that differ from Make: ${JSON.stringify(refused.binary)}. ` +
      'Add those in Make by hand, or keep them out of main. Nothing was deployed.', 'DEPLOY_BINARY', { paths: refused.binary });
  }
  if (!overrideMake && refused.lfs.length) {
    fail(`Git LFS files differ between main and Make: ${JSON.stringify(refused.lfs)}. Make stores LFS pointers, so deploy refuses them. Nothing was deployed.`, 'DEPLOY_LFS', { paths: refused.lfs });
  }
  if (!overrideMake && refused.unsupported.length) {
    fail(`Make cannot take these changes through figma-cli: ${JSON.stringify(refused.unsupported)}. Files directly in the project root or in a new ` +
      'top-level folder cannot be created or deleted, and submodules and symbolic links are unsupported. Nothing was deployed.', 'DEPLOY_UNSUPPORTED_PATH', { paths: refused.unsupported });
  }
  const target = new Map(status.workingFlat);
  if (overrideMake) for (const file of files) {
    if (file.op === 'delete') target.delete(file.path);
    else target.set(file.path, { mode: '100644', type: 'blob', blob: file.afterBlob });
  }
  const expectedDiff = overrideMake ? contentDiff(status.headFlat || status.makeFlat, target, notInventoried(status.workingFlat)) : null;
  const plan = { schema: PLAN_SCHEMA, fileKey, repo, trunk: TRUNK, n, tag: `${TAG_PREFIX}${n}`,
    mainCommit: main.commit, mainTree: main.tree,
    makeBefore: { versionGitSha: status.persistence.savedVersion, tree: status.makeTree,
      ...(overrideMake ? { head: status.head, workingTree: status.workingTree, treeSource: status.treeSource,
        tracker: { hasBaseline: status.persistence.hasBaseline, error: status.persistence.error,
          isLoading: status.persistence.isLoading, pendingPaths: status.persistence.pendingPaths },
        inventory: [...status.workingFlat.keys()].sort().map(path => {
          const sha = status.workingSha256.get(path);
          if (!/^[a-f0-9]{64}$/.test(sha || '')) fail(`Make's content hash for ${path} is unavailable.`, 'DEPLOY_MAKE_STATE');
          return { path, sha256: sha };
        }), savedInventory: [...status.savedSha256].map(([path, sha256]) => ({ path, sha256 }))
          .concat([...status.savedBlobs].map(([path, blob]) => ({ path, blob }))).sort((a, b) => a.path.localeCompare(b.path)),
        ...(status.savedInventorySource ? { savedInventorySource: status.savedInventorySource } : {}) } : {}) },
    base: { source: base.source, ...(base.tag ? { tag: base.tag } : {}), ...(base.mainTree ? { mainTree: base.mainTree } : {}),
      ...(base.receipt ? { receipt: base.receipt } : {}) },
    ...(main.flat.has(DEPLOY_IGNORE) ? { ignore: { path: DEPLOY_IGNORE, blob: main.flat.get(DEPLOY_IGNORE).blob, patterns } } : {}),
    files, entry: entryPlan(files, entries, overrideMake), excluded, modeOnly,
    ...(overrideMake ? { mode: 'override-make', deleteMakeOnly, keepMakeOnly, expectedDiff, refused,
      makeAhead: files.filter(file => file.op === 'modify' && base.flat.get(file.path)?.blob !== status.workingFlat.get(file.path)?.blob)
        .map(file => ({ path: file.path, makeSha256: file.beforeSha256, mainSha256: file.afterSha256 })) } : {}) };
  return { ...plan, digest: planDigest(plan) };
}

// Paths outside the deploy comparison, as the plan recorded them, and any
// path main's DEPLOY_IGNORE patterns name (a Make-only file added later too).
const skipOf = plan => {
  const excluded = new Set(plan.excluded.map(entry => entry.path));
  for (const path of plan.keepMakeOnly || []) excluded.add(path);
  const ignored = ignoreMatcher(plan.ignore?.patterns);
  return path => alwaysExcluded(path) || excluded.has(path) || ignored(path);
};

// --- the shared guard run ----------------------------------------------------

function defaults(deps = {}) {
  const run = deps.run || defaultRun;
  return { run, gh: deps.gh || ghRunner(), home: deps.home, now: deps.now || (() => new Date()), warn: deps.warn || (() => {}),
    progress: deps.progress || (message => console.error(`deploy: ${message}`)),
    readBlob: deps.readBlob || defaultReadBlob,
    install: deps.install || (ctx => installProject(ctx.root, { run, warn: deps.warn || (() => {}) })),
    build: deps.build || defaultBuild, settle: { ...SETTLE, ...deps.settle },
    reloadReady: { timeoutMs: 120000, initialMs: 500, maxMs: 5000, ...deps.reloadReady },
    sleep: deps.sleep || (ms => new Promise(done => setTimeout(done, ms))) };
}

async function waitForReloadFilesystem(client, receipt, deps) {
  const { timeoutMs, initialMs, maxMs } = deps.reloadReady;
  const started = Date.now();
  let waited = 0;
  let delay = initialMs;
  let last;
  for (;;) {
    try { await client.probeFilesystemReady(); return; }
    catch (error) { last = error; }
    const remaining = timeoutMs - Math.max(Date.now() - started, waited);
    if (remaining <= 0) {
      fail(`Make filesystem and code panel were not ready after reload within ${Math.ceil(timeoutMs / 1000)} second(s): ${last.message}. ` +
        `Verification did not run; retry --verify ${receipt.receiptPath}.`, 'DEPLOY_VERIFY_FAILED', { receiptPath: receipt.receiptPath });
    }
    const pause = Math.min(delay, remaining);
    await deps.sleep(pause);
    waited += pause;
    delay = Math.min(maxMs, delay * 2);
  }
}

// The team mode the Make file is in. Solo has nothing to deploy from.
export async function requireTeamMode(client, status) {
  const vfs = await client.projectMarker();
  const sandbox = status ? status.markerBytes ?? null : vfs;
  if ((vfs == null) !== (sandbox == null) || (vfs && !Buffer.from(vfs).equals(Buffer.from(sandbox)))) {
    const marker = markerViews(vfs, sandbox, status);
    const text = markerDisagreement(marker, { unsaved: status ? unsavedPaths(status) : null, rerun: `figma-cli make deploy --file ${client.fileKey}` });
    fail(`${text} Nothing was deployed.`, 'DEPLOY_MAKE_STATE', { marker });
  }
  const mode = detectMode(parseMarker(vfs, client.fileKey));
  if (mode.mode === 'solo') {
    fail('This Make file is in solo mode: no GitHub repo is linked, so there is nothing to deploy from. Edit it in Make directly, ' +
      'or link a repo with figma-cli make mode team --repo owner/repo.', 'DEPLOY_SOLO');
  }
  if (mode.mode !== 'team') fail(`Deploy needs a team-mode Make file: ${mode.reason}.`, 'DEPLOY_NOT_TEAM');
  if (mode.trunk !== TRUNK) fail(`${PROJECT_MARKER} names trunk ${mode.trunk}; deploy takes ${TRUNK} only.`, 'DEPLOY_NOT_TEAM');
  return mode;
}

async function prepare(client, { dir, reviewed, overrideMake = false, deleteMakeOnly = false, entries }, deps) {
  const { run, gh, home, readBlob, install, build } = deps;
  // Compare with the sandbox from the start: a stale client VFS must not read as solo.
  const firstStatus = await client.projectStatus();
  const mode = await requireTeamMode(client, firstStatus);
  const repo = repoName(mode.repo);
  const ctx = teamContext({ dir: resolve(dir || '.'), run, warn: deps.warn });
  const main = localMain(ctx, repo);
  const access = await requireAdmin(repo, gh);
  const pr = await requireMergedPr(repo, main.commit, gh);
  try { install(ctx); }
  catch (error) { fail(`Installing main's dependencies failed, so nothing was deployed: ${error.message}`, 'DEPLOY_INSTALL_FAILED'); }
  const built = build(ctx);
  requireClean(ctx, true);
  const tags = remoteTags(ctx);
  const n = tags.length ? tags[0].n + 1 : 0;
  const mainFlat = lsTree(ctx, main.commit);
  const mainBytes = blob => readBlob(ctx.root, blob);
  const ignored = ignoreMatcher(ignoreOf(mainFlat, mainBytes));
  const savedProtected = path => protectedPath(path, ignored, mainFlat);
  // Warn only: oversized authored source never stops a deploy.
  const sizeWarned = sizeWarnings([...mainFlat].filter(([path, entry]) => entry.type === 'blob' && entry.mode !== '120000' &&
    !ignored(path) && isSizeChecked(path)).map(([path, entry]) => ({ path, content: mainBytes(entry.blob) })));
  for (const warning of sizeWarned) deps.warn(warning);
  if (reviewed && tags.some(tag => tag.name === reviewed.tag)) {
    fail(`${reviewed.tag} was taken by another deploy since the dry run. Run a new dry run. Nothing was deployed.`, 'DEPLOY_TAG_CLASH');
  }

  const unfinished = openReceipts(client.fileKey, { home });
  const blocking = unfinished.find(receipt => BLOCKING.includes(receipt.stage));
  if (blocking) {
    fail(`An earlier deploy of this file (${blocking.deployId}) is unfinished at stage ${blocking.stage}. Finish it first: ${recovery(blocking)}.`, 'DEPLOY_UNFINISHED',
      { receiptPath: blocking.receiptPath });
  }
  const ui = await client.inspect();
  let status;
  try { status = await client.projectStatus({ classifyText: overrideMake, savedInventory: overrideMake, savedProtected }); }
  catch (error) {
    const savedVersion = firstStatus.persistence?.savedVersion;
    if (!overrideMake || !SHA.test(savedVersion || '') || error.message !== `Make sandbox git object ${savedVersion} is missing.`) throw error;
    status = await client.projectStatus({ classifyText: true });
    if (status.persistence?.savedVersion !== savedVersion) fail('Make saved pointer changed while reading its served copy. Nothing was deployed.', 'DEPLOY_MAKE_STATE');
    status.savedMissing = true;
  }
  if (overrideMake) recoverMissingSaved(status, { fileKey: client.fileKey, repo, home, tags, ctx, readBlob, savedProtected });
  await requireTeamMode(client, status);
  staleTabNotice(deps.warn, status);
  untaggedDeployNotice(deps.warn, { dir: deployDir(home), fileKey: client.fileKey, status, ctx });
  let state;
  if (overrideMake) {
    if (ui?.busy || ui?.offline || ui?.readOnly === true || status.history?.generationInProgress) {
      fail('Make is busy, offline, read-only or generating. Nothing was deployed.', 'DEPLOY_MAKE_BUSY');
    }
    try { state = requireGitMode(status.persistence, { overrideMake: { savedVersion: status.persistence?.savedVersion } }); }
    catch (error) { fail(`Make is not ready for override: ${error.message}`, 'DEPLOY_MAKE_STATE'); }
    if (!SHA.test(status.head || '') || !Array.isArray(state.pendingPaths) || state.pendingCount !== state.pendingPaths.length) {
      fail('Make sandbox head or pending paths are unavailable.', 'DEPLOY_MAKE_STATE');
    }
  } else {
    try { state = requireMakeReady(status, ui, mainFlat); }
    catch (error) { throw await explainDependencyAhead(error, client, status); }
  }
  const gitattributes = mainFlat.get('.gitattributes');
  const mainLfs = lfsMatcher(gitattributes ? readBlob(ctx.root, gitattributes.blob).toString('utf8') : null);
  const isLfs = path => mainLfs(path) || (status.isLfs ? status.isLfs(path) : false);
  // A version an earlier deploy saved but did not finish is a known base.
  const own = unfinished.find(receipt => KNOWN_BASE.includes(receipt.stage) && receipt.makeAfter?.versionGitSha === state.savedVersion);
  let base;
  if (own && !overrideMake) base = { source: 'receipt', receipt: own.deployId, flat: status.makeFlat };
  else if (tags.length) {
    base = tagBase(ctx, tags[0]);
    const blob = hash => readBlob(ctx.root, hash);
    const now = ignoreMatcher(ignoreOf(mainFlat, blob));
    const then = ignoreMatcher(ignoreOf(base.flat, blob));
    if (!overrideMake) {
      await requireBase(status, base, { isLfs, ignored: path => now(path) || then(path), fileKey: client.fileKey,
        readPackages: async () => [base.flat.has('package.json') ? blob(base.flat.get('package.json').blob).toString('utf8') : null,
          (await client.readSaved(['package.json'])).get('package.json')] });
    }
  } else base = { source: 'first-deploy', flat: status.makeFlat };
  const plan = buildPlan({ fileKey: client.fileKey, repo, n, main: { ...main, flat: mainFlat }, status, base,
    mainBytes, overrideMake, deleteMakeOnly, entries: normalizeEntries(entries) });
  return { ctx, repo, access, pr, built, main: { ...main, flat: mainFlat }, status, plan, sizeWarnings: sizeWarned };
}

const counts = files => ({ add: files.filter(f => f.op === 'add').length, modify: files.filter(f => f.op === 'modify').length,
  delete: files.filter(f => f.op === 'delete').length });
const hasRefusals = plan => Object.values(plan.refused || {}).some(paths => paths.length);
const countText = c => `${c.add} new, ${c.modify} changed and ${c.delete} deleted file(s)`;
const entryText = plan => {
  const { mode, files } = plan.entry || {};
  const names = (files || []).join(', ');
  return mode === 'two-batch' ? ` Every other file is written first and saved as batch 1; then the entry file(s) ${names} are written and saved.`
    : mode === 'unwire' ? ` Entry file(s) ${names} are replaced by unwired placeholders first and wired back last.`
      : files?.length ? ` Entry file(s) ${names} are written last.` : '';
};
const excludedText = plan => (plan.excluded.length ? ` ${plan.excluded.length} excluded path(s) stay as they are on each side.` : '');

// --- dry run -----------------------------------------------------------------

export async function deployPlan(client, { dir, overrideMake = false, deleteMakeOnly = false, entries } = {}, deps = {}) {
  deps = defaults(deps);
  requireLocalVendorUnedited(teamContext({ dir: resolve(dir || '.'), run: deps.run, warn: deps.warn }), 'DEPLOY_VENDOR_EDITED', 'the deploy');
  if (deleteMakeOnly && !overrideMake) fail('--delete-make-only requires --override-make.', 'DEPLOY_STALE_PLAN');
  const { plan, access, pr, built, sizeWarnings: sizeWarned } = await prepare(client, { dir, overrideMake, deleteMakeOnly, entries }, deps);
  const c = counts(plan.files);
  const planPath = join(deployDir(deps.home), 'plans', `${plan.fileKey}-${short(plan.mainCommit)}-${plan.digest.slice(0, 12)}.json`);
  if (plan.files.length && !hasRefusals(plan)) writeJson(planPath, plan);
  return { dryRun: true, fileKey: plan.fileKey, repo: plan.repo, who: access.login, mainCommit: plan.mainCommit, pr, build: built,
    base: plan.base, tag: plan.tag, counts: c, files: plan.files.map(({ path, op }) => ({ path, op })), entry: plan.entry,
    excluded: plan.excluded, excludedCount: plan.excluded.length, ...(plan.ignore ? { ignore: plan.ignore } : {}),
    modeOnly: plan.modeOnly, digest: plan.digest, ...(sizeWarned.length ? { sizeWarnings: sizeWarned } : {}),
    ...(overrideMake ? { mode: plan.mode, tracker: plan.makeBefore.tracker, keepMakeOnly: plan.keepMakeOnly,
      makeAhead: plan.makeAhead, deleteMakeOnly, refused: plan.refused,
      counts: { ...c, keepMakeOnly: plan.keepMakeOnly.length,
        unsupported: Object.values(plan.refused).reduce((total, paths) => total + paths.length, 0), ignored: plan.excluded.length } } : {}),
    ...(plan.files.length && !hasRefusals(plan) ? { planPath, next: `figma-cli make deploy --file ${plan.fileKey} --dir ${dir || '.'} --apply ${planPath}` +
      (overrideMake ? ` --confirm-override ${plan.digest.slice(0, 12)}` : '') } : {}),
    summary: overrideMake ? `${plan.makeBefore.savedInventorySource === 'deploy-record' ? 'saved copy unreadable, using deploy record. ' : plan.makeBefore.savedInventorySource === 'deploy-tag-record' ? 'saved copy unreadable, using deploy tag record. ' : ''}Override would write ${countText(c)}, keep ${plan.keepMakeOnly.length} Make-only path(s) and ignore ${plan.excluded.length} path(s). ${hasRefusals(plan) ? 'Refused paths must be resolved before applying.' : `Confirm with digest ${plan.digest.slice(0, 12)}.`}${entryText(plan)} Nothing was changed yet.` : plan.files.length
      ? `Deploying main ${short(plan.mainCommit)} would write ${countText(c)} to Make and save it as one version "deploy ${short(plan.mainCommit)}", tagged ${plan.tag}.${entryText(plan)}${excludedText(plan)} Nothing was changed yet.`
      : `Make already matches main ${short(plan.mainCommit)}; there is nothing to deploy.${excludedText(plan)}` };
}

// --- apply, resume and the shared finish ------------------------------------

function newReceipt(plan, who, at, home) {
  const runId = process.env.FIGMA_CLI_DEPLOY_RUNNER_ID;
  const sequence = runId ? Number(process.env.FIGMA_CLI_DEPLOY_SEQUENCE) : nextDeploySequence(plan.fileKey, { home });
  const deployId = `${at.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${plan.fileKey}-${short(plan.mainCommit)}-${sequence}`;
  return { schema: RECEIPT_SCHEMA, deployId, sequence, ...(runId ? { runnerId: runId } : {}), who, at, repo: plan.repo, mainCommit: plan.mainCommit, mainTree: plan.mainTree,
    fileKey: plan.fileKey, tag: { name: plan.tag, n: plan.n, pushed: false }, ...(plan.mode ? { mode: plan.mode } : {}),
    makeBefore: plan.makeBefore, makeAfter: null,
    planDigest: plan.digest, files: plan.files.map(({ path, op, beforeSha256, afterSha256 }) => ({ path, op, beforeSha256, afterSha256, backupPath: null })),
    excluded: plan.excluded, excludedCount: plan.excluded.length, base: plan.base, completedWrites: [], stage: 'writing', outcome: 'uncertain', verification: null, error: null,
    plan, receiptPath: join(deployDir(home), `${deployId}.json`) };
}

// The saved version this deploy's remaining writes start from: where it began,
// or the version that saved its first batch.
const startVersion = receipt => receipt.batchSaved?.versionGitSha ?? receipt.makeBefore.versionGitSha;
const backupDir = (receipt, home) => join(deployDir(home), 'backups', receipt.deployId);
const overridePin = receipt => receipt.mode === 'override-make'
  ? { savedVersion: receipt.makeBefore.versionGitSha, head: receipt.makeBefore.head,
    ...(receipt.makeBefore.savedInventorySource ? { savedFiles: receipt.makeBefore.savedInventory } : {}) } : undefined;

function stop(receipt, error, stage, message, code) {
  receipt.stage = stage;
  receipt.error = error?.message ?? message;
  saveReceipt(receipt);
  fail(`${message} Receipt: ${receipt.receiptPath}.`, code, { receiptPath: receipt.receiptPath, ...(receipt.makeAfter ? { version: receipt.makeAfter } : {}) });
}

// Wait until Make is idle: its own install after a dependency write rewrites
// files and the pending list for a while. Returns the probe it settled on:
// Make's client-VFS hash of every dependency file in the plan.
async function waitIdle(client, receipt, deps) {
  const { quietMs, pollMs, timeoutMs } = deps.settle;
  const paths = receipt.plan.files.map(file => file.path).filter(isDependency);
  const start = Date.now();
  let last = null;
  let since = 0;
  for (;;) {
    const probe = await client.idleState(paths);
    const idle = !probe.busy && !probe.offline && probe.state && !probe.state.isLoading &&
      (receipt.mode === 'override-make' || !probe.state.error);
    const key = idle ? JSON.stringify(probe) : null;
    if (key && key === last && Date.now() - since >= quietMs) return probe;
    if (key !== last) { last = key; since = Date.now(); }
    if (Date.now() - start > timeoutMs) {
      stop(receipt, null, receipt.stage, `Make did not become idle within ${Math.round(timeoutMs / 1000)}s. No version was saved. ` +
        `Run ${recovery(receipt)} once it is idle.`, 'DEPLOY_MAKE_BUSY');
    }
    await deps.sleep(pollMs);
  }
}

async function settledStatus(client, receipt, deps) {
  for (let attempt = 1; ; attempt++) {
    await waitIdle(client, receipt, deps);
    try { return await client.projectStatus(); }
    catch (error) {
      if (attempt >= ROUNDS) stop(receipt, error, receipt.stage, `Make could not be read once idle: ${error.message} Run ${recovery(receipt)}.`, 'DEPLOY_MAKE_STATE');
    }
  }
}

// Every path Make holds unsaved must be planned and hold its before or
// planned content; only a planned dependency file may hold what Make's own
// install regenerated, or planned content Make's editor turned into LF line
// endings (see lineEndingsOnly). Returns { problem, code } or { files }.
function plannedState(receipt, status, plannedBytes) {
  const state = status.persistence;
  if (state?.savedVersion !== startVersion(receipt)) {
    return { problem: `Make's saved version is ${state?.savedVersion ?? 'unknown'}, not ${startVersion(receipt)} where the deploy started`, code: 'DEPLOY_RECEIPT' };
  }
  if (receipt.mode === 'override-make') {
    const allowed = new Set([...receipt.makeBefore.tracker.pendingPaths, ...receipt.plan.files.map(file => file.path)]);
    if (state.isLoading || !Array.isArray(state.pendingPaths) ||
        state.pendingPaths.some(path => !allowed.has(path))) {
      return { problem: 'Make sandbox head or pending paths changed outside the reviewed plan', code: 'DEPLOY_RECEIPT' };
    }
  }
  const planned = new Set(receipt.plan.files.map(file => file.path));
  const savedAdds = receipt.mode === 'override-make' ? new Set() : savedCheckpointAdds(status);
  const original = new Map(receipt.makeBefore.inventory?.map(item => [item.path, item.sha256]));
  const saved = new Map(receipt.makeBefore.savedInventory?.map(item => [item.path, item.sha256]));
  const others = receipt.mode === 'override-make'
    ? [...new Set([...original.keys(), ...status.workingFlat.keys()])]
      .filter(path => !planned.has(path) && (status.workingSha256.get(path) ?? null) !== (original.get(path) ?? null) &&
        !(receipt.saveRefusals && (status.workingSha256.get(path) ?? null) === (saved.get(path) ?? null)))
    : [...new Set([...unsavedEdits(status), ...(state.pendingPaths || [])])]
      .filter(path => !planned.has(path) && !savedAdds.has(path));
  if (others.length) return { problem: `Make has unsaved changes outside the deploy ${JSON.stringify(others)}`, code: 'DEPLOY_MAKE_AHEAD' };
  const files = classify(receipt, status, plannedBytes);
  const odd = files.filter(file => file.state === 'other').map(file => file.path);
  if (odd.length) return { problem: `Make holds content the deploy neither started from nor planned in ${JSON.stringify(odd)}`, code: 'DEPLOY_RECEIPT' };
  return { files };
}

const recordWrite = (receipt, file, backupPath, extra = {}) => {
  receipt.completedWrites.push({ path: file.path, op: file.op, backupPath: backupPath ?? null, ...extra });
  if (!extra.uncertain && !extra.backupOnly && !extra.confirmedOnResume) {
    receipt.lastWriteAt = new Date().toISOString();
    receipt.writeRun.completedWrites++;
  }
  const entry = receipt.files.find(item => item.path === file.path);
  // An unwired entry's real write replaces its placeholder, so that backup is not the original.
  if (entry && backupPath && !extra.uncertain && !receipt.unwired?.includes(file.path)) entry.backupPath = backupPath;
  saveReceipt(receipt);
};

// A run of consecutive batchable files (see batchBarred), written as one batched durable
// operation (client.writeDurableBatch) instead of one operation per file. The
// receipt marks every file of the batch uncertain before it starts, so an
// interruption anywhere inside leaves each of them uncertain for resume and
// abort, and replaces the marks with what the batch confirmed after it. Nothing
// is written again inside a batch. A failure of its write loop or of the
// read-back after it (the error carries batchTracker) is settled as a single
// uncertain write is (writeDurableConfirmed): one fresh read-only operation
// reads every file the batch wrote, confirmed inside the failed operation or
// not, from the client VFS and the sandbox and settles Make's tracker, and when
// every one holds main's content the deploy goes on (a file the batch never
// reached is written by a new batch of its own, which refuses first if Make
// changed). It is not confirmed, as a single write is not, when the read-back
// that timed out last saw Make's editor differ or the file tree not show the
// change. That, a page refusal, a tracker or cleanup failure after the writes,
// and a file not at main's content stop the deploy, and --resume continues from
// what Make holds.
async function writeBatch(client, receipt, files, { mainBytes, home, deps }) {
  const writeStarted = Date.now();
  const byPath = new Map(files.map(file => [file.path, file]));
  const expectedOf = (file, status) => (status ? status.workingSha256.get(file.path) ?? null
    : file.expectedSha256 !== undefined ? file.expectedSha256 : file.beforeSha256);
  const itemsFor = status => files.map(file => {
    let content = null;
    if (file.op !== 'delete') {
      const bytes = mainBytes(file.afterBlob);
      if (sha256(bytes) !== file.afterSha256) {
        stop(receipt, null, 'writing', `main's ${file.path} no longer has its planned content. No version was saved. Run ${recovery(receipt)}.`, 'DEPLOY_WRITE_FAILED');
      }
      content = decode(bytes);
    }
    const expected = expectedOf(file, status);
    return file.op === 'delete' ? { path: file.path, delete: true, expectedSha256: expected }
      : { path: file.path, content, expectedSha256: expected ?? undefined };
  });
  const names = `${files[0].path}${files.length > 1 ? ` and ${files.length - 1} more of its batch` : ''}`;
  let status;
  let rest = [];
  for (let attempt = 1; ; attempt++) {
    const items = itemsFor(status);
    const batch = new Date().toISOString();
    const marks = files.map(file => ({ path: file.path, op: file.op, backupPath: null, uncertain: true, batch }));
    receipt.completedWrites.push(...marks);
    saveReceipt(receipt);
    const unmark = () => { receipt.completedWrites = receipt.completedWrites.filter(write => !marks.includes(write)); };
    let results;
    try {
      results = await client.writeDurableBatch(items, { backupDir: backupDir(receipt, home), baseFolders: baseFolders(receipt.plan) });
    } catch (error) {
      if (error.batchWritesStarted) {
        const done = error.completedWrites ?? [];
        const unsure = error.uncertainWrites ?? [];
        const written = [...done, ...unsure];
        const disagreed = (error.observed ?? []).some(view => view.editor === 'different' ||
          view.tree === (byPath.get(view.path)?.op === 'delete' ? 'present' : 'absent'));
        let landed = new Set();
        let settled = false;
        let note = '';
        if (error.batchTracker && !disagreed) {
          try {
            const targets = written.map(write => items.find(item => item.path === write.path));
            const readBack = await client.confirmDurableBatch(targets, { tracker: error.batchTracker });
            landed = new Set(readBack.filter(view => view.confirmed).map(view => view.path));
            settled = landed.size === written.length;
            const odd = readBack.find(view => !view.confirmed);
            if (odd) note = ` Read-back after it: ${odd.path} client VFS ${odd.vfs}, sandbox ${odd.sandbox}.`;
          } catch (readError) { note = ` The read-back after it also failed: ${readError.message}`; }
        }
        unmark();
        for (const write of done) recordWrite(receipt, byPath.get(write.path), write.backupPath ?? null);
        for (const write of unsure) {
          recordWrite(receipt, byPath.get(write.path), write.backupPath ?? null,
            landed.has(write.path) ? { afterUncertain: true } : { uncertain: true, batch });
        }
        if (!settled) {
          stop(receipt, error, 'writing', `Deploy stopped while writing ${names}: ${error.message}${note} No version was saved. Run ${recovery(receipt)}.`, 'DEPLOY_WRITE_FAILED');
        }
        // Every file the batch wrote holds main's content: go on with what it never reached.
        const reached = new Set(written.map(write => write.path));
        rest = files.filter(file => !reached.has(file.path));
        break;
      }
      unmark();
      saveReceipt(receipt);
      if (attempt >= ROUNDS || error.code !== 'MAKE_PENDING_CHANGED') {
        stop(receipt, error, 'writing', `Deploy stopped while writing ${names}: ${error.message} No version was saved. Run ${recovery(receipt)}.`, 'DEPLOY_WRITE_FAILED');
      }
      // Nothing of the batch was written: once Make is idle and every unsaved path still matches the plan, it starts again.
      status = await settledStatus(client, receipt, deps);
      const checked = plannedState(receipt, status, mainBytes);
      if (checked.problem) {
        stop(receipt, error, 'writing', `Deploy stopped while writing ${names}: ${error.message} Once Make was idle: ${checked.problem}. ` +
          `No version was saved. Run ${recovery(receipt)}.`, checked.code === 'DEPLOY_MAKE_AHEAD' ? 'DEPLOY_MAKE_AHEAD' : 'DEPLOY_WRITE_FAILED');
      }
      continue;
    }
    unmark();
    for (const result of results) recordWrite(receipt, byPath.get(result.path), result?.backupPath);
    break;
  }
  const completed = new Set(receipt.completedWrites.filter(write => !write.uncertain && !write.backupOnly).map(write => write.path)).size;
  const seconds = Math.round((Date.now() - writeStarted) / 1000);
  const recorded = files.filter(file => !rest.includes(file));
  recorded.forEach((file, index) => deps.progress(`${completed - recorded.length + index + 1}/${receipt.plan.files.length} ${file.path} (${seconds}s)`));
  if (rest.length) await writeBatch(client, receipt, rest, { mainBytes, home, deps });
}

// Write each file to main's content. A file starts from its planned before
// content, or from file.expectedSha256 (Make's regenerated dependency file).
// When Make's state moves under a write, wait until it is idle, re-check
// every unsaved path against the plan, then try that path again.
// Files go in the order the plan recorded, so a receipt from an older plan
// resumes in the order it was written with. A todo item with `placeholder` set
// writes the entry file's unwired placeholder instead of main's content: it is
// not a planned write, so it is never recorded as one.
// A lockfile that follows a dependency write starts from the hash Make holds in
// the idle probe taken right after it, not from the plan's before hash, which
// Make's own install has already replaced; its write keeps a hash precondition
// (the current one), and a refusal still re-reads and retries below.
// settles: the caller's next step waits for Make to be idle by itself
// (reconcile, or another write round that does), so the last file's own wait is skipped.
async function writeFiles(client, receipt, todo, { mainBytes, home, deps, final = true, settles = false }) {
  if (!receipt.writeRun) {
    receipt.writeRun = { startedAt: new Date().toISOString(), completedWrites: 0 };
    saveReceipt(receipt);
  }
  const position = new Map(receipt.plan.files.map((file, index) => [file.path, index]));
  // Consecutive batchable files go through one batched operation each (at
  // most MAX_BATCH_FILES); a dependency file, a VENDOR.json, an unwired
  // placeholder or an override-make write keeps its own single operation at
  // its own position.
  let run = [];
  let idle = null;
  const flush = async () => {
    const chunks = chunkBatch(run, file => file.bytes ?? 0);
    run = [];
    for (const chunk of chunks) await writeBatch(client, receipt, chunk, { mainBytes, home, deps });
  };
  const ordered = [...todo].sort((a, b) => position.get(a.path) - position.get(b.path));
  for (const file of ordered) {
    if (receipt.mode !== 'override-make' && !file.placeholder && !batchBarred(file.path)) { run.push(file); idle = null; continue; }
    await flush();
    const probe = idle;
    idle = null;
    const writeStarted = Date.now();
    if (receipt.mode === 'override-make') {
      const checked = plannedState(receipt, await client.projectStatus(), mainBytes);
      if (checked.problem) stop(receipt, null, 'writing', `Override stopped before writing ${file.path}: ${checked.problem}.`, checked.code);
    }
    let content = null;
    if (file.placeholder) content = entryPlaceholder(file.path);
    else if (file.op !== 'delete') {
      const bytes = mainBytes(file.afterBlob);
      if (sha256(bytes) !== file.afterSha256) {
        stop(receipt, null, 'writing', `main's ${file.path} no longer has its planned content. No version was saved. Run ${recovery(receipt)}.`, 'DEPLOY_WRITE_FAILED');
      }
      content = decode(bytes);
    }
    let expected = file.expectedSha256 !== undefined ? file.expectedSha256 : file.beforeSha256;
    const held = probe?.sha?.[file.path];
    if (isLockfile(file.path) && file.op !== 'delete' && !file.placeholder && file.expectedSha256 === undefined && /^[a-f0-9]{64}$/.test(held || '')) expected = held;
    let lastBackup = null;
    for (let attempt = 1; ; attempt++) {
      let result;
      try {
        if (file.op === 'delete') result = await client.deleteDurable(file.path, { expectedSha256: expected, backupDir: backupDir(receipt, home),
          overrideMake: overridePin(receipt) });
        else {
          // A write whose outcome is uncertain is confirmed by one fresh read of Make's client VFS and
          // sandbox, both byte-equal to main's content (writeDurableConfirmed); anything else stops below.
          result = await client.writeDurableConfirmed(file.path, content, { expectedSha256: expected ?? undefined, backupDir: backupDir(receipt, home),
            rewrite: isLockfile(file.path), baseFolders: baseFolders(receipt.plan),
            overrideMake: overridePin(receipt) });
        }
      } catch (error) {
        if (error.backupPath && !file.placeholder) recordWrite(receipt, file, error.backupPath, { uncertain: true });
        if (attempt >= ROUNDS || (error.code !== 'MAKE_PENDING_CHANGED' && !isDependency(file.path))) {
          stop(receipt, error, 'writing', `Deploy stopped while writing ${file.path}: ${error.message} No version was saved. Run ${recovery(receipt)}.`, 'DEPLOY_WRITE_FAILED');
        }
        const status = await settledStatus(client, receipt, deps);
        const checked = plannedState(receipt, status, mainBytes);
        if (checked.problem) {
          stop(receipt, error, 'writing', `Deploy stopped while writing ${file.path}: ${error.message} Once Make was idle: ${checked.problem}. ` +
            `No version was saved. Run ${recovery(receipt)}.`, checked.code === 'DEPLOY_MAKE_AHEAD' ? 'DEPLOY_MAKE_AHEAD' : 'DEPLOY_WRITE_FAILED');
        }
        // Make's install may already hold main's lockfile; the client must
        // still write it, or the version keeps the old one.
        const confirmed = !!(error.confirmedWrite || error.confirmedDelete);
        if (checked.files.find(item => item.path === file.path).state === (file.placeholder ? 'unwired' : 'after') && (!isLockfile(file.path) || confirmed)) {
          if (!file.placeholder) recordWrite(receipt, file, confirmed ? error.backupPath ?? null : null);
          break;
        }
        expected = status.workingSha256.get(file.path) ?? null;
        continue;
      }
      if (!file.placeholder) recordWrite(receipt, file, result?.backupPath, result?.uncertainCause ? { afterUncertain: true } : {});
      else lastBackup = result?.backupPath ?? null;
      break;
    }
    if (file.placeholder) {
      // Not a planned write, but abort must know this path was changed, and keep the original's backup.
      receipt.unwired = [...new Set([...(receipt.unwired || []), file.path])];
      const entry = receipt.files.find(item => item.path === file.path);
      if (entry && !entry.backupPath && lastBackup) entry.backupPath = lastBackup;
      saveReceipt(receipt);
      deps.progress(`${file.path} unwired`);
      continue;
    }
    const completed = new Set(receipt.completedWrites.filter(write => !write.uncertain && !write.backupOnly).map(write => write.path)).size;
    deps.progress(`${completed}/${receipt.plan.files.length} ${file.path} (${Math.round((Date.now() - writeStarted) / 1000)}s)`);
    if (isDependency(file.path) && !(settles && file === ordered[ordered.length - 1])) idle = await waitIdle(client, receipt, deps);
  }
  await flush();
  if (!final) return;
  receipt.stage = 'written';
  saveReceipt(receipt);
  deps.progress('written; reconciling');
}

// An override may discard Make edits. Save and read back every original before
// the first VFS mutation, including deletes and dependency files.
async function backupOverride(client, receipt, home) {
  if (receipt.mode !== 'override-make') return;
  for (const file of receipt.plan.files.filter(item => item.beforeSha256)) {
    const original = await client.readDurable(file.path);
    if (!original.exists || sha256(original.content) !== file.beforeSha256 || decode(Buffer.from(original.content)) == null) {
      stop(receipt, null, 'writing', `Make changed or has non-text content at ${file.path} before backup. Nothing was written.`, 'DEPLOY_MAKE_STATE');
    }
    const dir = join(backupDir(receipt, home), sha256(file.path));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const backup = join(dir, 'original.txt');
    writeFileSync(backup, original.content, { mode: 0o600 });
    writeFileSync(join(dir, 'metadata.json'), `${JSON.stringify({ fileKey: receipt.fileKey, path: file.path, sha256: file.beforeSha256 })}\n`, { mode: 0o600 });
    if (sha256(readFileSync(backup)) !== file.beforeSha256) {
      stop(receipt, null, 'writing', `Backup read-back failed for ${file.path}. Nothing was written.`, 'DEPLOY_MAKE_STATE');
    }
    receipt.files.find(item => item.path === file.path).backupPath = backup;
    saveReceipt(receipt);
  }
  await backupReloadable(client, receipt, home);
}

// Unplanned served paths whose content differs from Make's saved copy: a kept
// Make-only file, or a Make edit main already holds. A reload after a refused
// save serves the saved copy again, and abort must then put the served content
// back, so it is backed up before the first write too. A path that is not text
// gets no backup and abort leaves it, reporting the remaining difference.
function reloadable(receipt) {
  const planned = new Set(receipt.plan.files.map(file => file.path));
  const saved = new Map(receipt.makeBefore.savedInventory?.map(item => [item.path, item]));
  return (receipt.makeBefore.inventory || []).filter(item => !planned.has(item.path) && !saved.get(item.path)?.blob &&
    (saved.get(item.path)?.sha256 ?? null) !== item.sha256)
    .map(item => ({ path: item.path, sha256: item.sha256, savedSha256: saved.get(item.path)?.sha256 ?? null }));
}

async function backupReloadable(client, receipt, home) {
  receipt.reloadBackups = [];
  for (const item of reloadable(receipt)) {
    const original = await client.readDurable(item.path);
    if (!original.exists || sha256(original.content) !== item.sha256) {
      stop(receipt, null, 'writing', `Make changed ${item.path} before backup. Nothing was written.`, 'DEPLOY_MAKE_STATE');
    }
    if (decode(Buffer.from(original.content)) == null) continue;
    const dir = join(backupDir(receipt, home), sha256(item.path));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const backup = join(dir, 'original.txt');
    writeFileSync(backup, original.content, { mode: 0o600 });
    writeFileSync(join(dir, 'metadata.json'), `${JSON.stringify({ fileKey: receipt.fileKey, path: item.path, sha256: item.sha256, operation: 'reload-backup' })}\n`, { mode: 0o600 });
    if (sha256(readFileSync(backup)) !== item.sha256) stop(receipt, null, 'writing', `Backup read-back failed for ${item.path}. Nothing was written.`, 'DEPLOY_MAKE_STATE');
    receipt.reloadBackups.push({ ...item, backupPath: backup });
    saveReceipt(receipt);
  }
}

// Backed-up unplanned paths a reload put back to Make's saved copy, as files
// abort restores to their served content.
const reverted = (receipt, status) => (receipt.reloadBackups || [])
  .filter(item => (status.workingSha256.get(item.path) ?? null) === item.savedSha256)
  .map(item => ({ path: item.path, op: 'modify', beforeSha256: item.sha256, state: 'saved', reloaded: true }));

// Make's install rewrites a planned lockfile as soon as package.json is
// written, so its start content is backed up first, for --abort.
async function backupLockfiles(client, receipt, home) {
  for (const file of receipt.plan.files.filter(item => isLockfile(item.path) && item.op === 'modify' && !noOriginal(item))) {
    if (receipt.completedWrites.some(write => write.path === file.path && write.backupPath)) continue;
    const { exists, content } = await client.readDurable(file.path);
    if (!exists || sha256(content) !== file.beforeSha256) continue;
    const dir = join(backupDir(receipt, home), `deploy-${file.path}-${file.beforeSha256.slice(0, 12)}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'original.txt'), content, { mode: 0o600 });
    writeFileSync(join(dir, 'metadata.json'), `${JSON.stringify({ fileKey: receipt.fileKey, path: file.path, sha256: file.beforeSha256, operation: 'deploy-lockfile' })}\n`, { mode: 0o600 });
    recordWrite(receipt, { path: file.path, op: 'backup' }, join(dir, 'original.txt'), { backupOnly: true });
  }
}

// Make's install can rewrite a dependency file after the deploy wrote it, and
// Make's editor can write LF line endings back over a CRLF file it wrote.
// Before the save, once Make is idle, every planned path must hold main's
// content; a dependency file Make regenerated is written again, for at most
// ROUNDS rounds, and a CRLF file Make turned into LF once.
async function reconcile(client, receipt, { mainBytes, home, deps, scope = new Set(receipt.plan.files.map(file => file.path)) }) {
  const inScope = receipt.plan.files.filter(file => scope.has(file.path));
  const crlf = receipt.mode !== 'override-make' &&
    inScope.some(file => file.op !== 'delete' && mainBytes(file.afterBlob).includes('\r\n'));
  if (!crlf && !inScope.some(file => isDependency(file.path))) return;
  const eolWritten = new Set();
  for (let round = 1; ; round++) {
    const status = await settledStatus(client, receipt, deps);
    const checked = plannedState(receipt, status, mainBytes);
    if (checked.problem) {
      stop(receipt, null, 'written', `Once Make was idle after the writes: ${checked.problem}. No version was saved. Run ${recovery(receipt)}.`,
        checked.code === 'DEPLOY_MAKE_AHEAD' ? 'DEPLOY_MAKE_AHEAD' : 'DEPLOY_WRITE_FAILED');
    }
    const left = checked.files.filter(file => scope.has(file.path) && file.state !== 'after');
    if (!left.length) return;
    if (round > ROUNDS || left.some(file => !isDependency(file.path) && (file.state !== 'after-eol' || eolWritten.has(file.path)))) {
      stop(receipt, null, 'written', `Make keeps changing ${JSON.stringify(left.map(file => file.path))} after the deploy wrote main's content, ` +
        `so main cannot be saved as it is. No version was saved. Run ${recovery(receipt)}.`, 'DEPLOY_WRITE_FAILED');
    }
    for (const file of left) if (file.state === 'after-eol') eolWritten.add(file.path);
    receipt.stage = 'writing';
    await writeFiles(client, receipt, left.map(file => ({ ...file, expectedSha256: status.workingSha256.get(file.path) ?? null })), { mainBytes, home, deps, settles: true });
  }
}

// The public part of a receipt, carried in the tag's message.
const publicReceipt = receipt => ({ schema: receipt.schema, deployId: receipt.deployId, n: receipt.tag.n, who: receipt.who, at: receipt.at,
  repo: receipt.repo, mainCommit: receipt.mainCommit, mainTree: receipt.mainTree, fileKey: receipt.fileKey,
  makeBefore: receipt.mode === 'override-make'
    ? { versionGitSha: receipt.makeBefore.versionGitSha, tree: receipt.makeBefore.tree } : receipt.makeBefore,
  makeAfter: receipt.makeAfter, planDigest: receipt.planDigest,
  files: receipt.files.map(({ path, op, beforeSha256, afterSha256 }) => ({ path, op, beforeSha256, afterSha256 })),
  excluded: receipt.excluded, excludedCount: receipt.excluded.length });

// Who holds make-deploy/<n> on GitHub: null when nobody, 'ours' when it tags
// this receipt's commit with this deployId, otherwise 'theirs'.
function remoteTagHolder(ctx, receipt) {
  const name = receipt.tag.name;
  if (!remoteTags(ctx).some(tag => tag.name === name)) return null;
  ctx.git(['fetch', '--quiet', '--no-tags', 'origin', `+refs/tags/${name}:refs/tags/${name}`], `Reading ${name} from GitHub`);
  const ours = revOf(ctx, `refs/tags/${name}`) === receipt.mainCommit &&
    receiptJson(ctx.tryGit(['cat-file', 'tag', `refs/tags/${name}`]).stdout)?.deployId === receipt.deployId;
  return ours ? 'ours' : 'theirs';
}

// Push the annotated tag make-deploy/<n>. Another deploy's tag under that
// number is a clash; this deploy's own tag already on GitHub is pushed.
export function pushTag(ctx, receipt) {
  const name = receipt.tag.name;
  const holder = remoteTagHolder(ctx, receipt);
  if (holder) return holder === 'ours' ? 'pushed' : 'clash';
  const message = `${name}: deploy ${short(receipt.mainCommit)} to Figma Make ${receipt.fileKey}, version ${receipt.makeAfter.versionNumber ?? 'unknown'}\n\n` +
    `${JSON.stringify(publicReceipt(receipt))}\n`;
  ctx.git(['tag', '-a', '-f', '-m', message, name, receipt.mainCommit], `Creating ${name}`);
  const pushed = ctx.tryGit(['push', '--quiet', 'origin', `refs/tags/${name}:refs/tags/${name}`]);
  if (pushed.status === 0) return 'pushed';
  ctx.tryGit(['tag', '-d', name]);
  const after = remoteTagHolder(ctx, receipt);
  return after === 'ours' ? 'pushed' : after ? 'clash' : 'failed';
}

async function tagAndFinish(ctx, receipt, home, progress = () => {}) {
  const result = pushTag(ctx, receipt);
  if (result === 'clash') {
    stop(receipt, null, 'tag-clash', `Make saved version ${receipt.makeAfter.versionNumber} with main ${short(receipt.mainCommit)}, but ${receipt.tag.name} ` +
      'was taken by another deploy. Run a new dry run; it plans from this version.', 'DEPLOY_TAG_CLASH');
  }
  if (result === 'failed') {
    stop(receipt, null, 'tag-pending', `Make saved version ${receipt.makeAfter.versionNumber}, but pushing ${receipt.tag.name} to GitHub failed. ` +
      `Run ${recovery(receipt)} to push it.`, 'DEPLOY_TAG_FAILED');
  }
  receipt.tag.pushed = true;
  receipt.stage = 'deployed';
  receipt.outcome = 'ok';
  receipt.error = null;
  saveReceipt(receipt);
  progress('deployed');
  for (const older of openReceipts(receipt.fileKey, { home }).filter(item => item.deployId !== receipt.deployId && KNOWN_BASE.includes(item.stage))) {
    saveReceipt({ ...older, supersededBy: receipt.deployId });
  }
}

// Paths an earlier run left at main's content, found again by hash on resume.
const resumeConfirmed = (receipt, paths) => new Map(receipt.plan.files
  .filter(file => paths.includes(file.path) && receipt.completedWrites.some(write => write.path === file.path && write.confirmedOnResume))
  .map(file => [file.path, file.afterSha256]));

// Normal deploy save: every planned path must hold main's exact hash, read
// from Make just before createVersion. Make may list a planned config path
// its own pending set lacked, or omit one; both count only at that hash.
// `paths` is what this save covers: a first deploy's batch 1 or its entry files.
const plannedHashes = (plan, paths) => {
  const content = new Map(plan.files.filter(file => paths.includes(file.path)).map(file => [file.path, file.op === 'delete' ? null : file.afterSha256]));
  const present = new Map([...content].filter(([, sha]) => typeof sha === 'string'));
  return { verifiedContent: present, landedContent: present, plannedContent: content };
};

// Override save: every protected path must still hold what the reviewed plan
// recorded (null: absent), read from Make just before createVersion. The
// save's own check compares path names with the sandbox commit, so it cannot
// see new content in a protected path that already differed from that commit.
// A path the inventory never reads (a tracked .npmrc) has no hash and is not read.
const protectedHashes = ({ plan, makeBefore }, mainFlat) => {
  const ignored = ignoreMatcher(plan.ignore?.patterns);
  const served = new Map(makeBefore.inventory.map(item => [item.path, item.sha256]));
  const paths = [...served.keys(), ...(makeBefore.savedInventory || []).map(item => item.path), ...plan.expectedDiff];
  return new Map(paths.filter(path => protectedPath(path, ignored, mainFlat) && (served.has(path) || !isUninventoried(path)))
    .map(path => [path, served.get(path) ?? null]));
};

// After the writes: save one version. Normal deploys then check drift and tag;
// overrides defer both until a fresh-reload verification.
//
// `batch` saves a first deploy's first batch (every file but the entry files)
// and returns; the entry files follow and the final save covers only them.
async function finish(client, ctx, receipt, mainFlat, home, warn = () => {}, progress = () => {}, { batch = false } = {}) {
  const plan = receipt.plan;
  const entryPaths = plan.entry?.files || [];
  const paths = plan.files.map(file => file.path).filter(path => (batch ? !entryPaths.includes(path) : !receipt.batchSaved || entryPaths.includes(path)));
  receipt.stage = 'saving';
  if (batch) receipt.phase = 'batch1-save';
  saveReceipt(receipt);
  progress(batch ? 'saving batch 1' : 'saving');
  let version;
  try {
    version = await client.saveCheckedVersion(`deploy ${short(plan.mainCommit)}${batch ? ' (batch 1)' : ''}`, paths,
      { listed: true, verifiedContent: resumeConfirmed(receipt, paths), ...(receipt.mode === 'override-make' ? { plannedContent: protectedHashes(receipt, mainFlat), overrideMake: {
        ...overridePin(receipt), expectedDiff: plan.expectedDiff, allowedPaths: plan.files.map(file => file.path) } } : { ...plannedHashes(plan, paths), makeManaged: true }) });
  } catch (error) {
    if (error.version) {
      if (!batch) receipt.makeAfter = { versionId: error.version.versionId, versionNumber: error.version.versionNumber, versionGitSha: error.version.gitSha, tree: null, commentEntry: error.version.commentEntry };
      stop(receipt, error, 'saved-unverified', `Make created version ${error.version.versionNumber} but did not confirm it: ${error.message} ` +
        `Never retry the save; run ${recovery(receipt)}.`, 'DEPLOY_SAVE_UNCERTAIN');
    }
    if (error.createVersionCalled) {
      stop(receipt, error, 'save-uncertain', `Make's save outcome is unknown: ${error.message} Never retry the save; run ${recovery(receipt)}.`, 'DEPLOY_SAVE_UNCERTAIN');
    }
    if (receipt.mode === 'override-make') receipt.saveRefusals = (receipt.saveRefusals || 0) + 1;
    try { stop(receipt, error, 'written', `Make refused the save before creating a version: ${error.message} Run ${recovery(receipt)}.`, 'DEPLOY_WRITE_FAILED'); }
    finally { await staleSaveNotice(client, receipt, warn); }
  }
  if (batch) {
    receipt.batchSaved = { versionId: version.versionId, versionNumber: version.versionNumber, versionGitSha: version.gitSha, tree: version.tree, commentEntry: version.commentEntry };
    receipt.phase = 'batch2';
    receipt.stage = 'writing';
    receipt.error = null;
    saveReceipt(receipt);
    progress(`batch 1 saved as version ${version.versionNumber}; writing the entry files`);
    return;
  }
  receipt.makeAfter = { versionId: version.versionId, versionNumber: version.versionNumber, versionGitSha: version.gitSha, tree: version.tree, commentEntry: version.commentEntry };
  reloadReminder(warn, version);
  if (receipt.mode === 'override-make') {
    receipt.stage = 'saved-unverified';
    saveReceipt(receipt);
    progress('saved; verification required');
    return;
  }
  receipt.stage = 'saved';
  saveReceipt(receipt);
  progress('saved; checking drift');
  let after;
  try { after = await client.projectStatus(); }
  catch (error) { stop(receipt, error, 'saved', `Saved version ${version.versionNumber}, but its drift check could not read Make: ${error.message} Run ${recovery(receipt)}.`, 'DEPLOY_DRIFT'); }
  const problems = driftProblems(after, receipt, mainFlat);
  if (problems.length) {
    stop(receipt, null, 'saved-drift', `Saved version ${version.versionNumber}, but Make does not equal main ${short(plan.mainCommit)}: ${problems.join('; ')}. ` +
      'Stop and look; the next dry run plans from this version.', 'DEPLOY_DRIFT');
  }
  receipt.verification = 'saved-clean-tree-matched';
  saveReceipt(receipt);
  await tagAndFinish(ctx, receipt, home, progress);
}

export function driftProblems(status, receipt, mainFlat) {
  const problems = [];
  const state = status.persistence;
  const baseline = savedBaseline(status);
  if (!baseline.ok) problems.push(baseline.reason);
  if (receipt.makeAfter?.versionGitSha && state?.savedVersion !== receipt.makeAfter.versionGitSha) {
    problems.push(`Make's saved version is ${state?.savedVersion ?? 'none'}, not ${receipt.makeAfter.versionGitSha}`);
  }
  const unsaved = receipt.mode === 'override-make'
    ? contentDiff(status.workingFlat, status.makeFlat, notInventoried(status.workingFlat))
    : unsavedEdits(status);
  if (unsaved.length) problems.push(`${unsaved.length} unsaved path(s) ${JSON.stringify(unsaved.slice(0, 20))}`);
  const differ = contentDiff(status.makeFlat, mainFlat, skipOf(receipt.plan));
  if (differ.length) problems.push(`${differ.length} path(s) differ from main ${JSON.stringify(differ.slice(0, 20))}`);
  return problems;
}

// The write phases, then the save. Entry files go last, so Make never compiles
// a half-written app (the captain's deploy strategy, 2026-11-09):
//  - a plan without `entry`, or mode 'last': every todo file in plan order;
//  - 'two-batch' (first deploy): batch 1, reconcile, save it, then the entry
//    files, reconcile and the final save;
//  - 'unwire' (existing app): each existing entry file becomes its placeholder,
//    then the updates, then the real entry files, then reconcile and the save.
// todo is every file still to write, from the plan (apply) or from Make's state
// (resume), so any interruption continues from what Make actually holds.
async function writePlan(client, ctx, receipt, todo, mainFlat, { mainBytes, home, deps }) {
  const entry = receipt.plan.entry;
  const options = { mainBytes, home, deps };
  const isEntry = file => !!entry?.files.includes(file.path);
  const rest = todo.filter(file => !isEntry(file));
  let heads = todo.filter(isEntry);
  const setPhase = phase => { receipt.phase = phase; saveReceipt(receipt); };
  // One read-only expand-all, as its own operation with its own timeout, before
  // the first write. Every write is a separate 120 s operation that rescans the
  // tree; on a cold (collapsed) tab that scan would spend the write's budget on
  // expanding folders. Nothing is written yet, so a failure stops the deploy cleanly.
  deps.progress('expanding the Make file tree');
  try {
    const expanded = await client.expandTree();
    receipt.expandTree = { entries: expanded.entries, folders: expanded.folders };
    saveReceipt(receipt);
  } catch (error) {
    stop(receipt, error, receipt.stage, `Could not expand the Make file tree before writing: ${error.message} This run wrote no file and saved no version. Run ${recovery(receipt)}.`, 'DEPLOY_WRITE_FAILED');
  }
  if (entry?.mode === 'two-batch' && !receipt.batchSaved) {
    setPhase('batch1');
    await writeFiles(client, receipt, rest, { ...options, final: false, settles: true });
    await reconcile(client, receipt, { ...options, scope: new Set(receipt.plan.files.map(file => file.path).filter(path => !entry.files.includes(path))) });
    await finish(client, ctx, receipt, mainFlat, home, deps.warn, deps.progress, { batch: true });
    await writeFiles(client, receipt, heads, options);
  } else if (entry?.mode === 'unwire') {
    const unwire = rest.length ? heads.filter(file => entry.unwire.includes(file.path) && (file.state ?? 'before') === 'before') : [];
    if (unwire.length) {
      setPhase('unwire');
      await writeFiles(client, receipt, unwire.map(file => ({ ...file, placeholder: true, expectedSha256: file.expectedSha256 ?? file.beforeSha256 })),
        { ...options, final: false });
    }
    setPhase('updates');
    await writeFiles(client, receipt, rest, { ...options, final: false });
    setPhase('wire');
    const placeholders = new Set([...unwire, ...heads.filter(file => file.state === 'unwired')].map(file => file.path));
    heads = heads.map(file => (placeholders.has(file.path) ? { ...file, expectedSha256: sha256(entryPlaceholder(file.path)) } : file));
    await writeFiles(client, receipt, heads, options);
  } else {
    await writeFiles(client, receipt, todo, { ...options, settles: true });
  }
  await reconcile(client, receipt, options);
  await finish(client, ctx, receipt, mainFlat, home, deps.warn, deps.progress);
}

export async function deployApply(client, { dir, planPath, confirmOverride, overrideMake = false, deleteMakeOnly = false } = {}, deps = {}) {
  deps = defaults(deps);
  requireLocalVendorUnedited(teamContext({ dir: resolve(dir || '.'), run: deps.run, warn: deps.warn }), 'DEPLOY_VENDOR_EDITED', 'the deploy');
  const reviewed = readPlan(planPath);
  if (hasRefusals(reviewed)) fail('The reviewed plan has refused paths; resolve them and run a new dry run. Nothing was deployed.', 'DEPLOY_UNSUPPORTED_PATH');
  if (reviewed.mode === 'override-make') {
    if (confirmOverride !== reviewed.digest.slice(0, 12)) {
      fail(`Override requires --confirm-override ${reviewed.digest.slice(0, 12)} for this reviewed plan. Nothing was deployed.`, 'DEPLOY_STALE_PLAN');
    }
    if (deleteMakeOnly && !reviewed.deleteMakeOnly) fail('Make-only deletion was not in the reviewed plan.', 'DEPLOY_STALE_PLAN');
  } else if (confirmOverride || overrideMake || deleteMakeOnly) fail('Override flags do not match the reviewed plan.', 'DEPLOY_STALE_PLAN');
  if (reviewed.fileKey !== client.fileKey) fail(`The plan is for Make file ${reviewed.fileKey}, not ${client.fileKey}.`, 'DEPLOY_STALE_PLAN');
  const { ctx, plan, access, main } = await prepare(client, { dir, reviewed, entries: reviewed.entry?.list,
    overrideMake: reviewed.mode === 'override-make', deleteMakeOnly: reviewed.deleteMakeOnly === true }, deps);
  if (plan.mainCommit !== reviewed.mainCommit) {
    fail(`main moved from ${short(reviewed.mainCommit)} to ${short(plan.mainCommit)} since the dry run. Run a new dry run. Nothing was deployed.`, 'DEPLOY_MAIN_MOVED');
  }
  if (plan.n !== reviewed.n) fail(`${reviewed.tag} was taken by another deploy since the dry run. Run a new dry run. Nothing was deployed.`, 'DEPLOY_TAG_CLASH');
  if (plan.digest !== reviewed.digest) fail('Make or main changed since the dry run, so the plan is stale. Run a new dry run. Nothing was deployed.', 'DEPLOY_STALE_PLAN');
  if (!plan.files.length) fail(`Make already matches main ${short(plan.mainCommit)}; there is nothing to deploy.`, 'DEPLOY_NOTHING');
  const receipt = newReceipt(plan, access.login, deps.now().toISOString(), deps.home);
  receipt.planPath = resolve(planPath);
  saveReceipt(receipt);
  deps.progress(`plan checked; writing 0/${plan.files.length}`);
  const mainBytes = blob => deps.readBlob(ctx.root, blob);
  await backupOverride(client, receipt, deps.home);
  await backupLockfiles(client, receipt, deps.home);
  await writePlan(client, ctx, receipt, plan.files, main.flat, { mainBytes, home: deps.home, deps });
  return result(receipt, receipt.mode === 'override-make'
    ? `Override saved Make version ${receipt.makeAfter.versionNumber}. Reload and verify with --verify ${receipt.receiptPath} before the tag can be pushed.`
    : `Deployed main ${short(plan.mainCommit)} to Make as version ${receipt.makeAfter.versionNumber} and tagged it ${receipt.tag.name}. ` +
      `Next: confirm it after a fresh reload with --verify ${receipt.receiptPath}.`);
}

// What the deploy's last line says about comments: the newest version it saved.
const commentsLine = receipt => {
  const saved = receipt.makeAfter ?? receipt.batchSaved;
  return saved?.commentEntry ? ` ${describeCommentEntry(saved.commentEntry, receipt.fileKey)}` : '';
};

// Read only. Fills in the version ID and number an uncertain save never
// returned, from Make's own version list, and records whether that version has
// its chat entry. Verification never adds the entry; make comments repair does.
async function readComments(client, saved) {
  const entry = await client.commentEntryStatus();
  if (entry.gitSha && entry.gitSha !== saved.versionGitSha) {
    saved.commentEntry = { state: 'unknown', versionNumber: saved.versionNumber, gitSha: saved.versionGitSha, reason: `Make has a newer version ${entry.versionNumber}` };
    return;
  }
  if (entry.gitSha) { saved.versionId ??= entry.versionId; saved.versionNumber ??= entry.versionNumber; }
  saved.commentEntry = entry;
}

const result = (receipt, summary) => ({ deployId: receipt.deployId, fileKey: receipt.fileKey, repo: receipt.repo, who: receipt.who,
  mainCommit: receipt.mainCommit, tag: receipt.tag, makeBefore: receipt.makeBefore, makeAfter: receipt.makeAfter,
  counts: counts(receipt.files), excludedCount: receipt.excluded.length, outcome: receipt.outcome, stage: receipt.stage, verification: receipt.verification,
  receiptPath: receipt.receiptPath, summary: `${summary}${commentsLine(receipt)}` });

// Make's code editor holds text with LF line endings and can write that
// buffer back over a CRLF file the deploy wrote. The path then holds main's
// UTF-8 text with only CRLF turned into LF: the deploy's own write, not a
// designer edit. plannedBytes(blob) reads main's bytes; any other difference
// is not this.
function lineEndingsOnly(file, status, plannedBytes) {
  if (!plannedBytes || !file.afterBlob || !status.workingFlat.has(file.path)) return false;
  let bytes;
  try { bytes = plannedBytes(file.afterBlob); } catch { return false; }
  if (!bytes || sha256(bytes) !== file.afterSha256 || decode(bytes) == null || !bytes.includes('\r\n')) return false;
  const lf = Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  return sha256(lf) === status.workingSha256.get(file.path);
}

// An entry file of an 'unwire' plan that holds its placeholder.
const isUnwired = (receipt, file, status) => !!receipt.plan.entry?.unwire?.includes(file.path) &&
  status.workingSha256.get(file.path) === sha256(entryPlaceholder(file.path));

// Each planned path in Make's working copy: still as before, already as
// planned, unwired (an entry file holding its placeholder), planned but with Make's LF line endings ('after-eol', given
// plannedBytes), a dependency file Make's own install regenerated, or
// something else (which stops resume and abort).
export function classify(receipt, status, plannedBytes) {
  const saved = new Map(receipt.makeBefore.savedInventory?.map(item => [item.path, item.sha256]));
  return receipt.plan.files.map(file => {
    const blob = status.workingFlat.get(file.path)?.blob ?? null;
    const state = blob === file.afterBlob ? 'after' : blob === file.beforeBlob ? 'before'
      : isUnwired(receipt, file, status) ? 'unwired'
        : receipt.saveRefusals && saved.has(file.path) && status.workingSha256.get(file.path) === saved.get(file.path) ? 'saved'
          : lineEndingsOnly(file, status, plannedBytes) ? 'after-eol'
            : blob && isDependency(file.path) ? 'regenerated' : 'other';
    return { ...file, state };
  });
}

// Receipts that may continue: nothing saved yet, Make still at the version
// the deploy started from, and every other path untouched.
async function resumable(client, receipt, what, warn = () => {}, plannedBytes) {
  if (receipt.fileKey !== client.fileKey) fail(`The receipt is for Make file ${receipt.fileKey}, not ${client.fileKey}.`, 'DEPLOY_RECEIPT');
  if (receipt.outcome !== 'uncertain' || !RESUMABLE.includes(receipt.stage)) {
    fail(`This deploy is at stage ${receipt.stage} (${receipt.outcome}); --${what} applies only before a version was saved.` +
      `${receipt.outcome === 'uncertain' ? ` Run ${recovery(receipt)}.` : ''}`, 'DEPLOY_RECEIPT');
  }
  const ui = await client.inspect();
  if (ui?.busy || ui?.offline || ui?.readOnly === true) fail('Make is busy, offline or read-only. Wait until it is idle.', 'DEPLOY_MAKE_BUSY');
  const status = await client.projectStatus();
  staleTabNotice(warn, status);
  let state;
  try { state = requireGitMode(status.persistence, { overrideMake: overridePin(receipt) }); }
  catch (error) { fail(`Make is not ready: ${error.message}`, 'DEPLOY_MAKE_STATE'); }
  if (state.savedVersion !== startVersion(receipt)) {
    fail(`Make's saved version is ${state.savedVersion}, not ${startVersion(receipt)} where the deploy started, so a version was saved. ` +
      `Run figma-cli make deploy --file ${receipt.fileKey} --dir <clone> --verify ${receipt.receiptPath}.`, 'DEPLOY_RECEIPT');
  }
  const checked = plannedState(receipt, status, plannedBytes);
  if (checked.problem) fail(`${checked.problem}. ${checked.code === 'DEPLOY_RECEIPT' ? 'Inspect it by hand. ' : ''}Nothing was changed.`, checked.code);
  let settled;
  // A planned path Make does not list counts as written only at main's exact hash.
  const verifiedContent = new Map(checked.files.filter(file => file.state === 'after' && file.afterSha256).map(file => [file.path, file.afterSha256]));
  // The one in-flight write the receipt left uncertain, or the files of one interrupted batch, may have landed: Make then lists it, and it counts only at main's exact hash.
  // Each still-uncertain path is judged by its latest uncertain entry: a later batch that held it again replaces an older mark.
  const inFlight = new Map(receipt.completedWrites.filter(write => write.uncertain).map(write => [write.path, write.batch]));
  for (const write of receipt.completedWrites) if (!write.uncertain && !write.backupOnly) inFlight.delete(write.path);
  // Exactly one uncertain write, or every uncertain file of the one batch that was interrupted: never an unrelated set.
  const batches = new Set(inFlight.values());
  const landed = inFlight.size === 1 || (batches.size === 1 && !batches.has(undefined))
    ? checked.files.filter(file => inFlight.has(file.path) && file.state === 'after' && file.afterSha256) : [];
  const landedContent = new Map(landed.map(file => [file.path, file.afterSha256]));
  try { settled = await client.settleCheckedStatus(status, { overrideMake: overridePin(receipt), plannedPaths: receipt.plan.files.map(file => file.path), verifiedContent, landedContent }); }
  catch (error) { fail(`Make's pending list does not match its checked unsaved content: ${error.message} Nothing was changed.`, 'DEPLOY_MAKE_STATE'); }
  return { status: settled, files: checked.files };
}

// A lockfile this deploy's own client write already left at main's content,
// after the last write of package.json: createVersion commits it, so a resume
// that only has the save left need not write it again.
function lockfileWrittenLast(receipt, path) {
  const done = receipt.completedWrites.filter(write => !write.uncertain && !write.backupOnly && !write.confirmedOnResume);
  const last = file => done.map(write => write.path).lastIndexOf(file);
  return last(path) >= 0 && last(path) > last('package.json');
}

export async function deployResume(client, { dir, receiptPath } = {}, deps = {}) {
  deps = defaults(deps);
  const receipt = readReceipt(receiptPath);
  if (receipt.mode === 'override-make') {
    if (receipt.saveRefusals >= 2) fail('Override save was refused twice; use --abort or seek Make support.', 'DEPLOY_RECEIPT');
    await client.reloadPage({ allowError: true });
  }
  const ctx = teamContext({ dir: resolve(dir || '.'), run: deps.run, warn: deps.warn });
  requireNoOperation(ctx);
  if (ctx.repo().toLowerCase() !== receipt.repo.toLowerCase()) fail(`This clone belongs to ${ctx.repo()}, not ${receipt.repo}.`, 'DEPLOY_REPO_MISMATCH');
  const access = await requireAdmin(receipt.repo, deps.gh);
  if (!revOf(ctx, receipt.mainCommit)) fetchMain(ctx);
  if (!revOf(ctx, receipt.mainCommit)) fail(`The clone does not have main ${short(receipt.mainCommit)}.`, 'DEPLOY_RECEIPT');
  const mainBytes = blob => deps.readBlob(ctx.root, blob);
  const { status, files } = await resumable(client, receipt, 'resume', deps.warn, mainBytes);
  // An 'after-eol' path is written again with main's exact bytes.
  const todo = files.filter(file => ['before', 'saved', 'regenerated', 'after-eol', 'unwired'].includes(file.state) || (file.state === 'after' && isLockfile(file.path) && !lockfileWrittenLast(receipt, file.path)))
    .map(file => ({ ...file, expectedSha256: status.workingSha256.get(file.path) ?? null }));
  const confirmed = new Set(receipt.completedWrites.filter(write => !write.uncertain && !write.backupOnly).map(write => write.path));
  for (const file of files.filter(item => item.state === 'after' && !isLockfile(item.path) && !confirmed.has(item.path))) {
    recordWrite(receipt, file, null, { confirmedOnResume: true });
  }
  receipt.resumedBy = access.login;
  receipt.stage = 'writing';
  receipt.writeRun = { startedAt: new Date().toISOString(), completedWrites: 0 };
  saveReceipt(receipt);
  deps.progress(`resuming ${new Set(receipt.completedWrites.filter(write => !write.uncertain && !write.backupOnly).map(write => write.path)).size}/${receipt.plan.files.length}`);
  await backupLockfiles(client, receipt, deps.home);
  await writePlan(client, ctx, receipt, todo, lsTree(ctx, receipt.mainCommit), { mainBytes, home: deps.home, deps });
  return result(receipt, receipt.mode === 'override-make'
    ? `Resumed once: saved version ${receipt.makeAfter.versionNumber}; run --verify ${receipt.receiptPath} after a fresh reload.`
    : `Resumed: wrote ${todo.length} remaining file(s), saved version ${receipt.makeAfter.versionNumber} and tagged ${receipt.tag.name}. ` +
      `Next: --verify ${receipt.receiptPath}.`);
}

// The original bytes of a planned path, from this deploy's private backups.
function backupContent(receipt, file, home) {
  const candidates = receipt.completedWrites.filter(write => write.path === file.path && write.backupPath).map(write => write.backupPath);
  const root = backupDir(receipt, home);
  if (existsSync(root)) {
    for (const name of readdirSync(root)) {
      try {
        const metadata = JSON.parse(readFileSync(join(root, name, 'metadata.json'), 'utf8'));
        if (metadata.path === file.path) candidates.push(join(root, name, 'original.txt'));
      } catch { /* not a backup */ }
    }
  }
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path);
    if (sha256(bytes) === file.beforeSha256) return bytes.toString('utf8');
  }
  fail(`No backup of ${file.path} with its original content was found. Nothing was changed.`, 'DEPLOY_RECEIPT');
}

// dir: a local clone (default: current folder). Abort needs none, but with
// one it recognises a path Make's editor turned into LF line endings
// ('after-eol') as the deploy's own write and restores it too.
export async function deployAbort(client, { receiptPath, dir } = {}, deps = {}) {
  deps = defaults(deps);
  const receipt = readReceipt(receiptPath);
  if (receipt.batchSaved) {
    fail(`This deploy already saved its first batch as Make version ${receipt.batchSaved.versionNumber ?? short(receipt.batchSaved.versionGitSha)}, so --abort cannot undo it. ` +
      `Run ${recovery(receipt)} to write the entry files, or restore Make's version ${short(receipt.makeBefore.versionGitSha)} from its version history by hand.`, 'DEPLOY_RECEIPT');
  }
  await requireAdmin(receipt.repo, deps.gh);
  const root = resolve(dir || '.');
  let unread = false;
  const plannedBytes = blob => { try { return deps.readBlob(root, blob); } catch { unread = true; return null; } };
  let first, files;
  try { ({ status: first, files } = await resumable(client, receipt, 'abort', deps.warn, plannedBytes)); }
  catch (error) {
    if (unread && error.code === 'DEPLOY_RECEIPT') {
      error.message += ` Could not read main's content from ${root}; run --abort with --dir <local clone> so it can recognise a Make line-ending-only rewrite.`;
    }
    throw error;
  }
  const restoreOf = file => (file.op === 'add' ? null : backupContent(receipt, file, deps.home));
  // Every backup is read before anything changes.
  const contents = new Map(files.filter(file => (receipt.mode === 'override-make' || !noOriginal(file)) &&
    ['after', 'after-eol', 'saved', 'regenerated', 'unwired'].includes(file.state)).map(file => [file.path, restoreOf(file)]));
  for (const file of reverted(receipt, first)) contents.set(file.path, restoreOf(file));
  const restored = new Set(receipt.restored || []);
  // Older abort retries replaced this list. Recover paths that this deploy
  // wrote and a previous abort already returned to their starting content;
  // a path whose only write was uncertain is listed apart, at saved content.
  const savedUncertain = new Set();
  if (receipt.restored?.length) {
    for (const file of files) {
      const writes = receipt.completedWrites.filter(write => write.path === file.path && !write.backupOnly);
      const unwired = !!receipt.unwired?.includes(file.path);
      if (file.state !== 'before' || restored.has(file.path) || (!writes.length && !unwired)) continue;
      if (unwired || writes.some(write => !write.uncertain)) restored.add(file.path);
      else savedUncertain.add(file.path);
    }
  }
  if (savedUncertain.size) receipt.restoredUncertain = [...savedUncertain];
  const recordRestored = path => {
    restored.add(path);
    receipt.restored = [...restored];
    saveReceipt(receipt);
  };
  const stopAbort = (error, message) => {
    receipt.restored = [...restored];
    stop(receipt, error, 'writing', message, 'DEPLOY_WRITE_FAILED');
  };
  let status = first;
  let todo = [...files.filter(file => contents.has(file.path)), ...reverted(receipt, first)];
  // A reloaded unplanned path is back once it holds its served content again.
  const restoredState = (checked, file) => (file.reloaded
    ? (status.workingSha256.get(file.path) ?? null) === file.beforeSha256 : checked.files.find(item => item.path === file.path).state === 'before');
  const recheck = async () => {
    status = await settledStatus(client, receipt, deps);
    const checked = plannedState(receipt, status, plannedBytes);
    if (checked.problem) stopAbort(null, `Abort stopped once Make was idle: ${checked.problem}. Run --abort again.`);
    return checked;
  };
  // Restore dependency files last. Their writes can start Make's install;
  // settle and check the entire plan before the next write or retry.
  for (let round = 1; ; round++) {
    for (const file of [...todo].sort(byRestoreOrder)) {
      for (let attempt = 1; ; attempt++) {
        const current = status.workingSha256.get(file.path) ?? null;
        try {
          const content = contents.has(file.path) ? contents.get(file.path) : restoreOf(file);
          if (file.op === 'add') await client.deleteDurable(file.path, { expectedSha256: current, backupDir: backupDir(receipt, deps.home),
            overrideMake: overridePin(receipt) });
          else {
            await client.writeDurable(file.path, content, { expectedSha256: current ?? undefined, backupDir: backupDir(receipt, deps.home),
              baseFolders: baseFolders(receipt.plan), overrideMake: overridePin(receipt) });
          }
        } catch (error) {
          if (attempt >= ROUNDS || (error.code !== 'MAKE_PENDING_CHANGED' && !isDependency(file.path))) {
            stopAbort(error, `Abort stopped while restoring: ${error.message} Run --abort again.`);
          }
          const checked = await recheck();
          if (restoredState(checked, file)) {
            recordRestored(file.path);
            break;
          }
          continue;
        }
        recordRestored(file.path);
        if (isDependency(file.path)) await recheck();
        break;
      }
    }
    const checked = await recheck();
    todo = [...checked.files.filter(file => file.state !== 'before' && (receipt.mode === 'override-make' || !noOriginal(file))),
      ...reverted(receipt, status)];
    const pending = status.persistence?.pendingPaths || [];
    const adds = savedCheckpointAdds(status);
    const unexpected = receipt.mode === 'override-make' ? pending : pending.filter(path => !adds.has(path));
    const pendingBack = receipt.mode === 'override-make'
      ? JSON.stringify([...pending].sort()) === JSON.stringify([...receipt.makeBefore.tracker.pendingPaths].sort())
      : !unexpected.length;
    const unsaved = unsavedEdits(status);
    const differs = receipt.mode === 'override-make'
      ? (status.workingTree === receipt.makeBefore.workingTree ? null : `working tree ${status.workingTree} != original tree ${receipt.makeBefore.workingTree}`)
      : (unsaved.length ? `unsaved paths ${JSON.stringify(unsaved)}` : null);
    if (!todo.length && !differs && pendingBack) break;
    const unrestorable = checked.files.filter(file => noOriginal(file) && status.workingFlat.get(file.path)?.blob !== status.makeFlat.get(file.path)?.blob);
    if (!todo.length && pendingBack && unrestorable.length) {
      const named = unrestorable.map(file => `${file.path} (working sha256 ${status.workingSha256.get(file.path) ?? 'none'}, saved blob ${status.makeFlat.get(file.path)?.blob ?? 'none'})`);
      stopAbort(null, `Restored ${restored.size} file(s), but Make's working tree ${status.workingTree} still differs from saved tree ${receipt.makeBefore.tree} in ` +
        `${named.join(', ')}. The receipt has no backup of it: Make had already changed it before the deploy started. ` +
        'Make manages this lockfile: it is hidden from the file tree and Make\'s install regenerates it from package.json. ' +
        `package.json is back at saved version ${short(receipt.makeBefore.versionGitSha)}, so let Make finish its install, then check make status. ` +
        `If the lockfile still differs, restore saved version ${short(receipt.makeBefore.versionGitSha)} from Make's version history; do not edit the lockfile by hand. ` +
        'Once the lockfile matches the saved version again, run --abort once more to close the receipt.');
    }
    if (!todo.length || round >= ROUNDS) {
      stopAbort(null, `Restored ${restored.size} file(s), but Make still differs from its saved version: ${differs ?? `pending paths ${JSON.stringify(unexpected)}`}. Run --abort again.`);
    }
  }
  const restoredPaths = [...restored];
  receipt.restored = restoredPaths;
  receipt.stage = 'aborted';
  receipt.outcome = 'aborted';
  receipt.error = null;
  saveReceipt(receipt);
  return { ...result(receipt, `Aborted: restored ${restoredPaths.length} file(s)` +
    `${savedUncertain.size ? `, and ${savedUncertain.size} more whose write outcome is uncertain are at saved content` : ''}; ` +
    `${receipt.mode === 'override-make' ? 'Make is back at its original working tree' :
      `Make is back at its saved version ${short(receipt.makeBefore.versionGitSha)}`} and nothing was saved.`),
  ...(savedUncertain.size ? { restoredUncertain: [...savedUncertain] } : {}) };
}

// --- verify ------------------------------------------------------------------

// A guarded re-save is adopted only from a fresh reload and never saved again:
// Make's saved pointer must be the version the attempt recorded or, when none
// was recorded, a direct successor of the version before it. It must hold the
// previous saved tree and main's content at a valid saved baseline.
async function resaveProblems(client, status, receipt, mainFlat) {
  const { resave, makeAfter } = receipt;
  const pointer = status.persistence?.savedVersion;
  const adopted = resave.versionGitSha ? pointer === resave.versionGitSha
    : SHA.test(pointer || '') && pointer !== resave.previousVersionGitSha &&
      JSON.stringify(await client.versionParents(pointer)) === JSON.stringify([resave.previousVersionGitSha]);
  const problems = adopted ? [] : [`Make's saved pointer is ${pointer ?? 'none'}, not ` +
    (resave.versionGitSha ? `the re-saved version ${resave.versionGitSha}` : `a direct successor of ${resave.previousVersionGitSha}`)];
  if (status.treeSource !== 'saved-version' || status.makeTree !== makeAfter.tree) problems.push(`its saved tree is ${status.makeTree ?? 'unknown'}, not ${makeAfter.tree}`);
  return [...problems, ...driftProblems(status, { ...receipt, makeAfter: { versionGitSha: pointer } }, mainFlat)];
}

// After a fresh-sandbox reload: Make's saved version and tree must be the
// deploy's. An uncertain receipt is finalised; a missing tag is pushed.
export async function deployVerify(client, { dir, receiptPath } = {}, deps = {}) {
  deps = defaults(deps);
  const receipt = readReceipt(receiptPath);
  deps.progress('verifying after reload');
  if (receipt.fileKey !== client.fileKey) fail(`The receipt is for Make file ${receipt.fileKey}, not ${client.fileKey}.`, 'DEPLOY_RECEIPT');
  if (BEFORE_SAVE.includes(receipt.stage) || receipt.outcome === 'aborted') {
    fail(`${receipt.batchSaved ? `Only this deploy's first batch was saved (version ${receipt.batchSaved.versionNumber ?? short(receipt.batchSaved.versionGitSha)})` : 'Nothing was saved by this deploy'} (stage ${receipt.stage}).${receipt.outcome === 'uncertain' ? ` Run ${recovery(receipt)}.` : ''}`, 'DEPLOY_RECEIPT');
  }
  const ctx = teamContext({ dir: resolve(dir || '.'), run: deps.run, warn: deps.warn });
  if (ctx.repo().toLowerCase() !== receipt.repo.toLowerCase()) fail(`This clone belongs to ${ctx.repo()}, not ${receipt.repo}.`, 'DEPLOY_REPO_MISMATCH');
  if (!revOf(ctx, receipt.mainCommit)) fetchMain(ctx);
  if (!revOf(ctx, receipt.mainCommit)) fail(`The clone does not have main ${short(receipt.mainCommit)}.`, 'DEPLOY_RECEIPT');
  const mainFlat = lsTree(ctx, receipt.mainCommit);
  await client.reloadPage({ allowError: receipt.mode === 'override-make' });
  await waitForReloadFilesystem(client, receipt, deps);
  let status = await client.projectStatus();
  if (receipt.mode === 'override-make' && status.savedMissing) {
    const ignored = ignoreMatcher(ignoreOf(mainFlat, blob => deps.readBlob(ctx.root, blob)));
    recoverMissingSaved(status, { fileKey: client.fileKey, repo: receipt.repo, home: deps.home, tags: remoteTags(ctx), ctx,
      readBlob: deps.readBlob, savedProtected: path => protectedPath(path, ignored, mainFlat) });
  }
  let state = status.persistence;
  if (!receipt.makeAfter) {
    if (state?.savedVersion === receipt.makeBefore.versionGitSha) {
      if (receipt.mode === 'override-make' && receipt.stage === 'save-uncertain') {
        fail(`The save call may have reached Make, but the original pointer remains after a fresh reload. ` +
          `Do not retry the save. Inspect Make's version history or seek support. Receipt: ${receipt.receiptPath}.`,
        'DEPLOY_SAVE_UNCERTAIN', { receiptPath: receipt.receiptPath });
      }
      receipt.stage = 'writing';
      receipt.error = 'No deploy version was found after a fresh reload.';
      saveReceipt(receipt);
      fail(`No deploy version was created: Make is still at ${short(receipt.makeBefore.versionGitSha)}. Run ${recovery(receipt)}.`, 'DEPLOY_VERIFY_FAILED',
        { receiptPath: receipt.receiptPath });
    }
    const latest = status.history?.latest?.gitSha === state?.savedVersion ? status.history.latest.versionNumber : null;
    if (receipt.phase === 'batch1-save') {
      // A first batch whose save outcome was unknown: it counts as saved when Make holds every
      // planned file except the entry files, saved and clean.
      const entries = new Set(receipt.plan.entry.files);
      const skip = skipOf(receipt.plan);
      const problems = driftProblems(status, { ...receipt, makeAfter: { versionGitSha: state?.savedVersion } }, mainFlat)
        .filter(problem => !problem.includes('differ from main'));
      const differ = contentDiff(status.makeFlat, mainFlat, path => skip(path) || entries.has(path));
      if (problems.length || differ.length) {
        fail(`Make's saved version ${state?.savedVersion ?? 'none'} is not this deploy's first batch: ${[...problems, ...(differ.length ? [`${differ.length} path(s) differ from main ${JSON.stringify(differ.slice(0, 20))}`] : [])].join('; ')}. ` +
          `Inspect Make's versions by hand. Receipt: ${receipt.receiptPath}.`, 'DEPLOY_VERIFY_FAILED', { receiptPath: receipt.receiptPath });
      }
      receipt.batchSaved = { versionId: null, versionNumber: latest, versionGitSha: state.savedVersion, tree: status.makeTree };
      await readComments(client, receipt.batchSaved);
      receipt.phase = 'batch2';
      receipt.stage = 'writing';
      receipt.error = null;
      saveReceipt(receipt);
      return result(receipt, `The first batch was saved as Make version ${receipt.batchSaved.versionNumber ?? short(state.savedVersion)}. Run ${recovery(receipt)} to write the entry files.`);
    }
    const makeAfter = { versionId: null, versionNumber: latest, versionGitSha: state?.savedVersion ?? null, tree: null };
    const problems = driftProblems(status, { ...receipt, makeAfter }, mainFlat);
    if (problems.length) {
      fail(`Make's saved version ${state?.savedVersion ?? 'none'} is not this deploy's: ${problems.join('; ')}. It may hold edits made in Make, ` +
        `so the receipt stays at stage ${receipt.stage}. Inspect Make's versions by hand. Receipt: ${receipt.receiptPath}.`, 'DEPLOY_VERIFY_FAILED',
        { receiptPath: receipt.receiptPath });
    }
    receipt.makeAfter = makeAfter;
  }
  // Existing re-save receipts remain recoverable below, but verification no
  // longer creates a new version: Make's checkpoint pending list cannot clear.
  if (receipt.resave?.state === 'attempted') {
    const problems = await resaveProblems(client, status, receipt, mainFlat);
    if (problems.length) {
      fail(`The guarded re-save is unconfirmed after a fresh reload: ${problems.join('; ')}. It is never retried; ` +
        `inspect Make's version history, and --verify only rechecks Make. Receipt: ${receipt.receiptPath}.`,
      'DEPLOY_SAVE_UNCERTAIN', { receiptPath: receipt.receiptPath });
    }
    const latest = status.history?.latest?.gitSha === state.savedVersion ? status.history.latest.versionNumber : null;
    receipt.makeAfter = { versionId: receipt.resave.versionId ?? null, versionNumber: receipt.resave.versionNumber ?? latest,
      versionGitSha: state.savedVersion, tree: status.makeTree };
    receipt.resave = { ...receipt.resave, state: 'confirmed', versionGitSha: state.savedVersion };
    receipt.stage = 'saved';
    receipt.error = null;
    saveReceipt(receipt);
  }
  await readComments(client, receipt.makeAfter);
  const problems = driftProblems(status, receipt, mainFlat);
  if (problems.length && receipt.outcome === 'ok') {
    fail(`Make no longer holds this deploy after a fresh reload: ${problems.join('; ')}. A later deploy or a Make edit changed it.`, 'DEPLOY_VERIFY_FAILED');
  }
  if (problems.length && receipt.stage === 'tag-pending' && receipt.mode !== 'override-make') {
    if (!savedBaseline(status).ok) {
      fail(`${receipt.tag.name} was not pushed: after a fresh reload ${problems.join('; ')}. The receipt stays at tag-pending; ` +
        `run ${recovery(receipt)} again once Make's saved baseline is valid.`, 'DEPLOY_VERIFY_FAILED',
      { receiptPath: receipt.receiptPath });
    }
    await requireAdmin(receipt.repo, deps.gh);
    await tagAndFinish(ctx, receipt, deps.home, deps.progress);
    return result(receipt, `Pushed ${receipt.tag.name}: Make version ${receipt.makeAfter.versionNumber ?? short(receipt.makeAfter.versionGitSha)} matched main ` +
      `${short(receipt.mainCommit)} when it was saved, but Make has changed since: ${problems.join('; ')}.`);
  }
  if (problems.length) {
    const saved = state?.savedVersion === receipt.makeAfter.versionGitSha;
    if (saved && status.treeSource === 'saved-version') receipt.makeAfter.tree = status.makeTree;
    stop(receipt, null, 'saved-drift', `Verification after a fresh reload failed: ${problems.join('; ')}.` +
      (saved ? ` The next dry run plans from this version.`
        : ` Make has moved past version ${receipt.makeAfter.versionNumber ?? short(receipt.makeAfter.versionGitSha)}; the next dry run checks Make against the last deploy tag.`),
      'DEPLOY_VERIFY_FAILED');
  }
  receipt.makeAfter.tree = status.makeTree;
  receipt.verification = 'saved-clean-tree-matched, fresh-sandbox-verified';
  saveReceipt(receipt);
  if (!receipt.tag.pushed) {
    await requireAdmin(receipt.repo, deps.gh);
    await tagAndFinish(ctx, receipt, deps.home, deps.progress);
  }
  deps.progress('verified');
  return result(receipt, `Verified after a fresh reload: Make version ${receipt.makeAfter.versionNumber ?? short(receipt.makeAfter.versionGitSha)} holds main ` +
    `${short(receipt.mainCommit)}, tagged ${receipt.tag.name}.`);
}
