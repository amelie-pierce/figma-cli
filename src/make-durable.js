import { differingPaths, RELOAD_TAB } from './make-project.js';

// Serialized into the selected Make page. Only Make's own client VFS and
// createVersion are called; no service endpoint or page-global credential is used.
export async function makeDurablePageAction(action) {
  const scan = () => {
    let root;
    for (const element of document.querySelectorAll('*')) {
      const key = Object.keys(element).find(name => name.startsWith('__reactFiber$'));
      if (!key) continue;
      root = element[key];
      while (root.return) root = root.return;
      break;
    }
    if (!root) throw new Error('Make React state is unavailable.');
    const fibers = [root];
    const vfsSet = new Set();
    const sandboxSet = new Set();
    const threads = new Set();
    const pendingStates = [];
    let count = 0;
    while (fibers.length) {
      if (count++ >= 100000) throw new Error('Make state scan exceeded its bound.');
      const fiber = fibers.pop();
      const props = fiber?.memoizedProps;
      const holder = props && Object.hasOwn(props, 'codeFileChanges') ? props
        : props?.codeFileChanges == null && props?.value?.codeFileChanges ? props.value : null;
      if (holder) {
        const changes = holder.codeFileChanges;
        const paths = Array.isArray(changes?.changedFiles) && changes.changedFiles.every(item => typeof item?.path === 'string')
          ? changes.changedFiles.map(item => item.path).sort() : null;
        pendingStates.push({ git: changes?.isGitSourceOfTruth === true, baseline: changes?.baselineMakeVersionGitSha,
          hasBaseline: changes?.hasBaseline === true, loading: changes?.isLoading === true, error: !!changes?.error, paths });
      }
      if (typeof props?.vfs?.writeFile === 'function' && typeof props.vfs.deleteFile === 'function') vfsSet.add(props.vfs);
      // Make's workspace client, which owns createVersion: props.state.sandbox in
      // earlier Make, props.workload in current Make. Nested wrappers that only
      // delegate to it are not collected; every holder still must be one object.
      for (const client of [props?.state?.sandbox, props?.workload]) {
        if (typeof client?.createVersion === 'function') sandboxSet.add(client);
      }
      const threadId = props?.chatController?.chatSdkState?.threadId;
      if (typeof threadId === 'string' && threadId) threads.add(threadId);
      if (fiber?.sibling) fibers.push(fiber.sibling);
      if (fiber?.child) fibers.push(fiber.child);
    }
    return { vfsSet, sandboxSet, threads, pendingStates };
  };
  const protectedSave = action.type === 'save' && !!action.protectedFiles?.length;
  let page;
  try { page = scan(); }
  catch (error) {
    if (protectedSave) return { refused: 'Make page state is unavailable before createVersion.' };
    throw error;
  }
  if (action.type === 'save' && action.protectedFiles?.length && page.vfsSet.size !== 1) {
    return { refused: `Make could not read back ${JSON.stringify(action.protectedFiles[0].path)} before createVersion.` };
  }
  if (action.type !== 'save' && page.vfsSet.size !== 1) throw new Error('Make client VFS is absent or ambiguous.');
  const vfs = [...page.vfsSet][0];
  // Current Make exposes async fetchEntry; a cache-only lookup cannot prove
  // absence. Keep the old lookup for clients that predate this API. Do not
  // fall back after a fetch failure, which could hide an unreadable file.
  const readContent = async path => {
    let entry;
    if (typeof vfs.fetchEntry === 'function') entry = await vfs.fetchEntry(path);
    else if (typeof vfs.getFileEntryByPath === 'function') entry = await vfs.getFileEntryByPath(path);
    else throw new Error('Make client VFS file lookup is unsupported.');
    if (entry == null) return null;
    // fetchEntry also returns directories. Neither those nor binary/unknown
    // entries may be treated as absent or passed to a text write/delete guard.
    const content = await entry.asyncContents;
    if (typeof content !== 'string') throw new Error(`Make client VFS entry is not a text file: ${path}`);
    return content;
  };
  if (action.type === 'save') {
    if (action.protectedFiles?.length) {
      const checked = await Promise.all(action.protectedFiles.map(async ({ path, expectedContent }) => {
        try { return { path, expectedContent, current: await readContent(`/${path}`) }; }
        catch { return { path, unreadable: true }; }
      }));
      for (const { path, expectedContent, current, unreadable } of checked) {
        if (unreadable) return { refused: `Make could not read back ${JSON.stringify(path)} before createVersion.` };
        if (current !== expectedContent) return { refused: `Make client VFS content changed at ${JSON.stringify(path)} before createVersion.` };
      }
      try { page = scan(); }
      catch { return { refused: 'Make page state is unavailable before createVersion.' }; }
      if (page.vfsSet.size !== 1 || !page.vfsSet.has(vfs)) {
        return { refused: `Make client VFS changed before createVersion.` };
      }
    }
    const { pendingStates, sandboxSet, threads } = page;
    const unique = [...new Set(pendingStates.map(state => JSON.stringify(state)))];
    const current = pendingStates[0];
    // Without a baseline Make lists no pending files; the caller compared the
    // working copy with the sandbox HEAD instead.
    const expected = action.overrideMake
      ? current?.baseline === action.overrideMake.savedVersion &&
        (current?.hasBaseline && !current.error || !current?.hasBaseline && current.error) &&
        Array.isArray(current.paths) && JSON.stringify(current.paths) === JSON.stringify([...action.expectedPaths].sort())
      : action.firstVersion
      ? !current?.hasBaseline && current?.baseline == null && Array.isArray(current?.paths) && current.paths.length === 0
      : current?.hasBaseline && current.baseline === action.expectedGitSha && Array.isArray(current.paths) &&
        JSON.stringify(current.paths) === JSON.stringify([...action.expectedPaths].sort());
    if (unique.length !== 1 || !current?.git || current.loading || (current.error && !action.overrideMake) || !expected) {
      return { refused: 'Make version or pending file set changed before createVersion.' };
    }
    if (sandboxSet.size !== 1 || threads.size !== 1) {
      if (protectedSave) return { refused: 'Make version function or thread is absent or ambiguous.' };
      throw new Error('Make version function or thread is absent or ambiguous.');
    }
    const [threadId] = threads;
    const version = await [...sandboxSet][0].createVersion({ threadId, title: action.title });
    return { threadId, id: version?.id, versionNumber: version?.versionNumber, gitSha: version?.gitSha };
  }
  const path = `/${action.path}`;
  if (action.type === 'read') {
    const content = await readContent(path);
    return { exists: content !== null, content };
  }
  if (action.type === 'write') {
    const current = await readContent(path);
    if (current !== action.expectedContent) return { refused: 'Make client VFS content changed before write.' };
    await vfs.writeFile(path, action.content);
    return { accepted: true };
  }
  if (action.type === 'delete') {
    const current = await readContent(path);
    if (current !== action.expectedContent) return { refused: 'Make client VFS content changed before delete.' };
    await vfs.deleteFile(path);
    return { accepted: true };
  }
  throw new Error('Unknown Make durable action.');
}

// firstVersion accepts only a git-mode file that has never been saved, the
// state --first-version works on; it refuses a file that has a baseline.
export function requireGitMode(state, { firstVersion = false, overrideMake } = {}) {
  if (!state) throw new Error(`Make saving mode is unavailable; durable operation refused. ${RELOAD_TAB}`);
  if (state.mode !== 'git') throw new Error('Snapshot-mode Make files are unsupported by durable writes; use the Save card workflow.');
  if (firstVersion) {
    if (state.hasBaseline || state.savedVersion != null) {
      throw new Error('Make file already has a saved version; --first-version refused. Run the command without it.');
    }
    if (state.isLoading || state.error || !Array.isArray(state.pendingPaths) || state.pendingPaths.length) {
      throw new Error('Make no-baseline state is unverified; first-version operation refused.');
    }
    return state;
  }
  if (overrideMake) {
    if (!/^[a-f0-9]{40}$/.test(overrideMake.savedVersion || '') ||
        state.savedVersion !== overrideMake.savedVersion || state.isLoading ||
        !Array.isArray(state.pendingPaths) ||
        !(state.hasBaseline && !state.error || !state.hasBaseline && state.error)) {
      throw new Error('Pinned Make pointer or tracker state changed; override operation refused.');
    }
    return state;
  }
  if (!state.hasBaseline || !/^[a-f0-9]{40}$/.test(state.savedVersion || '') || state.isLoading || state.error || !Array.isArray(state.pendingPaths)) {
    const hint = !state.hasBaseline && state.savedVersion == null && !state.isLoading && !state.error
      ? ' This file has no saved version; pass --first-version to write and save its first one.' : '';
    throw new Error(`Make git baseline or pending state is unverified; durable operation refused.${hint}`);
  }
  return state;
}

// Make lists no pending files before its first version. Earlier sandboxes
// committed writes; checkpoint sandboxes keep HEAD at sourceCommit. In either
// case HEAD after the write is no saved base. The pending set is the difference
// between a caller-named earlier sandbox commit and the working copy. It must
// equal the expected paths exactly; unlisted root paths get no exception here.
// A deploy compares content only (contentOnly): listing exposes no file mode,
// and the plan's expected set ignores modes too. skip drops paths the working
// copy cannot show (see make-unread.js).
export function requireFirstVersionPending(sinceFlat, working, expectedPaths, { contentOnly = false, skip = () => false } = {}) {
  const actual = (contentOnly
    ? [...new Set([...sinceFlat.keys(), ...working.keys()])].filter(path => sinceFlat.get(path)?.blob !== working.get(path)?.blob).sort()
    : differingPaths(sinceFlat, working)).filter(path => !skip(path));
  const expected = [...new Set(expectedPaths)].sort();
  if (expected.length !== expectedPaths.length || JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Make working copy differs from the --since commit in unrelated or missing paths; expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}.`);
  }
  return actual;
}

// Root lockfiles Make's client hides from its rendered file tree (and from
// changedFiles), like dotfiles. Their write read-back is proven by client VFS
// and sandbox agreement instead; a deploy of pnpm-lock.yaml found the tree
// never shows it (scratch, 2026-10-15).
export const TREE_HIDDEN_ROOT_FILES = Object.freeze(['pnpm-lock.yaml', 'package-lock.json']);

// Root paths Make's client hides from codeFileChanges.changedFiles, although
// createVersion still commits them. Only paths whose persistence was proven by
// a saved version and a fresh-sandbox reload belong here; see the vault note
// _vaults/figma-cli/wiki/make/persistence.md.
export const UNLISTED_PERSISTED_PATHS = Object.freeze(['AGENTS.md', 'CLAUDE.md']);

// Every pending path must be expected. Every expected path must be pending,
// except an allowlisted unlisted path, which save-version verifies by reading
// it back after the save instead.
export function requireExactPending(state, expectedPaths) {
  requireGitMode(state);
  const actual = [...state.pendingPaths].sort();
  const expected = [...new Set(expectedPaths)].sort();
  const unlisted = expected.filter(path => UNLISTED_PERSISTED_PATHS.includes(path) && !actual.includes(path));
  const listed = expected.filter(path => !unlisted.includes(path));
  if (expected.length !== expectedPaths.length || JSON.stringify(actual) !== JSON.stringify(listed)) {
    throw new Error(`Make has unrelated or missing pending changes; expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}.`);
  }
  return { listed: actual, unlisted };
}
