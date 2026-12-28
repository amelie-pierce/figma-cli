import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acquireDeployLock, readDeployLease, releaseDeployLock, startDeployHeartbeat } from './make-deploy-lock.js';
import { unsavedPaths } from './make-unsaved.js';

// Make offers new comments only while its newest version also has an entry in
// the Make chat. Make's own save writes both; createVersion alone writes only
// the version, and comments then stay off for everyone in the file. This module
// adds the entry, always through Make's own manual-save function, and reports
// it apart from the save: present, missing or unknown.

export const COMMENT_CODES = Object.freeze(['MAKE_SAVE_LOCKED', 'MAKE_COMMENTS_UNKNOWN', 'MAKE_COMMENTS_UNRESOLVED', 'MAKE_COMMENTS_UNSAVED', 'MAKE_COMMENTS_NOT_ADDED']);

const READ_BACK_MS = 15000;
const SHA = /^[a-f0-9]{40}$/;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const coded = (message, code) => Object.assign(new Error(message), { code });

// Serialized into the exact Make page. Actions:
//   read     the open chat thread, Make's version list (which does not depend on
//            the chat), the typed chat entries of one version, the signed-in user
//   changes  Make's own changed-file list with line counts against a commit
//   append   one call of Make's manual-save function for an existing version
// Only the user's id and name are taken from the page's user record.
export async function commentEntryPageAction(action) {
  const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
  const text = value => (typeof value === 'string' && value ? value : null);
  const scan = () => {
    let root;
    for (const element of document.querySelectorAll('*')) {
      const key = Object.keys(element).find(name => name.startsWith('__reactFiber$'));
      if (!key) continue;
      root = element[key];
      while (root.return) root = root.return;
      root = root.stateNode?.current ?? root;
      break;
    }
    if (!root) return { problem: 'Make React state is unavailable' };
    const chats = new Set(), kinds = new Set(), histories = new Set(), workloads = new Set(), lists = new Set(), baselines = new Set();
    let busy = false;
    let count = 0;
    const fibers = [root];
    while (fibers.length) {
      if (count++ >= 100000) return { problem: 'the Make state scan exceeded its bound' };
      const fiber = fibers.pop();
      const props = fiber?.memoizedProps;
      if (props && typeof props === 'object') {
        if (typeof props.chatController?.getMessages === 'function' && text(props.chatController.chatSdkState?.threadId)) {
          chats.add(props.chatController);
          if (text(props.featureType)) kinds.add(props.featureType);
        }
        if (Array.isArray(props.messagesForVersionHistory)) histories.add(props.messagesForVersionHistory);
        if (props.generationInProgress === true) busy = true;
        const changes = props.codeFileChanges ?? props.value?.codeFileChanges;
        if (changes) baselines.add(changes.isGitSourceOfTruth === true ? changes.baselineMakeVersionGitSha ?? null : 'not-git');
        for (const client of [props.state?.sandbox, props.workload]) {
          if (typeof client?.createVersion === 'function') workloads.add(client);
        }
      }
      // Make keeps its version list as a memoized hook value, not as a prop.
      for (let hook = fiber?.memoizedState, n = 0; hook && typeof hook === 'object' && 'next' in hook && n < 500; hook = hook.next, n++) {
        const value = Array.isArray(hook.memoizedState) ? hook.memoizedState[0] : null;
        if (value?.loading?.isLoaded === true && Array.isArray(value.recentVersions) && Array.isArray(value.favoritedVersions)) lists.add(value);
      }
      if (fiber?.sibling) fibers.push(fiber.sibling);
      if (fiber?.child) fibers.push(fiber.child);
    }
    return { chats: [...chats], kinds: [...kinds], histories: [...histories], workloads: [...workloads], lists: [...lists], baselines: [...baselines], busy };
  };
  const user = () => {
    const data = window.INITIAL_OPTIONS?.user_data;
    return text(data?.id) ? { id: data.id, name: text(data.name) ?? text(data.handle) } : null;
  };
  // The newest version by creation time, as Make itself picks it, and the one before it.
  const newestOf = lists => {
    const byId = new Map();
    for (const item of lists.flatMap(list => [...list.recentVersions, ...list.favoritedVersions])) {
      const version = { versionId: text(item?.id), versionNumber: item?.versionNumber, gitSha: text(item?.gitSha), threadId: text(item?.chatThreadId),
        title: text(item?.title), createdAt: new Date(item?.createdAt).getTime() };
      if (!version.versionId || !Number.isSafeInteger(version.versionNumber) || !Number.isFinite(version.createdAt)) return { problem: "Make's version list is incomplete" };
      const known = byId.get(version.versionId);
      if (known && (known.versionNumber !== version.versionNumber || known.gitSha !== version.gitSha)) return { problem: "Make's version lists disagree" };
      byId.set(version.versionId, version);
    }
    const [newest = null, previous = null] = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
    if (newest && previous && newest.createdAt === previous.createdAt) return { problem: 'two Make versions share the newest creation time' };
    if (newest && (!sha(newest.gitSha) || !newest.threadId)) return { problem: "Make's newest version has no git commit or chat thread" };
    return { newest, previous };
  };
  const summary = (state, versionId) => {
    if (state.problem) return state;
    if (state.chats.length !== 1) return { problem: state.chats.length ? 'more than one Make chat is open' : 'no Make chat is loaded in this tab' };
    if (state.histories.length !== 1) return { problem: 'the Make chat history is absent or ambiguous' };
    if (!state.lists.length) return { problem: "Make's version list is not loaded" };
    const { problem, newest, previous } = newestOf(state.lists);
    if (problem) return { problem };
    const [chat] = state.chats;
    const wanted = versionId ?? newest?.versionId;
    const messages = chat.getMessages();
    const entries = [];
    for (const turn of state.histories[0]) {
      const version = turn?.makeVersion ?? turn?.messagesMetadata?.makeVersion;
      if (!version || version.id !== wanted) continue;
      entries.push({ versionId: version.id, versionNumber: version.versionNumber, gitSha: version.gitSha ?? null,
        kind: turn.makeVersion ? 'manual' : 'chat', authorId: text(messages.find(message => message?.id === turn.id)?.userId) });
    }
    return { threadId: chat.chatSdkState.threadId, newest, previous, entries, actor: user(), busy: state.busy,
      baseline: state.baselines.length === 1 ? state.baselines[0] : null,
      complete: chat.pagination?.hasMore !== true && chat.pagination?.isLoading !== true };
  };

  if (action.type === 'read') {
    let result = summary(scan(), action.versionId);
    // A long chat loads in pages. Absence is proven only once every page is here.
    for (const until = Date.now() + (action.loadMs ?? 0); !result.problem && !result.entries.length && !result.complete && Date.now() < until;) {
      const pages = scan().chats?.[0]?.pagination;
      if (pages?.hasMore === true && pages.isLoading !== true) pages.loadNextPage?.();
      await new Promise(resolve => setTimeout(resolve, 200));
      result = summary(scan(), action.versionId);
    }
    return result;
  }

  if (action.type === 'changes') {
    const { workloads = [] } = scan();
    if (workloads.length !== 1 || typeof workloads[0].getChangesSinceMakeVersion !== 'function') return null;
    const changes = await workloads[0].getChangesSinceMakeVersion({ baseGitSha: action.baseGitSha });
    if (!Array.isArray(changes?.changedFiles)) return null;
    return changes.changedFiles.map(({ path, addedLines, removedLines, isBinaryFile }) => ({ path, addedLines, removedLines, isBinaryFile }));
  }

  if (action.type === 'append') {
    const { target } = action;
    const refuse = reason => ({ status: 'refused', reason });
    const state = scan();
    const before = summary(state, target.versionId);
    if (before.problem) return refuse(before.problem);
    if (before.entries.length) return refuse('the entry is already there');
    if (before.busy) return refuse('a Make AI turn is running');
    if (!before.actor || before.actor.id !== action.actorId) return refuse('the signed-in Figma user is unknown or changed');
    if (before.threadId !== target.threadId || before.baseline !== target.gitSha || before.newest?.threadId !== target.threadId ||
        ['versionId', 'versionNumber', 'gitSha'].some(field => before.newest?.[field] !== target[field])) {
      return refuse('Make has moved on from this version or chat');
    }
    if (state.kinds.length !== 1 || !state.chats[0].chatMessagesNode) return refuse('the Make chat has no single feature type or message node');
    if (!state.chats[0].getMessages().length) return refuse('the Make chat is empty');

    // Make's manual save has no public name. Its module number and export name
    // change between Figma builds, so it is found by its wiring and its own
    // error text, and it must be the one async function taking one options
    // object with the fields below. Anything else means: no entry, no guess.
    const loader = window.rspackChunk_figma_web_bundler;
    let require;
    if (Array.isArray(loader)) loader.push([[`figma-cli-${Math.random()}`], {}, value => { require = value; }]);
    if (typeof require !== 'function' || !require.m) return refuse("unsupported Make build: its module loader was not found");
    const source = value => Function.prototype.toString.call(value);
    const wiring = ['buildManualEditSystemMessage:', 'commitAndAppendMessages:', 'getCurrentFileName:'];
    const shape = ['manual edit: created version missing', 'manual_edit', 'user', 'changedFiles', 'chatMessagesNode', 'chatController',
      'featureType', 'fileKey', 'isGitSourceOfTruth', 'createVersion', 'threadId'];
    const found = new Set();
    for (const id of Object.keys(require.m)) {
      const wired = source(require.m[id]);
      if (!wiring.every(part => wired.includes(part))) continue;
      for (const value of Object.values(require(id))) {
        if (typeof value === 'function' && value.constructor?.name === 'AsyncFunction' && value.length === 1 &&
            shape.every(part => source(value).includes(part))) found.add(value);
      }
    }
    if (found.size !== 1) return refuse(`unsupported Make build: ${found.size} functions match its manual save`);

    // It asks for a version and gets the saved one, never a new one.
    let calls = 0;
    let wrong = false;
    const createVersion = async request => {
      calls++;
      if (request?.threadId !== target.threadId) { wrong = true; throw new Error('Make asked for a version of another chat'); }
      return { id: target.versionId, versionNumber: target.versionNumber, gitSha: target.gitSha, title: target.title };
    };
    let message = null;
    try {
      await [...found][0]({ user: { id: before.actor.id }, changedFiles: action.changedFiles, chatMessagesNode: state.chats[0].chatMessagesNode,
        chatController: state.chats[0], featureType: state.kinds[0], fileKey: target.fileKey, vfs: null, isGitSourceOfTruth: true, createVersion });
    } catch (error) { message = String(error?.message ?? error).slice(0, 300); }
    // Make commits the entry only after it has its version.
    if (!calls || wrong) return refuse(message ?? "Make's manual save returned without recording anything");
    return { status: calls === 1 && !message ? 'returned' : 'uncertain', calls, ...(message ? { reason: message } : {}) };
  }
  throw new Error(`Unknown comment entry action ${action.type}`);
}

const same = (version, target) => version?.versionId === target.versionId && version.versionNumber === target.versionNumber && version.gitSha === target.gitSha;

// One page read against the exact version it is about.
export function judgeEntry(read, target) {
  const unknown = reason => ({ state: 'unknown', reason });
  if (!read || read.problem) return unknown(read?.problem ?? 'Make could not be read');
  if (read.threadId !== target.threadId) return unknown('another Make chat is open in this tab');
  if (!same(read.newest, target)) return unknown(`Make's newest version is ${read.newest?.versionNumber ?? 'none'}, not ${target.versionNumber}`);
  if (read.entries.some(entry => !same(entry, target))) return unknown('the chat entry names another version number or commit');
  if (read.entries.length) return { state: 'present', kind: read.entries[0].kind, authorId: read.entries[0].authorId };
  return read.complete ? { state: 'missing' } : unknown('the Make chat is not fully loaded');
}

const LIST_NOTE = {
  save: ". Its file list comes from the save itself and may be incomplete: the version before is no longer in Make's sandbox",
  none: ". It names no files: the version before is no longer in Make's sandbox",
};

export function describeCommentEntry(entry, fileKey) {
  const which = entry?.versionNumber ? `version ${entry.versionNumber}` : 'the newest version';
  const why = entry?.reason ? `: ${entry.reason}` : '';
  if (entry?.state === 'present') return `Comments: the Make chat has the entry for ${which}; commenting UI unverified (the entry was checked, not a click)${LIST_NOTE[entry.fileList] ?? ''}`;
  if (entry?.state === 'missing') return `Comments: OFF for new comments. The Make chat has no entry for ${which}${why}. ` +
    `Code and version are fine. Add only the entry with: figma-cli make comments repair --file ${fileKey}`;
  return `Comments: unknown for ${which}${why}. Check with: figma-cli make comments status --file ${fileKey}`;
}

// --- local records -----------------------------------------------------------

// One writer per file on this computer. A deploy already holds its own lease,
// so saves and repairs share a second one. It cannot see other computers.
export const saveLockKey = fileKey => `save:${fileKey}`;

async function withSaveLock(fileKey, home, run) {
  let lock;
  try { lock = acquireDeployLock(saveLockKey(fileKey), { home, clearStale: true }); }
  catch (error) {
    if (error.code !== 'DEPLOY_WRITER_LOCKED') throw error;
    throw coded('Another figma-cli save or comments repair is running for this Make file on this computer. Wait for it to finish; nothing was saved.', 'MAKE_SAVE_LOCKED');
  }
  let stop;
  try {
    stop = await startDeployHeartbeat(lock);
    return await run(() => stop.assert());
  } finally {
    await stop?.();
    releaseDeployLock(lock);
  }
}

const attemptPath = (fileKey, home) => join(home, '.figma-cli', 'comment-entries', `${createHash('sha256').update(fileKey).digest('hex')}.json`);

// The last attempt to add an entry. It is written before Make is called, so an
// attempt whose answer never came is known and is not repeated by itself.
export function readAttempt(fileKey, home = homedir()) {
  let raw;
  try { raw = readFileSync(attemptPath(fileKey, home), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const attempt = JSON.parse(raw);
  if (attempt?.fileKey !== fileKey || typeof attempt.versionId !== 'string') throw new Error('The local comment entry record is unreadable.');
  return attempt;
}
export function writeAttempt(attempt, home = homedir()) {
  const path = attemptPath(attempt.fileKey, home);
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, `${JSON.stringify(attempt, null, 2)}\n`, { mode: 0o600, flag: 'wx' }); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}

// --- the entry ----------------------------------------------------------------

const onPage = (client, action, bytes = 0) => client._operation(deadline =>
  client._evaluate(`(${commentEntryPageAction.toString()})(${JSON.stringify(action)})`, deadline, { bytes }));

async function readState(client, target) {
  let read;
  try { read = await onPage(client, { type: 'read', versionId: target.versionId, loadMs: Math.min(10000, client.timeoutMs / 2) }); }
  catch (error) { return { state: 'unknown', reason: error.message }; }
  return { ...judgeEntry(read, target), read };
}

async function settle(client, target, wanted, ms = READ_BACK_MS) {
  const until = Date.now() + Math.min(ms, client.timeoutMs);
  for (;;) {
    const now = await readState(client, target);
    if (wanted(now) || Date.now() >= until) return now;
    await sleep(250);
  }
}

// The files a version really changed, from the two saved trees, with Make's own
// line counts. A count Make does not give is left out: Make treats it as optional.
export function entryFiles(paths, counted, { trusted = () => true } = {}) {
  const lines = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const byPath = new Map((counted ?? []).map(item => [String(item.path).replace(/^\//, ''), item]));
  return [...paths].sort().map(path => {
    const item = trusted(path) ? byPath.get(path) : null;
    const [addedLines, removedLines] = [lines(item?.addedLines), lines(item?.removedLines)];
    return { path, ...(addedLines === null || removedLines === null ? {} : { addedLines, removedLines }), ...(item?.isBinaryFile === true ? { isBinaryFile: true } : {}) };
  });
}

// The changed files of a version and where that list comes from:
//   versions  the two saved trees
//   save      the paths a checked save compared; may be incomplete, so no counts
//   none      nothing reliable is left, and the entry names no files
// After a sandbox restart Make can lack the version before, and only that exact
// error leads to a fallback. The newest tree is read first, so it is proven.
async function changedFiles(client, { base, commit, compared, trusted }) {
  let paths;
  try {
    const [after, before = new Map()] = await client._flatTrees(base ? [commit, base] : [commit]);
    paths = [...new Set([...before.keys(), ...after.keys()])]
      .filter(path => before.get(path)?.blob !== after.get(path)?.blob || before.get(path)?.mode !== after.get(path)?.mode);
  } catch (error) {
    if (!base || base === commit || error.message !== `Make sandbox git object ${base} is missing.`) throw error;
    return { files: entryFiles(compared ?? []), fileList: compared ? 'save' : 'none' };
  }
  let counted = null;
  if (base) { try { counted = await onPage(client, { type: 'changes', baseGitSha: base }, Infinity); } catch { /* counts stay out */ } }
  return { files: entryFiles(paths, counted, { trusted }), fileList: 'versions' };
}

// Add the entry of one exact version and read it back. Never throws: the save
// it belongs to is already good.
async function addEntry(client, target, change, { home, assertLease }) {
  const about = { versionId: target.versionId, versionNumber: target.versionNumber, gitSha: target.gitSha };
  let fileList;
  const done = ({ state, reason, kind, authorId }) => ({ state, ...about, ...(reason ? { reason } : {}), ...(kind ? { kind } : {}), ...(authorId ? { authorId } : {}),
    ...(state === 'present' && fileList ? { fileList } : {}) });
  try {
    const before = await settle(client, target, now => now.state !== 'unknown');
    if (before.state !== 'missing') return done(before);
    const missing = reason => done({ state: 'missing', reason });
    if (!before.read.actor) return missing('the signed-in Figma user could not be read');
    if (before.read.busy) return missing('a Make AI turn is running');
    let files;
    try { ({ files, fileList } = await changedFiles(client, change)); }
    catch (error) { return missing(`the changed files of this version could not be read: ${error.message}`); }
    const attempt = { schema: 'figma-cli/comment-entry@1', fileKey: target.fileKey, threadId: target.threadId, ...about,
      actorId: before.read.actor.id, at: new Date().toISOString() };
    const record = state => writeAttempt({ ...attempt, state }, home);
    try { assertLease(); record('attempted'); }
    catch (error) { return missing(`the local attempt record could not be written: ${error.message}`); }
    let reply;
    try { reply = await onPage(client, { type: 'append', target, actorId: attempt.actorId, changedFiles: files }); }
    catch (error) { reply = { status: 'uncertain', reason: error.message }; }
    if (reply?.status === 'refused') { record('refused'); return missing(reply.reason); }
    const after = await settle(client, target, now => now.state === 'present');
    record(after.state === 'present' ? 'present' : 'unresolved');
    if (after.state === 'present') return done(after);
    const why = after.state === 'missing' ? 'the entry did not appear' : after.reason;
    return done({ state: 'unknown', reason: `Make was asked to add the entry, but it could not be confirmed (${reply?.reason ?? why})` });
  } catch (error) { return done({ state: 'unknown', reason: error.message }); }
}

// Every figma-cli save goes through here: the save first, with all its own
// checks and errors, then the entry of exactly that version.
export function saveWithEntry(client, save) {
  const { home } = client;
  return withSaveLock(client.fileKey, home, async assertLease => {
    let saved;
    try { saved = await save(); }
    catch (error) {
      if (error.version) delete error.version.threadId;
      if (error.version) error.version.commentEntry = { state: 'unknown', versionId: error.version.versionId, versionNumber: error.version.versionNumber,
        gitSha: error.version.gitSha, reason: 'the save was not verified, so no entry was added' };
      throw error;
    }
    const { threadId, compared, ...version } = saved;
    const target = { fileKey: client.fileKey, threadId, versionId: version.versionId, versionNumber: version.versionNumber, gitSha: version.gitSha, title: version.title };
    version.commentEntry = threadId ? await addEntry(client, target, { base: version.previousGitSha ?? version.since ?? null, commit: version.gitSha, compared }, { home, assertLease })
      : { state: 'unknown', versionId: version.versionId, versionNumber: version.versionNumber, gitSha: version.gitSha, reason: 'the save did not report its chat' };
    if (version.commentEntry.state !== 'present' || version.commentEntry.fileList === 'none') client.warn(`Saved version ${version.versionNumber}. ${describeCommentEntry(version.commentEntry, client.fileKey)}`);
    return version;
  });
}

// Read only: does Make's newest version have its entry? Just after a reload the
// chat and the version list need a moment, so an unreadable page is read again.
export async function commentEntryStatus(client, { waitMs = 10000 } = {}) {
  let read;
  const until = Date.now() + Math.min(waitMs, client.timeoutMs);
  for (;;) {
    try { read = await onPage(client, { type: 'read', loadMs: Math.min(waitMs, client.timeoutMs / 2) }); }
    catch (error) { read = { problem: error.message }; }
    if ((!read?.problem && read?.newest) || Date.now() >= until) break;
    await sleep(250);
  }
  if (read?.problem || !read?.newest) return { state: 'unknown', reason: read?.problem ?? 'Make has no saved version' };
  const { newest } = read;
  const target = { fileKey: client.fileKey, threadId: newest.threadId, versionId: newest.versionId, versionNumber: newest.versionNumber, gitSha: newest.gitSha, title: newest.title };
  const { state, reason, kind, authorId } = judgeEntry(read, target);
  const entry = { state, versionId: target.versionId, versionNumber: target.versionNumber, gitSha: target.gitSha,
    ...(reason ? { reason } : {}), ...(kind ? { kind } : {}), ...(authorId ? { authorId } : {}) };
  Object.defineProperty(entry, 'context', { value: { target, read } });
  return entry;
}

// The entry for a version that is already saved. No code changes and no version
// is made; without `apply` nothing is written at all.
export async function repairCommentEntry(client, { apply = false, retryUnresolved = false } = {}) {
  const { fileKey, home } = client;
  const plan = async () => {
    let entry = await commentEntryStatus(client);
    const attempt = readAttempt(fileKey, home);
    const open = entry.state === 'missing' && attempt?.versionId === entry.versionId && ['attempted', 'unresolved'].includes(attempt.state);
    if (open && apply) {
      if (!retryUnresolved) {
        throw coded(`An earlier attempt to add the entry of version ${entry.versionNumber} (${attempt.at}) got no clear answer from Make, so it is not repeated by itself. ` +
          'If comments are still off later, run this again with --retry-unresolved: it reloads the Make tab first and adds the entry only if it is still missing.', 'MAKE_COMMENTS_UNRESOLVED');
      }
      // A reload drops what only the tab holds, so it needs proof that nothing is unsaved.
      const status = await client.projectStatus({ pendingContent: true });
      const { pendingPaths, isLoading, error } = status.persistence ?? {};
      const unsaved = Array.isArray(pendingPaths) && !isLoading && !error ? unsavedPaths(status) : null;
      if (!unsaved || unsaved.length) {
        throw coded(`Nothing was changed: this retry reloads the Make tab, and ${unsaved ? `it holds unsaved work (${unsaved.join(', ')})` : 'whether it holds unsaved work could not be read'}. ` +
          'Save or discard that work in Make first, then run this again.', 'MAKE_COMMENTS_UNSAVED');
      }
      await client.reloadPage();
      await settle(client, entry.context.target, now => now.state !== 'unknown');
      entry = await commentEntryStatus(client);
    }
    if (entry.state === 'unknown') throw coded(`Nothing was changed. ${describeCommentEntry(entry, fileKey)}`, 'MAKE_COMMENTS_UNKNOWN');
    return { entry, open };
  };
  const report = ({ entry, open }) => {
    const { read } = entry.context;
    return { fileKey, version: { number: entry.versionNumber, title: read.newest.title, gitSha: entry.gitSha }, commentEntry: entry,
      ...(entry.state === 'missing' ? { signedInAs: read.actor?.name ?? read.actor?.id ?? null } : {}), ...(open ? { earlierAttempt: 'unresolved' } : {}) };
  };
  const files = async ({ entry }) => {
    const { read } = entry.context;
    if (read.baseline !== entry.gitSha) throw coded(`Nothing was changed: Make's newest version ${entry.versionNumber} is not the version this tab has as saved. Reload the Make file and try again.`, 'MAKE_COMMENTS_UNKNOWN');
    if (read.previous && !SHA.test(read.previous.gitSha || '')) throw coded(`Nothing was changed: the version before ${entry.versionNumber} has no git commit, so its changed files are unknown.`, 'MAKE_COMMENTS_UNKNOWN');
    const status = await client.projectStatus();
    return { base: read.previous?.gitSha ?? null, commit: entry.gitSha,
      // Make counts lines against the working copy; an unsaved edit would count too.
      trusted: path => status.makeFlat?.get(path)?.blob === status.workingFlat?.get(path)?.blob };
  };
  if (!apply) {
    const planned = await plan();
    const result = { ...report(planned), applied: false };
    if (planned.entry.state === 'present') return { ...result, summary: describeCommentEntry(planned.entry, fileKey) };
    const { files: change, fileList } = await changedFiles(client, await files(planned));
    return { ...result, changedFiles: change, fileList, summary: `Dry run, nothing was written. --apply adds one chat entry for version ${planned.entry.versionNumber} ` +
      `(${fileList === 'none' ? "it names no files: the version before is no longer in Make's sandbox" : `${change.length} changed file(s)`}) under the name of the person signed in to this Figma window, ${result.signedInAs ?? 'unknown'}, who may not be the one who saved it. It changes no code and makes no version.` };
  }
  const deploy = readDeployLease(fileKey, { home });
  if (deploy.token && deploy.leaseUntil > Date.now()) throw coded('A make deploy is running for this file. Run the repair after it has finished.', 'MAKE_SAVE_LOCKED');
  return withSaveLock(fileKey, home, async assertLease => {
    const planned = await plan();
    if (planned.entry.state === 'present') return { ...report(planned), applied: false, summary: `Nothing to do. ${describeCommentEntry(planned.entry, fileKey)}` };
    const entry = await addEntry(client, planned.entry.context.target, await files(planned), { home, assertLease });
    const result = { ...report(planned), commentEntry: entry, applied: entry.state === 'present' };
    if (entry.state !== 'present') throw Object.assign(coded(describeCommentEntry(entry, fileKey), 'MAKE_COMMENTS_NOT_ADDED'), { commentEntry: entry });
    return { ...result, summary: `Added the chat entry for version ${entry.versionNumber}. ${describeCommentEntry(entry, fileKey)}` };
  });
}
