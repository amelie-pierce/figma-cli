import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, chmod, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { MakeTransport } from './make-transport.js';
import { listMakeFiles, selectMakeFile } from './make-tree.js';
import { watchMakeSave } from './make-save-observer.js';
import { validateImportFiles } from './make-import.js';
import { captureMakeFileSocket } from './make-rpc.js';
import { sessionOnly } from './make-session.js';
import { makeWorkspace, openMakeFilesTab } from './make-workspace.js';
import { makeUiSnapshot } from './make-ui.js';
import { makePersistenceState, makeVersionHistory } from './make-persistence.js';
import { compareVendor, digest, externalReceipt, sourcePath, vendorManifest, verifyGeneratedManifest } from './make-drift.js';
import { makeDurablePageAction, requireFirstVersionPending, requireGitMode, requireExactPending, TREE_HIDDEN_ROOT_FILES, UNLISTED_PERSISTED_PATHS } from './make-durable.js';
import { gitBlobSha, isIgnored, parseIgnore } from './git-tree.js';
import { isMakeManaged, lfsMatcher, PROJECT_EXCLUDES, PROJECT_MARKER, treeOf, workingFlat } from './make-project.js';
import { notInventoried } from './make-unread.js';
import { SandboxGit } from './sandbox-git.js';
import { classifyPending, contentPending, savedBaseline, savedCheckpointAdds, savedHead } from './make-checkpoint.js';
import { READ_CONCURRENCY, mapLimit } from './lib/map-limit.js';
import { MAX_BATCH_BYTES, MAX_BATCH_FILES, batchBarred } from './make-batch.js';
import { commentEntryStatus, repairCommentEntry, saveWithEntry } from './make-comment-entry.js';

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
// Make serves the live session preview from *.makeproxy-<x>.figma.site and the
// Browser tab's cached preview from <id>-figmacachedpreview.figma.site.
const PREVIEW_HOST = /(\.makeproxy-[a-z]+|-figmacachedpreview)\.figma\.site$/;
// Equal text once CRLF is read as LF; any other difference still differs.
const sameIgnoringLineEndings = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
const treeHidden = path => path.split('/').some(part => part.startsWith('.')) || TREE_HIDDEN_ROOT_FILES.includes(path);

// Make's listing shows no file modes, so workingFlat reads every changed file as
// 100644. Make keeps the mode of a file that already exists and gives 100644 to
// a new one (live saves, 2026-12-28). This is the tree of the same content with those modes.
const treeWithBaseModes = (flat, baseFlat) => treeOf(new Map([...flat].map(([path, entry]) =>
  [path, { ...entry, mode: baseFlat.get(path)?.mode ?? '100644' }])));

// The validated, normalised form of a batch's items; throws before anything is read or written.
function batchPlan(items) {
  if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_FILES) {
    throw new Error(`A Make batch holds 1–${MAX_BATCH_FILES} files.`);
  }
  const seen = new Set();
  let bytes = 0;
  const plan = items.map(item => {
    sourcePath(item.path);
    if (seen.has(item.path)) throw new Error(`Make batch lists ${item.path} twice.`);
    seen.add(item.path);
    if (batchBarred(item.path)) throw new Error(`Make batch never holds ${item.path}: dependency files and VENDOR.json are written one at a time.`);
    if (item.releaseAsset && !item.path.startsWith('public/atomicaui/')) {
      throw new Error('Three-view release verification is limited to public/atomicaui/.');
    }
    const del = item.delete === true;
    if (del ? item.content !== undefined : typeof item.content !== 'string') {
      throw new Error(del ? `Make batch delete of ${item.path} carries no content.` : 'Make durable write requires UTF-8 text.');
    }
    if (del ? !/^[a-fA-F0-9]{64}$/.test(item.expectedSha256 || '') : item.expectedSha256 != null && !/^[a-fA-F0-9]{64}$/.test(item.expectedSha256)) {
      throw new Error(del ? 'Make durable delete requires expected SHA-256.' : 'Invalid expected SHA-256.');
    }
    bytes += Buffer.byteLength(item.content ?? '');
    return { path: item.path, del, content: item.content ?? null, expectedSha256: item.expectedSha256?.toLowerCase() ?? null,
      releaseAsset: item.releaseAsset === true, hidden: treeHidden(item.path) };
  });
  if (plan.length > 1 && bytes > MAX_BATCH_BYTES) throw new Error(`A Make batch holds at most ${MAX_BATCH_BYTES} bytes of content.`);
  return plan;
}

// createVersion may have run: the caller must inspect, never retry the save.
function uncertainSave(message) {
  const error = new Error(message);
  error.createVersionCalled = true;
  return error;
}

// Make's pending state moved between the pre-check and the write, so nothing
// was written and the caller may retry once Make is idle again.
function pendingChanged(what) {
  const error = new Error(`Make version or pending files changed before the durable ${what}.`);
  error.code = 'MAKE_PENDING_CHANGED';
  return error;
}

function contentChanged() {
  const error = new Error('Make content or pending files changed while its pending list settled. Inspect state before retrying.');
  error.code = 'MAKE_CONTENT_CHANGED';
  return error;
}

function trackerChanged() {
  const error = new Error('Make version or unrelated pending files changed while settling the pending tracker. Inspect state before retrying.');
  // Unlike MAKE_PENDING_CHANGED, a mutation may already be confirmed. Deploy
  // must not treat this as a pre-write refusal and automatically replay it.
  error.code = 'MAKE_TRACKER_CHANGED';
  return error;
}

// Without the saved commit object, an override uses its recovered saved
// inventory ({ path, sha256 } or { path, blob }) as that saved content.
function savedMatches(item, sha, blob) {
  return item ? (item.blob ? item.blob === blob : item.sha256 === sha) : sha == null && blob == null;
}

// Planned paths that Make does not list as pending although the working copy
// holds exactly the planned bytes. Only the hash decides, never a backup or a
// recorded write outcome.
function contentVerifiedAbsent(status, verifiedContent) {
  if (!verifiedContent) return [];
  const pending = status.persistence?.pendingPaths ?? [];
  return [...verifiedContent].filter(([path, sha]) => typeof sha === 'string' && !pending.includes(path) &&
    status.workingSha256?.get(path) === sha).map(([path]) => path);
}

// A planned path Make lists as pending that this run's expected set lacks, when
// the caller names it as the receipt's one uncertain write and the working copy
// holds exactly its planned bytes. Only the hash decides.
function contentVerifiedListed(status, landedContent) {
  if (!landedContent) return [];
  const pending = status.persistence?.pendingPaths ?? [];
  return [...landedContent].filter(([path, sha]) => typeof sha === 'string' && pending.includes(path) &&
    status.workingSha256?.get(path) === sha).map(([path]) => path);
}

function listedPendingOf(status, overrideMake, plannedPaths = []) {
  const savedAdds = savedCheckpointAdds(status);
  const planned = new Set([...plannedPaths, ...savedAdds]);
  // A planned or saved checkpoint dot file below visible folders may be pending;
  // paths inside dot folders and root dot files remain excluded because Make may omit them.
  const listed = path => !treeHidden(path) || (planned.has(path) && path.includes('/') &&
    path.split('/').slice(0, -1).every(part => !part.startsWith('.')));
  if (status.treeSource === 'saved-version') {
    return [...new Set([...status.makeFlat.keys(), ...status.workingFlat.keys(), ...savedAdds])]
      .filter(path => listed(path) && (status.makeFlat.get(path)?.blob !== status.workingFlat.get(path)?.blob || savedAdds.has(path)));
  }
  if (!overrideMake?.savedFiles || !status.persistence.hasBaseline) return null;
  const saved = new Map(overrideMake.savedFiles.map(item => [item.path, item]));
  return [...new Set([...saved.keys(), ...status.workingFlat.keys()])].filter(path => listed(path) &&
    !savedMatches(saved.get(path), status.workingSha256.get(path), status.workingFlat.get(path)?.blob));
}

// Only a pending-only transition can invalidate a read for tracker latency.
// A retry discards the entire inventory; it never accepts mixed snapshots.
function inventoryChanged(message, before, after) {
  const error = new Error(message);
  const identity = state => state && JSON.stringify({ ...state, pendingPaths: null, pendingCount: null });
  if (before?.mode === 'git' && before.hasBaseline && after && before.pendingCount === before.pendingPaths?.length && after.pendingCount === after.pendingPaths?.length &&
      identity(before) === identity(after) && !after.isLoading && !after.error) {
    error.trackerTransition = { before, after };
  }
  return error;
}

function saveRequest(title, expectedPaths) {
  if (typeof title !== 'string' || !title.trim() || title.length > 160) throw new Error('Make version title must be 1–160 characters.');
  if (!Array.isArray(expectedPaths) || !expectedPaths.length || expectedPaths.length > 1000) throw new Error('Provide the exact expected changed-file set.');
  expectedPaths.forEach(sourcePath);
}
// A busy Make renderer can take much longer than the transport's 5 s default
// to answer even a small durable write. Preserve the per-KiB allowance.
const payloadTimeout = (bytes, baseMs = 5000) => baseMs + Math.ceil(bytes / 1024) * 100;
// How long one filesystem request may wait for Make's reply: the
// operation's remaining time, less a second so the request reports its own
// timeout before the CDP call does. A short budget keeps it all.
export const bridgeRequestTimeout = remaining => Math.max(Math.min(5000, remaining), remaining - 1000);
// A timeout on a read-only command: name the longer --timeout when there is
// one, otherwise say what makes it likely. Reads only: a write that timed out
// has an unknown outcome and must never be simply re-run.
export function timeoutHint(error, timeoutMs) {
  if (!/timed out/i.test(error?.message || '') || /--timeout/.test(error.message)) return error;
  error.message += timeoutMs < 120000
    ? ` Large projects can need longer: run it again with --timeout 120000.`
    : ' This was already the longest --timeout (120000). Make\'s file system may be busy: wait a minute and run it once more; very large source files make this more likely.';
  return error;
}

// How long `make read` waits for a selected file's source editor when the
// filesystem bridge is unavailable, before it reports MAKE_NO_EDITOR.
const EDITOR_WAIT_MS = 3000;

// Serialized into the Make page, with no dependency on private application stores.
function makeEditorAction(action, workspace) {
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  let contentRoot = document;
  const allVisible = (selector) => [...contentRoot.querySelectorAll(selector)].filter(visible);
  const busy = allVisible('button[aria-label="Stop"], [data-testid="code-chat-send-button"]')
    .some((button) => button.getAttribute('aria-label') === 'Stop' || button.innerText?.trim() === 'Stop');
  const offline = /Some changes won[’']t be synced/i.test(document.body?.innerText || '');
  const context = workspace(action.type);
  contentRoot = context.root;
  const editors = allVisible('.cm-content');
  const selected = allVisible('[data-testid="code-file-item"][aria-current="page"]');
  const trees = allVisible('[data-testid="virtualized-file-tree-container"][role="tree"]');
  const ready = context.ready && trees.length === 1;
  // The Files workspace names the mounted editor's full path; the legacy layout names only its leaf.
  const editorPath = () => {
    if (context.mode !== 'files-workspace' || editors.length !== 1) return null;
    const crumbs = allVisible('[data-testid="files-workspace-header"] nav[aria-label="File path"]');
    const leaves = allVisible('[data-testid="files-workspace-selected-file"]');
    const parts = crumbs.length === 1 ? [...crumbs[0].children].filter(visible).filter(element => element.textContent?.trim()) : [];
    if (leaves.length !== 1 || parts.length < 2 || parts.at(-1) !== leaves[0]) return null;
    return parts.slice(1).map(element => element.textContent.trim()).join('/');
  };
  const summary = {
    url: location.href, title: document.title, codeReady: ready, workspaceMode: context.mode, editorCount: editors.length,
    readOnly: editors.length === 1 ? editors[0].cmView?.view?.state?.readOnly !== false : null,
    busy, offline,
    ...(context.needsFilesTab ? { needsFilesTab: true } : {}),
    selectedName: selected.length === 1 ? selected[0].closest('[role="treeitem"]')?.getAttribute('aria-label') : null,
    editorPath: editorPath(),
  };
  if (action.type === 'ensure-code' || action.type === 'inspect') return summary;
  // Reads the editor already mounted for `path` without selecting anything.
  if (action.type === 'read-mounted') {
    const view = editors.length === 1 ? editors[0].cmView?.view : null;
    if (!ready || summary.editorPath !== action.path || typeof view?.state?.doc?.toString !== 'function') {
      throw new Error('Make editor is not mounted for the requested path.');
    }
    return { content: view.state.doc.toString() };
  }
  // Source writes go through the filesystem bridge, never the editor.
  if (!['read', 'diagnostics'].includes(action.type)) throw new Error('Unknown Make editor action.');
  if (!ready) throw new Error('Make Code editor is not ready.');
  if (busy) throw new Error('Make is generating changes; wait until generation finishes.');
  if (offline) throw new Error('Make reports that some changes will not be synced.');
  if (editors.length !== 1) throw new Error('Expected exactly one visible Make source editor.');
  const contentElement = editors[0];
  const view = contentElement.cmView?.view;
  if (!view?.state?.doc || typeof view.state.doc.toString !== 'function' || typeof view.dispatch !== 'function') {
    throw new Error('Unsupported Make source editor.');
  }
  if (view.state.readOnly !== false || contentElement.getAttribute('contenteditable') !== 'true') {
    throw new Error('Make source editor is read-only.');
  }
  const entry = action.entry;
  if (selected.length !== 1) throw new Error('Make selected source file is absent or ambiguous.');
  const row = selected[0].closest('[role="treeitem"]');
  if (!row || row.getAttribute('aria-label') !== entry.name ||
      Number(row.getAttribute('aria-level')) !== entry.level ||
      !/^\d+(?:\.\d+)?px$/.test(row.style.top) || Number.parseFloat(row.style.top) !== entry.top ||
      selected[0].getAttribute('aria-label') !== `File "${entry.name}"`) {
    throw new Error('Make selected source file changed before the editor operation.');
  }
  const treeRows = [...trees[0].querySelectorAll('[role="treeitem"]')];
  if (!treeRows.includes(row) || !Array.isArray(entry.ancestors) || entry.ancestors.length !== entry.level - 1 ||
      [...entry.ancestors.map((ancestor) => ancestor.name), entry.name].join('/') !== entry.path) {
    throw new Error('Make source file ancestry is unavailable or changed.');
  }
  const rowTop = (element) => /^\d+(?:\.\d+)?px$/.test(element.style.top) ? Number.parseFloat(element.style.top) : NaN;
  for (const [index, expected] of entry.ancestors.entries()) {
    const matches = treeRows.filter((element) => rowTop(element) === expected.top);
    if (expected.kind !== 'folder' || expected.level !== index + 1 || expected.expanded !== true ||
        matches.length !== 1 || !visible(matches[0])) {
      throw new Error('Make source file ancestor is absent or changed; all ancestors must be rendered.');
    }
    const ancestor = matches[0];
    const folder = ancestor.querySelector('button[aria-label^="Folder "]');
    const expanded = ancestor.getAttribute('aria-expanded') ?? folder?.getAttribute('aria-expanded');
    const folderExpanded = folder?.getAttribute('aria-expanded');
    if (!folder || ancestor.querySelector('[data-testid="code-file-item"]') ||
        ancestor.querySelector('button[aria-label^="File "]') ||
        ancestor.getAttribute('aria-label') !== expected.name ||
        Number(ancestor.getAttribute('aria-level')) !== expected.level ||
        ancestor.getBoundingClientRect().height !== expected.height ||
        folder.getAttribute('aria-label') !== `Folder "${expected.name}"` || expanded !== 'true' ||
        (folderExpanded != null && folderExpanded !== expanded) ||
        treeRows.some((element) => rowTop(element) > expected.top && rowTop(element) < entry.top &&
          Number(element.getAttribute('aria-level')) <= expected.level)) {
      throw new Error('Make source file ancestor changed before the editor operation.');
    }
  }
  // A rendered root-to-leaf span must be contiguous. Otherwise an offscreen
  // intervening folder could change which path the identical leaf belongs to.
  if (entry.ancestors.length) {
    const firstTop = entry.ancestors[0].top;
    const span = treeRows.filter((element) => rowTop(element) >= firstTop && rowTop(element) <= entry.top)
      .sort((a, b) => rowTop(a) - rowTop(b));
    let bottom = firstTop;
    for (const element of span) {
      if (!visible(element) || Math.abs(rowTop(element) - bottom) > 1) {
        throw new Error('Make source file ancestry is incomplete in the rendered tree.');
      }
      bottom = rowTop(element) + element.getBoundingClientRect().height;
    }
  }
  if (context.mode === 'files-workspace') {
    const crumbs = allVisible('[data-testid="files-workspace-header"] nav[aria-label="File path"]');
    const leaves = allVisible('[data-testid="files-workspace-selected-file"]');
    const parts = crumbs.length === 1 ? [...crumbs[0].children].filter(visible).filter(element => element.textContent?.trim()) : [];
    if (leaves.length !== 1 || parts.at(-1) !== leaves[0] || leaves[0].textContent.trim() !== entry.name ||
        parts.length !== entry.path.split('/').length + 1 || parts.slice(1).map(element => element.textContent.trim()).join('/') !== entry.path) {
      throw new Error('Make Files workspace breadcrumb does not match the selected source path.');
    }
  } else {
    const headings = allVisible('h2 input[data-testid="code-file-name-input"]');
    if (headings.length !== 1 || headings[0].value !== entry.name) {
      throw new Error('Make editor heading does not match the selected source file.');
    }
  }
  const original = view.state.doc.toString();
  if (action.type === 'diagnostics') {
    if (original !== action.original) throw new Error('Make source changed while waiting for diagnostics.');
    const fields = (view.state.values || []).filter(value => value?.diagnostics && typeof value.diagnostics.between === 'function');
    const diagnostics = [];
    const seen = new Set();
    for (const field of fields) field.diagnostics.between(0, original.length, (from, to, value) => {
      const entries = value.spec?.diagnostics || (value.spec?.diagnostic ? [value.spec.diagnostic] : []);
      for (const entry of entries) {
        if (typeof entry.message !== 'string') continue;
        const item = { from, to, line: original.slice(0, from).split('\n').length,
          severity: entry.severity, message: entry.message };
        const key = JSON.stringify(item);
        if (!seen.has(key)) { seen.add(key); diagnostics.push(item); }
      }
    });
    return { available: fields.length > 0, diagnostics };
  }
  return { content: original };
}

function guardExpression(fileKey, expression) {
  return `(async () => {
    const url = new URL(location.href);
    const match = url.pathname.match(/^\\/make\\/([A-Za-z0-9_-]+)(?:\\/|$)/);
    if (url.protocol !== 'https:' || !['figma.com', 'www.figma.com'].includes(url.hostname) ||
        url.username || url.password || url.port || !match || match[1] !== ${JSON.stringify(fileKey)}) {
      throw new Error('Make tab no longer matches the requested file key.');
    }
    return (${expression});
  })()`;
}

async function writePrivateFile(path, content) {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Source editing through the observed Make Code UI, isolated from Design. */
export class MakeClient {
  constructor({ transport = new MakeTransport(), timeoutMs = 15000, maxEntries = 10000, home = homedir(),
    warn = message => console.error(`warning: ${message}`) } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120000) {
      throw new Error('Make timeoutMs must be between 1 and 120000.');
    }
    this.transport = transport;
    this.timeoutMs = timeoutMs;
    this.maxEntries = maxEntries;
    // Where the save lock and the comment entry record live, and who hears that a
    // good save left new comments off.
    this.home = home;
    this.warn = warn;
    this.fileKey = null;
    this._running = false;
    this._closedSocketRetry = false;
    this._durableOperation = false;
    this._savedVersionEntries = null;
    // Optional absolute deadline shared by every operation (status budget).
    this.deadline = Infinity;
  }

  async connect(fileKeyOrURL) {
    this._savedVersionEntries = null;
    await this.transport.connect(fileKeyOrURL, { timeoutMs: this.timeoutMs });
    this.fileKey = this.transport.target?.fileKey;
    if (!this.fileKey) {
      this.transport.close();
      throw new Error('Make connection did not identify an exact file key.');
    }
    return this;
  }

  _remaining(deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Make operation timed out.');
    return remaining;
  }

  async _bounded(operation, deadline) {
    const remaining = this._remaining(deadline);
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Make operation timed out.')), remaining); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // `bytes` is the size the call returns, when larger than what it sends;
  // never past the operation's deadline.
  async _evaluate(expression, deadline, { bytes = 0 } = {}) {
    const durable = this._durableOperation;
    const timeoutMs = Math.min(this._remaining(deadline), Math.max(this.transport.timeoutMs || 0,
      payloadTimeout(Math.max(expression.length, bytes), durable ? 30000 : 5000), durable ? this.timeoutMs : 0));
    return this._bounded(() => this.transport.evaluate(guardExpression(this.fileKey, expression), { timeoutMs }), deadline);
  }

  // A read returns a whole file of unknown size, so it may take the
  // operation's remaining time; reads change nothing.
  _editor(action, deadline) {
    return this._evaluate(`(${makeEditorAction.toString()})(${JSON.stringify(action)}, (${makeWorkspace.toString()}))`, deadline,
      { bytes: ['read', 'read-mounted'].includes(action.type) ? Infinity : 0 });
  }

  async _operation(callback, { durable = false } = {}) {
    if (!this.fileKey) throw new Error('Make client is not connected.');
    if (this._running) throw new Error('A Make operation is already running on this client.');
    this._running = true;
    this._durableOperation = durable;
    const deadline = Math.min(Date.now() + this.timeoutMs, this.deadline);
    // Hidden Desktop tabs do not update their virtualized tree. Temporarily
    // emulate focus in this renderer and reserve time to restore it, without
    // moving OS focus or extending the operation's total timeout.
    const cleanupBudget = Math.min(1000, Math.max(1, Math.floor((deadline - Date.now()) / 10)));
    const workDeadline = deadline - cleanupBudget;
    let result;
    let operationError;
    try {
      // A hidden Make page reconnects its agent socket when focus emulation
      // starts. Arm the passive capture first so that reconnect identifies the
      // filesystem socket. Best effort: commands that need the bridge report
      // its absence themselves.
      try {
        await this._evaluate(`(() => { (${captureMakeFileSocket.toString()})(${JSON.stringify(this.fileKey)}, null, 1000, ${Math.min(10000, this.timeoutMs)}); return true; })()`, workDeadline);
      } catch {}
      await this._bounded(() => this.transport.send('Emulation.setFocusEmulationEnabled', { enabled: true }, {
        timeoutMs: this._remaining(workDeadline),
      }), workDeadline);
      result = await callback(workDeadline);
    } catch (error) {
      operationError = error;
    } finally {
      try {
        // Also disable after a failed enable: its response may have been lost
        // after the renderer applied it. This never retries the source write.
        const cleanupDeadline = Math.min(deadline, Date.now() + cleanupBudget);
        await this._bounded(() => this.transport.send('Emulation.setFocusEmulationEnabled', { enabled: false }, {
          timeoutMs: this._remaining(cleanupDeadline),
        }), cleanupDeadline);
      } catch (error) {
        const note = `Temporary Make focus emulation could not be disabled: ${error.message}`;
        if (operationError) operationError.message += ` ${note}`;
        else {
          operationError = new Error(`Make operation completed. ${note}`);
          if (result?.backupPath) {
            operationError.backupPath = result.backupPath;
            operationError.message += ` Original backup: ${result.backupPath}.`;
          }
          if (result?.versionId) {
            operationError.version = result;
            operationError.message += ` Make version ${result.versionNumber} (${result.gitSha}) was created; do not retry the save.`;
          }
        }
      } finally {
        this._running = false;
        this._durableOperation = false;
      }
    }
    if (operationError) throw operationError;
    return result;
  }

  async _ensureCode(deadline) {
    let state = await this._editor({ type: 'ensure-code' }, deadline);
    if (state.needsFilesTab) await this._evaluate(`(${openMakeFilesTab.toString()})(${Math.min(1000, this._remaining(deadline))})`, deadline);
    while (!state.codeReady) {
      await this._bounded(() => new Promise((resolve) => setTimeout(resolve, 50)), deadline);
      state = await this._editor({ type: 'inspect' }, deadline);
    }
    return state;
  }

  _treeTransport(deadline) {
    return { evaluate: (expression) => this._evaluate(expression, deadline) };
  }

  async _select(path, deadline) {
    await this._ensureCode(deadline);
    return this._bounded(() => selectMakeFile(this._treeTransport(deadline), path, {
      timeoutMs: this._remaining(deadline), maxEntries: this.maxEntries,
    }), deadline);
  }

  // Make renders some files, such as Markdown, as a preview with no source
  // editor. With editorWaitMs, a selected file whose editor has not appeared
  // by then is reported as MAKE_NO_EDITOR instead of waiting for the deadline.
  async _read(path, deadline, { editorWaitMs } = {}) {
    const entry = await this._select(path, deadline);
    const editorDeadline = editorWaitMs == null ? deadline : Math.min(deadline, Date.now() + editorWaitMs);
    let state = await this._editor({ type: 'inspect' }, deadline);
    while (state.editorCount === 0) {
      if (Date.now() >= editorDeadline && editorDeadline < deadline) {
        const error = new Error(`Make shows no source editor for ${path}.`);
        error.code = 'MAKE_NO_EDITOR';
        throw error;
      }
      await this._bounded(() => new Promise(resolve => setTimeout(resolve, 50)), deadline);
      state = await this._editor({ type: 'inspect' }, deadline);
    }
    const { content } = await this._editor({ type: 'read', entry }, deadline);
    return { entry, content, sha256: sha256(content) };
  }

  inspect() {
    return this._operation(async (deadline) => ({ fileKey: this.fileKey, ...await this._ensureCode(deadline) }));
  }

  // A cheap probe for waiting until Make is idle: the editor flags, the
  // persistence state and the client-VFS hash of each named path.
  idleState(paths = []) {
    return this._operation(async deadline => {
      const ui = await this._ensureCode(deadline);
      const state = (await this._driftState(deadline)).state;
      const sha = {};
      for (const path of paths) {
        const entry = await this._durable({ type: 'read', path: sourcePath(path) }, deadline);
        sha[path] = entry?.exists ? sha256(entry.content) : null;
      }
      return { busy: !!ui.busy, offline: !!ui.offline, state, sha };
    });
  }

  ui() {
    return this._operation(async deadline => ({ fileKey: this.fileKey,
      ...await this._evaluate(`(${makeUiSnapshot.toString()})()`, deadline) }));
  }

  diagnostics(path) {
    return this._operation(async deadline => {
      const { entry, content, sha256: hash } = await this._read(path, deadline);
      // Selecting a file starts a language-server request; avoid reporting the
      // initial empty lint state as if it were a completed response.
      await this._bounded(() => new Promise(resolve => setTimeout(resolve, 1000)), deadline);
      const result = await this._editor({ type: 'diagnostics', entry, original: content }, deadline);
      return { fileKey: this.fileKey, path, sha256: hash, ...result };
    });
  }

  preview() {
    return this._operation(async deadline => {
      const contexts = new Map();
      let attachedSession;
      const unsubscribe = this.transport.onEvent(({ method, params }) => {
        if (method === 'Runtime.executionContextCreated' && params.context?.auxData?.isDefault) {
          contexts.set(params.context.auxData.frameId, params.context.id);
        }
      });
      try {
        await this.transport.send('Runtime.enable');
        await this._evaluate(`(() => { (${makeWorkspace.toString()})('ensure-preview'); return true; })()`, deadline);
        await this._bounded(() => new Promise(resolve => setTimeout(resolve, 1200)), deadline);
        const tree = await this.transport.send('Page.getFrameTree');
        const frames = [];
        const visit = node => { if (!node) return; frames.push(node.frame); node.childFrames?.forEach(visit); };
        visit(tree.frameTree);
        const previews = frames.filter(frame => {
          try { const url = new URL(frame.url); return url.protocol === 'https:' && PREVIEW_HOST.test(url.hostname); }
          catch { return false; }
        });
        const contextId = previews.length === 1 ? contexts.get(previews[0].id) : undefined;
        if (!contextId) {
          const urls = await this._evaluate(`([...document.querySelectorAll('iframe')].map(el=>el.src).filter(value => { try { const url = new URL(value); return url.protocol === 'https:' && ${PREVIEW_HOST}.test(url.hostname); } catch { return false; } }))`, deadline);
          if (urls.length !== 1) throw new Error('Exact Make preview iframe is unavailable.');
          const targets = await this.transport.send('Target.getTargets');
          // The cached preview strips its one-time token and routes inside the
          // app, so match the per-preview origin rather than the src URL.
          const origin = new URL(urls[0]).origin;
          const matching = targets.targetInfos.filter(target => {
            try { return target.type === 'iframe' && new URL(target.url).origin === origin; } catch { return false; }
          });
          if (matching.length !== 1) throw new Error('Exact isolated Make preview target is unavailable.');
          attachedSession = (await this.transport.send('Target.attachToTarget', { targetId: matching[0].targetId, flatten: true })).sessionId;
        }
        const expression = `(() => ({ url: location.origin + location.pathname,
          title: document.title, readyState: document.readyState,
          headings: [...document.querySelectorAll('h1,h2,h3')].map(el => el.textContent),
          text: document.body.innerText.slice(0, 12000),
          errorOverlay: [...document.querySelectorAll('vite-error-overlay')].map(el => el.shadowRoot?.textContent || el.textContent),
          width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
          height: innerHeight, scrollHeight: document.documentElement.scrollHeight,
          regions: [...document.querySelectorAll('[data-panel], [role="tablist"], [role="tabpanel"]')].map(el => {
            const rect = el.getBoundingClientRect();
            return { id: el.id, role: el.getAttribute('role'), label: el.getAttribute('aria-label'),
              x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
          }),
          buttons: [...document.querySelectorAll('button')].map(el => ({ text: el.textContent, disabled: el.disabled })),
          controls: document.querySelectorAll('input,select,textarea,[role="switch"],[role="combobox"]').length
        }))()`;
        const result = await this.transport.send('Runtime.evaluate', {
          ...(contextId ? { contextId } : {}), expression, returnByValue: true,
        }, { timeoutMs: this._remaining(deadline), sessionId: attachedSession });
        if (result.exceptionDetails) throw new Error('Could not read Make preview.');
        return { fileKey: this.fileKey, ...result.result.value };
      } finally { unsubscribe(); if (attachedSession) await this.transport.send('Target.detachFromTarget', { sessionId: attachedSession }); }
    });
  }

  files() {
    return this._operation(async (deadline) => {
      await this._ensureCode(deadline);
      return this._bounded(() => listMakeFiles(this._treeTransport(deadline), {
        timeoutMs: this._remaining(deadline), maxEntries: this.maxEntries,
      }), deadline);
    });
  }

  // Expand every folder of the tree as its own operation (its own timeout), so
  // a later write's pre-write scan finds an already expanded tree. Reads and
  // clicks folders only; it writes nothing.
  async expandTree() {
    const entries = await this.files();
    return { entries: entries.length, folders: entries.filter(entry => entry.kind === 'folder').length };
  }

  // The session's working copy through the filesystem bridge; the editor is only a fallback
  // when no filesystem connection can be observed, and never for --remote.
  read(path, { remote = false } = {}) {
    return this._operation(async (deadline) => {
      validateImportFiles([{ path, content: '' }]);
      await this._ensureCode(deadline);
      const existing = await listMakeFiles(this._treeTransport(deadline), {
        timeoutMs: this._remaining(deadline), maxEntries: this.maxEntries,
      });
      if (!path.startsWith('node_modules/') && !existing.some(entry => entry.kind === 'file' && entry.path === path)) {
        throw new Error(`Make source file is missing: ${path}`);
      }
      let bridge;
      try {
        bridge = await this._fileBridge(deadline);
      } catch (error) {
        if (remote || error.code !== 'MAKE_FILESYSTEM_UNAVAILABLE' || path.startsWith('node_modules/')) throw error;
        const result = await this._read(path, deadline, { editorWaitMs: EDITOR_WAIT_MS }).catch(cause => {
          if (cause.code === 'MAKE_NO_EDITOR') cause.message += ' The filesystem bridge is unavailable, so it cannot be read; retry.';
          throw cause;
        });
        return { fileKey: this.fileKey, path, content: result.content, sha256: result.sha256, source: 'editor' };
      }
      try {
        const { content } = await this._bridgeRead(bridge, path);
        return { fileKey: this.fileKey, path, content, sha256: sha256(content), source: 'filesystem' };
      } finally { await bridge.dispose(); }
    });
  }

  async _bridgeRead(bridge, path) {
    const bytes = await this._bridgeReadBytes(bridge, path);
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { content, base64: bytes.toString('base64') };
  }

  async _bridgeReadBytes(bridge, path) {
    const reply = await bridge.invoke('function(type, data, id) { return this.request(type, data, id); }', [
      'fs/file/read', { path: `code/${path}`, encoding: 'base64' }, randomUUID(),
    ]);
    if (!reply?.success || reply.data?.path !== `code/${path}` || reply.data?.encoding !== 'base64' || typeof reply.data?.content !== 'string') {
      throw new Error(`Make remote source read failed: ${path}`);
    }
    const bytes = Buffer.from(reply.data.content, 'base64');
    if (bytes.toString('base64') !== reply.data.content) throw new Error('Invalid remote source encoding');
    return bytes;
  }

  async _driftState(deadline) {
    const scan = await this._evaluate(`(${makePersistenceState.toString()})()`, deadline);
    const state = scan?.state;
    if (!state || state.ambiguous || !['git', 'snapshot'].includes(state.mode) ||
        state.pendingCount == null) return { state: null };
    return { state };
  }

  // A confirmed VFS write can precede codeFileChanges by seconds, even when
  // isLoading is false. Wait for the exact expected set under the same saved
  // version. Only the known old set may remain temporarily; foreign paths,
  // disappearing unrelated paths and version changes still fail closed.
  async _settleTracker(before, expectedPaths, deadline, { optionalPaths = [], modeOptions = {}, initial, onWait } = {}) {
    const expected = [...new Set(expectedPaths)].sort();
    const allowed = new Set([...before.pendingPaths, ...expected]);
    const required = before.pendingPaths.filter(path => expected.includes(path));
    let observed = initial;
    try {
      for (;;) {
        this._remaining(deadline);
        const current = observed ?? (await this._driftState(deadline)).state;
        observed = undefined;
        if (!current || current.savedVersion !== before.savedVersion || current.mode !== before.mode ||
            current.hasBaseline !== before.hasBaseline || current.error !== before.error ||
            current.pendingCount !== current.pendingPaths?.length) throw trackerChanged();
        if (!current.isLoading) {
          requireGitMode(current, modeOptions);
          if (current.pendingPaths.some(path => !allowed.has(path)) || required.some(path => !current.pendingPaths.includes(path))) {
            throw trackerChanged();
          }
          const listed = expected.filter(path => !optionalPaths.includes(path) || current.pendingPaths.includes(path));
          if (JSON.stringify(current.pendingPaths) === JSON.stringify(listed)) return current;
        }
        onWait?.();
        await this._bounded(() => new Promise(resolve => setTimeout(resolve, 100)), deadline);
      }
    } catch (error) {
      if (error.message === 'Make operation timed out.') {
        error.code = 'MAKE_TRACKER_UNSETTLED';
        error.message = `Make pending tracker did not settle to ${JSON.stringify(expected)} before the operation deadline. Inspect state before retrying.`;
      }
      throw error;
    }
  }

  async _pendingAfterMutation(before, path, content, deadline, modeOptions) {
    // These paths have separate tree/content verification because Make does
    // not list them. A never-saved/override file may have no usable baseline.
    if (!before.hasBaseline || treeHidden(path) || UNLISTED_PERSISTED_PATHS.includes(path)) {
      return { before, path, content, expectedPaths: before.pendingPaths, modeOptions };
    }
    const targetBlob = content === null ? null : gitBlobSha(Buffer.from(content));
    const expectedPaths = before.pendingPaths.filter(item => item !== path);
    if (modeOptions.overrideMake?.savedFiles) {
      const item = modeOptions.overrideMake.savedFiles.find(file => file.path === path);
      if (!savedMatches(item, content === null ? null : sha256(content), targetBlob)) expectedPaths.push(path);
      return { before, path, content, expectedPaths: expectedPaths.sort(), modeOptions };
    }
    if (this._savedVersionEntries?.version !== before.savedVersion) {
      this._savedVersionEntries = null;
      const bridge = await this._fileBridge(deadline);
      try {
        const reader = this._sandboxGit(bridge);
        const entries = await reader.flatten(await reader.commitTree(before.savedVersion));
        this._savedVersionEntries = { version: before.savedVersion, entries };
      } finally { await bridge.dispose(); }
    }
    const savedBlob = this._savedVersionEntries.entries.get(path)?.blob ?? null;
    if (targetBlob !== savedBlob) expectedPaths.push(path);
    return { before, path, content, expectedPaths: expectedPaths.sort(), modeOptions };
  }

  // After any wait, the client VFS and the sandbox must both still hold the
  // confirmed content, or both still lack a deleted path.
  async _settleMutation(tracker, deadline) {
    let waited = false;
    const settled = await this._settleTracker(tracker.before, tracker.expectedPaths, deadline,
      { modeOptions: tracker.modeOptions, onWait: () => { waited = true; } });
    if (waited) {
      const { path, content } = tracker;
      const vfs = await this._durable({ type: 'read', path }, deadline);
      const bridge = await this._fileBridge(deadline, content === null
        ? { requestTimeoutMs: Math.min(5000, this._remaining(deadline)) } : undefined);
      let sandboxKept;
      try {
        sandboxKept = content === null ? await this._sandboxAbsent(bridge, path)
          : (await this._bridgeRead(bridge, path).catch(() => null))?.content === content;
      } finally { await bridge.dispose(); }
      if ((vfs?.exists ? vfs.content : null) !== content || !sandboxKept) throw contentChanged();
    }
    return settled;
  }

  // Wait until Make lists exactly the unsaved paths a checked status holds,
  // before the next mutation or save relies on its pending list. A status
  // whose pending list was stale is read again; its content must be unchanged.
  //
  // `verifiedContent` maps a planned path to the sha256 it must hold. A path
  // Make's tracker does not list (it was written by an earlier deploy run, so
  // the tracker had time to list it) counts as written when the working copy
  // read just now is byte-equal to that hash. A differing or unread hash
  // keeps the path required, so the settle fails as before.
  async settleCheckedStatus(status, { overrideMake, plannedPaths, verifiedContent, landedContent } = {}) {
    const base = listedPendingOf(status, overrideMake, plannedPaths);
    if (!base) return status;
    const listed = [...new Set([...base, ...contentVerifiedListed(status, landedContent)])].sort();
    const settled = await this._operation(deadline => this._settleTracker(status.persistence, listed, deadline,
      { optionalPaths: [...UNLISTED_PERSISTED_PATHS, ...contentVerifiedAbsent(status, verifiedContent)], modeOptions: { overrideMake } }));
    if (JSON.stringify(settled) === JSON.stringify(status.persistence)) return status;
    const fresh = await this.projectStatus({ classifyText: !!overrideMake });
    if (JSON.stringify(fresh.persistence) !== JSON.stringify(settled) || fresh.workingTree !== status.workingTree) throw contentChanged();
    return fresh;
  }

  async _retryTrackerInventory(read) {
    // Successful large inventories retain per-batch budgets. Once a tracker
    // race occurs, all retries share one bounded recovery budget.
    const previousDeadline = this.deadline;
    let recoveryDeadline;
    try {
      for (;;) {
        try { return await read(); }
        catch (error) {
          if (!error.trackerTransition) throw error;
          recoveryDeadline ??= Math.min(Date.now() + this.timeoutMs, previousDeadline);
          this.deadline = recoveryDeadline;
          const { before, after } = error.trackerTransition;
          await this._operation(deadline => this._settleTracker(before, after.pendingPaths, deadline));
        }
      }
    } finally { this.deadline = previousDeadline; }
  }

  // A read-only inventory is taken again, once, in a new operation (which
  // captures the filesystem socket again) when Make's socket closes under it.
  // Nothing was written, so nothing is unknown. Writes never go through here.
  async _retryClosedSocket(read) {
    if (this._closedSocketRetry) return read();
    this._closedSocketRetry = true;
    try {
      try { return await read(); }
      catch (error) {
        if (!/Make filesystem socket closed/.test(error?.message || '')) throw error;
        return await read();
      }
    } finally { this._closedSocketRetry = false; }
  }

  _durable(action, deadline) {
    return this._evaluate(`(${makeDurablePageAction.toString()})(${JSON.stringify(action)})`, deadline,
      { bytes: action.type === 'read' ? Infinity : 0 });
  }

  _sourceTree(deadline, expectedChange, onSnapshot) {
    return listMakeFiles(this._treeTransport(deadline), {
      timeoutMs: this._remaining(deadline), maxEntries: this.maxEntries, expectedChange, onSnapshot,
    });
  }

  // Absence is proven by listing an existing ancestor folder, never the project
  // root (only make status lists it). Refuse before changing anything when the
  // nearest listable ancestor would be the root. baseFolders names top-level
  // folders the caller's saved base holds: one an earlier delete in the same
  // operation emptied (Make then drops it from the tree) may be created again
  // when nothing is rendered at that name and Make's fetchEntry finds no file.
  // treeState, when given, keeps this listing so the absence check that
  // follows can use it as its first tree view instead of listing again.
  async _requireListableAncestor(path, deadline, baseFolders = [], treeState) {
    const [top, ...rest] = path.split('/');
    if (!rest.length || top.startsWith('.')) return this._requireTreeAncestor(path, [], deadline, baseFolders);
    const tree = await this._sourceTree(deadline, undefined, treeState
      ? snapshot => { treeState.prefetched = { entries: snapshot.entries, rows: snapshot.rows }; } : undefined);
    if (treeState?.prefetched) treeState.prefetched.tree = tree;
    return this._requireTreeAncestor(path, tree, deadline, baseFolders);
  }

  // The check of _requireListableAncestor against a tree listing already taken.
  async _requireTreeAncestor(path, tree, deadline, baseFolders = []) {
    const [top, ...rest] = path.split('/');
    const refuse = () => {
      throw new Error(`Make cannot prove ${path} absent: only files below an existing top-level folder can be created or deleted.`);
    };
    if (!rest.length) refuse();
    if (top.startsWith('.')) return;
    if (tree.some(entry => entry.kind === 'folder' && entry.path === top)) return;
    if (!baseFolders.includes(top) || tree.some(entry => entry.path === top) ||
        (await this._durable({ type: 'read', path }, deadline)).exists) refuse();
  }

  // Make never answers a listing of a missing directory, and each unanswered
  // listing costs the 5 s request cap. treeEntries, when given, is a tree
  // listing taken in this operation: the check starts at the nearest ancestor
  // that listing shows as a folder, so a new folder two levels deep needs no
  // timed-out request. A listing that succeeds there and lacks the next
  // segment proves the path absent, as the walk-up's first answer would. One
  // that holds the next segment, or fails, leaves the verdict to the walk-up
  // from the parent, unchanged.
  async _sandboxAbsent(bridge, path, treeEntries) {
    const segments = path.split('/');
    const list = async depth => {
      const remotePath = ['code', ...segments.slice(0, depth)].join('/');
      const listing = await bridge.invoke('function(type, data, id) { return this.request(type, data, id); }', [
        'fs/dir/list', { path: remotePath, includeHidden: true }, randomUUID(),
      ]).catch(() => null);
      return listing?.success === true && listing.data?.path === remotePath && Array.isArray(listing.data.files)
        ? listing.data.files : null;
    };
    const folders = new Set((treeEntries ?? []).filter(entry => entry.kind === 'folder').map(entry => entry.path));
    let start = segments.length - 1;
    while (start >= 1 && !folders.has(segments.slice(0, start).join('/'))) start--;
    // Only an ancestor above the parent saves a request; the parent is the walk-up's first listing.
    if (start >= 1 && start < segments.length - 1) {
      const files = await list(start);
      if (files && !files.some(entry => entry?.name === segments[start])) return true;
    }
    for (let depth = segments.length - 1; depth >= 0; depth--) {
      const files = await list(depth);
      if (files) return !files.some(entry => entry?.name === segments[depth]);
    }
    return false;
  }

  // Returns which independent views agreed. On timeout, the error names the
  // last state of each view instead of a bare timeout.
  async _durableAgreement(path, expectedContent, deadline, { treeState, expectedChange, releaseAsset = false } = {}) {
    if (releaseAsset && !path.startsWith('public/atomicaui/')) {
      throw new Error('Three-view release verification is limited to public/atomicaui/.');
    }
    const hidden = treeHidden(path);
    let observed = null;
    let editorDisagreed = false;
    try {
      for (;;) {
        const vfs = await this._durable({ type: 'read', path }, deadline);
        // An absence check walks up unanswered missing-folder listings, so it
        // keeps a short per-request cap instead of the remaining budget.
        const bridge = await this._fileBridge(deadline, expectedContent === null
          ? { requestTimeoutMs: Math.min(5000, this._remaining(deadline)) } : undefined);
        let sandbox;
        let absentInSandbox = false;
        // A pre-write absence check may start from the listing its ancestor
        // check just made in the same operation; every later pass lists again.
        const prefetched = expectedContent === null && !expectedChange ? treeState?.prefetched : undefined;
        try {
          if (expectedContent === null) absentInSandbox = await this._sandboxAbsent(bridge, path, prefetched?.tree);
          else sandbox = await this._bridgeRead(bridge, path).catch(() => null);
        }
        finally { await bridge.dispose(); }
        if (treeState) delete treeState.prefetched;
        let tree;
        if (prefetched?.tree) {
          tree = prefetched.tree;
          treeState.entries = prefetched.entries;
          treeState.rows = prefetched.rows;
        } else {
          tree = await this._sourceTree(deadline, expectedChange, treeState
            ? snapshot => {
              treeState.entries = snapshot.entries;
              treeState.rows = snapshot.rows;
            } : undefined);
        }
        const inTree = tree.some(entry => entry.kind === 'file' && entry.path === path);
        if (expectedContent === null) {
          observed = { vfs: vfs.exists ? 'present' : 'absent', sandbox: absentInSandbox ? 'absent' : 'present or unlisted',
            tree: inTree ? 'present' : 'absent' };
          if (!vfs.exists && absentInSandbox && !inTree) return 'tree-vfs-sandbox-delete-matched';
        } else {
          const view = (exists, content) => !exists ? 'absent' : content === expectedContent ? 'matched' : 'different';
          observed = { vfs: view(vfs.exists, vfs.content), sandbox: sandbox ? view(true, sandbox.content) : 'unreadable',
            tree: inTree ? 'present' : hidden ? 'omits hidden files' : 'absent' };
          if (observed.vfs === 'matched' && observed.sandbox === 'matched' && (inTree || hidden)) {
            // Make's rendered tree deliberately omits dotfiles and root lockfiles. VFS and sandbox
            // agreement is the available independent proof for those paths.
            if (hidden) return 'vfs-sandbox-matched';
            // Release assets are inert, immutable site data. Make can stop
            // mounting a source editor after many such files are added; the
            // rendered tree, client VFS and sandbox still give three views.
            if (releaseAsset) return 'tree-vfs-sandbox-release-matched';
            // Make need not mount an editor for a file that is not open, and
            // selecting one would collapse every unrelated folder (the next
            // tree scan re-expands them one by one). So the editor is only a
            // bonus view: inspect it without clicking, and compare it only
            // when it already shows this exact path. Any other editor state
            // leaves VFS, sandbox and tree as the agreeing views.
            try {
              const editor = await this._editor({ type: 'inspect' }, deadline);
              if (editor.editorCount > 0 && editor.editorPath === path) {
                const current = await this._editor({ type: 'read-mounted', path }, deadline);
                // Make's code editor shows text with LF line endings, so a CRLF
                // file it mounts reads back as LF. The client VFS and sandbox
                // above still matched the exact bytes; only that line-ending
                // difference is accepted from the editor view.
                observed.editor = current.content === expectedContent ? 'matched'
                  : sameIgnoringLineEndings(current.content, expectedContent) ? 'matched-lf' : 'different';
                if (observed.editor !== 'different') {
                  return observed.editor === 'matched' ? 'editor-tree-vfs-sandbox-matched' : 'editor-lf-tree-vfs-sandbox-matched';
                }
                editorDisagreed = true;
              } else if (!editorDisagreed) return 'tree-vfs-sandbox-matched';
              else observed.editor = 'different';
            } catch {
              observed.editor = editorDisagreed ? 'different' : 'unavailable';
            }
          }
        }
        await this._bounded(() => new Promise(resolve => setTimeout(resolve, 100)), deadline);
      }
    } catch (cause) {
      // The deadline can also land inside a tree read; either way the views
      // seen so far are the useful part of the report.
      if (!observed || !['Make operation timed out.', 'Timed out while reading the Make file tree.'].includes(cause.message)) throw cause;
      const views = Object.entries(observed).map(([name, value]) => `${name} ${value}`).join(', ');
      const error = new Error(`Make read-back for ${path} timed out before every view agreed (${views}).`);
      error.observed = observed;
      throw error;
    }
  }

  // A path's content in Make's client VFS: { exists, content }.
  readDurable(path) {
    sourcePath(path);
    return this._operation(deadline => this._durable({ type: 'read', path }, deadline));
  }

  // rewrite: write even when Make already holds this content, so Make's client
  // owns it (createVersion skips a lockfile only Make's install rewrote).
  // baseFolders: see _requireListableAncestor.
  writeDurable(path, content, { expectedSha256, firstVersion = false, rewrite = false, releaseAsset = false, vendorTreeFallback = false,
    overrideMake, baseFolders = [], backupDir = join(homedir(), '.figma-cli', 'make-backups') } = {}) {
    sourcePath(path);
    if (releaseAsset && !path.startsWith('public/atomicaui/')) {
      throw new Error('Three-view release verification is limited to public/atomicaui/.');
    }
    if (vendorTreeFallback && !path.startsWith('src/vendor/atomic-aui/')) {
      throw new Error('Vendor tree fallback is limited to src/vendor/atomic-aui/.');
    }
    if (typeof content !== 'string') throw new Error('Make durable write requires UTF-8 text.');
    if (expectedSha256 != null && !/^[a-fA-F0-9]{64}$/.test(expectedSha256)) throw new Error('Invalid expected SHA-256.');
    return this._operation(async deadline => {
      const ui = await this._ensureCode(deadline);
      if (ui.busy || ui.offline || ui.readOnly === true) throw new Error('Make editor is busy, offline or read-only.');
      const before = requireGitMode((await this._driftState(deadline)).state, { firstVersion, overrideMake });
      const existing = await this._durable({ type: 'read', path }, deadline);
      if (existing.exists !== (expectedSha256 != null)) throw new Error('Expected SHA-256 is required for an existing file and forbidden for a new file.');
      const originalSha256 = existing.exists ? sha256(existing.content) : null;
      if (existing.exists && originalSha256 !== expectedSha256.toLowerCase()) throw new Error('Make source changed; SHA-256 does not match.');
      const treeState = {};
      if (!existing.exists) await this._requireListableAncestor(path, deadline, baseFolders, treeState);
      await this._durableAgreement(path, existing.exists ? existing.content : null, deadline, { treeState, releaseAsset });
      if (existing.exists && existing.content === content && !rewrite) return { fileKey: this.fileKey, path, changed: false, sha256: originalSha256, verification: 'unchanged' };
      const tracker = await this._pendingAfterMutation(before, path, content, deadline, { firstVersion, overrideMake });
      const backupPath = existing.exists ? await this._bounded(() => this._backup(path, existing.content, {
        backupDir, operation: 'durable-write', replacementSha256: sha256(content),
      }), deadline) : null;
      const immediate = requireGitMode((await this._driftState(deadline)).state, { firstVersion, overrideMake });
      if (immediate.savedVersion !== before.savedVersion || JSON.stringify(immediate.pendingPaths) !== JSON.stringify(before.pendingPaths)) {
        throw pendingChanged('write');
      }
      if (overrideMake) {
        const bridge = await this._fileBridge(deadline);
        try {
          const reader = this._sandboxGit(bridge);
          if (!await reader.reaches(await reader.head(), overrideMake.head)) throw new Error('Pinned Make sandbox head is not an ancestor before override write.');
        } finally { await bridge.dispose(); }
      }
      let verification;
      const written = { fileKey: this.fileKey, path, changed: true, beforeSha256: originalSha256,
        sha256: sha256(content), bytes: Buffer.byteLength(content), backupPath };
      let refused = false;
      try {
        const accepted = await this._durable({ type: 'write', path, content, expectedContent: existing.exists ? existing.content : null }, deadline);
        if (accepted?.refused) { refused = true; throw new Error(accepted.refused); }
        const expectedChange = !existing.exists && !treeHidden(path)
          ? { beforeEntries: treeState.entries, beforeRows: treeState.rows, writtenPath: path } : undefined;
        verification = await this._durableAgreement(path, content, deadline, { treeState, expectedChange, releaseAsset });
      } catch (cause) {
        const error = new Error(`Make durable write outcome is uncertain: ${cause.message}. Inspect before retrying.`);
        error.backupPath = backupPath;
        // The page refused before writing; anything else may have landed.
        if (!refused) error.uncertainWrite = { ...written, cause: cause.message, observed: cause.observed };
        if (!refused) error.trackerExpectation = tracker;
        throw error;
      }
      try { await this._settleMutation(tracker, deadline); }
      catch (error) { error.confirmedWrite = written; error.backupPath = backupPath; throw error; }
      return { ...written, verification, persistence: 'pending-version' };
    }, { durable: true });
  }

  // writeDurable, then, when its outcome is uncertain (most often a read-back
  // that outlived the operation deadline after Make accepted the bytes), one
  // fresh read-only operation reads the path from the client VFS and the
  // sandbox. Both equal to the target confirms the write; anything else keeps
  // the uncertain error and reports what was read. Nothing is written again.
  async writeDurableConfirmed(path, content, options = {}) {
    try { return await this.writeDurable(path, content, options); }
    catch (error) {
      if (!error.uncertainWrite) throw error;
      const { cause, observed, ...written } = error.uncertainWrite;
      if (observed?.editor === 'different' || observed?.tree === 'absent') throw error;
      let readBack;
      try { readBack = await this.readBackDurable(path, content); }
      catch (readError) {
        error.message += ` The read-back after it also failed: ${readError.message}`;
        throw error;
      }
      error.readBack = readBack;
      if (readBack.vfs === 'matched' && readBack.sandbox === 'matched') {
        if (error.trackerExpectation) {
          try { await this._operation(deadline => this._settleMutation(error.trackerExpectation, deadline)); }
          catch (trackerError) { trackerError.confirmedWrite = written; trackerError.backupPath = written.backupPath; throw trackerError; }
        }
        return { ...written, verification: 'vfs-sandbox-matched-after-uncertain-write', uncertainCause: cause,
          persistence: 'pending-version' };
      }
      error.message += ` Read-back after it: client VFS ${readBack.vfs}, sandbox ${readBack.sandbox}.`;
      throw error;
    }
  }

  // Read-only: how the client VFS and the session sandbox hold `path`
  // compared with `content` (matched, different, absent or unreadable).
  readBackDurable(path, content) {
    sourcePath(path);
    return this._operation(async deadline => {
      const vfs = await this._durable({ type: 'read', path }, deadline);
      const bridge = await this._fileBridge(deadline);
      let sandbox;
      try { sandbox = await this._bridgeRead(bridge, path).catch(() => null); }
      finally { await bridge.dispose(); }
      const view = (exists, value) => !exists ? 'absent' : value === content ? 'matched' : 'different';
      return { vfs: view(vfs.exists, vfs.content), sandbox: sandbox ? view(true, sandbox.content) : 'unreadable',
        vfsSha256: vfs.exists ? sha256(vfs.content) : null, sandboxSha256: sandbox ? sha256(sandbox.content) : null,
        targetSha256: sha256(content) };
    });
  }

  // Read-only, one operation with a fresh deadline: how the client VFS and the
  // sandbox hold each of a failed batch's uncertain files against its target
  // ({ path, content } or { path, delete: true }). Returns [{ path, vfs, sandbox,
  // confirmed }] in order. When every file agrees and `tracker` (the failed
  // batch's error.batchTracker) is given, Make's change tracker also settles to it;
  // after any wait both views must still hold every target, as after a single
  // write. Nothing is written.
  confirmDurableBatch(items, { tracker } = {}) {
    if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_FILES) throw new Error(`A Make batch holds 1–${MAX_BATCH_FILES} files.`);
    const targets = items.map(item => { sourcePath(item.path); return { path: item.path, del: item.delete === true, content: item.delete === true ? null : item.content }; });
    return this._operation(async deadline => {
      const wanted = item => item.content;
      const read = async () => {
        const views = await this._withBatchBridges(targets, wanted, deadline, bridges => this._batchReads(targets, wanted, bridges, deadline));
        return targets.map((item, index) => {
          const ok = item.del ? 'absent' : 'matched';
          return { path: item.path, vfs: views[index].vfs, sandbox: views[index].sandbox, confirmed: views[index].vfs === ok && views[index].sandbox === ok };
        });
      };
      const result = await read();
      if (tracker && result.every(item => item.confirmed)) {
        let waited = false;
        await this._settleTracker(tracker.before, tracker.expectedPaths, deadline, { onWait: () => { waited = true; } });
        if (waited && !(await read()).every(item => item.confirmed)) throw contentChanged();
      }
      return result;
    });
  }

  // writeDurableBatch, then, when it stopped after its first write, one fresh
  // read-only confirmDurableBatch over the whole batch, as writeDurableConfirmed
  // does for one file. Only when the client VFS and the sandbox both hold every
  // file's target, and Make's tracker lists them, is the batch reported written.
  // Anything else keeps the error, with every file now read back as landed in
  // completedWrites. Nothing is written again.
  async writeDurableBatchConfirmed(items, options = {}) {
    try { return await this.writeDurableBatch(items, options); }
    catch (error) {
      if (!error.batchWritesStarted || !error.batchTracker) throw error;
      const deletes = new Set(items.filter(item => item.delete === true).map(item => item.path));
      if ((error.observed ?? []).some(view => view.editor === 'different' ||
          view.tree === (deletes.has(view.path) ? 'present' : 'absent'))) throw error;
      const attempted = new Map([...error.completedWrites, ...error.uncertainWrites].map(write => [write.path, write]));
      let views;
      try { views = await this.confirmDurableBatch(items, { tracker: error.batchTracker }); }
      catch (readError) {
        error.message += ` The read-back after it also failed: ${readError.message}`;
        throw error;
      }
      const resultOf = item => {
        const write = attempted.get(item.path);
        const target = item.delete === true ? null : sha256(item.content);
        // Never attempted, yet at its target: it held the content before the batch.
        if (!write) return { fileKey: this.fileKey, path: item.path, changed: false, sha256: target, verification: 'unchanged' };
        return { fileKey: this.fileKey, path: item.path, changed: true, beforeSha256: write.beforeSha256, sha256: target,
          ...(target === null ? {} : { bytes: Buffer.byteLength(item.content) }), backupPath: write.backupPath,
          verification: 'vfs-sandbox-matched-after-uncertain-write', uncertainCause: error.message, persistence: 'pending-version' };
      };
      if (views.every(view => view.confirmed)) return items.map(resultOf);
      const landed = new Set(views.filter(view => view.confirmed).map(view => view.path));
      error.completedWrites = items.filter(item => attempted.has(item.path) && landed.has(item.path)).map(resultOf);
      error.uncertainWrites = [...attempted.values()].filter(write => !landed.has(write.path));
      const odd = views.find(view => !view.confirmed);
      error.message += ` Read-back after it: ${odd.path} client VFS ${odd.vfs}, sandbox ${odd.sandbox}.`;
      throw error;
    }
  }

  // Several sandbox files in one operation, without listing the file tree:
  // the caller has already proven they exist. Returns path -> { content, sha256 }.
  readRemoteFiles(paths) {
    if (!Array.isArray(paths) || !paths.length || paths.length > 64) throw new Error('Read 1–64 Make files at a time.');
    paths.forEach(sourcePath);
    return this._operation(async deadline => {
      const bridge = await this._fileBridge(deadline);
      try {
        const reads = await mapLimit(paths, READ_CONCURRENCY, path => this._bridgeRead(bridge, path));
        const files = new Map();
        paths.forEach((path, index) => files.set(path, { content: reads[index].content, sha256: sha256(reads[index].content) }));
        return files;
      } finally { await bridge.dispose(); }
    });
  }

  deleteDurable(path, { expectedSha256, firstVersion = false, vendorTreeFallback = false,
    overrideMake, backupDir = join(homedir(), '.figma-cli', 'make-backups') } = {}) {
    sourcePath(path);
    if (vendorTreeFallback && !path.startsWith('src/vendor/atomic-aui/')) {
      throw new Error('Vendor tree fallback is limited to src/vendor/atomic-aui/.');
    }
    if (!/^[a-fA-F0-9]{64}$/.test(expectedSha256 || '')) throw new Error('Make durable delete requires expected SHA-256.');
    return this._operation(async deadline => {
      const ui = await this._ensureCode(deadline);
      if (ui.busy || ui.offline || ui.readOnly === true) throw new Error('Make editor is busy, offline or read-only.');
      const before = requireGitMode((await this._driftState(deadline)).state, { firstVersion, overrideMake });
      const original = await this._durable({ type: 'read', path }, deadline);
      if (!original.exists || sha256(original.content) !== expectedSha256.toLowerCase()) throw new Error('Make source is missing or changed; delete refused.');
      await this._requireListableAncestor(path, deadline);
      const treeState = {};
      await this._durableAgreement(path, original.content, deadline, { treeState });
      const tracker = await this._pendingAfterMutation(before, path, null, deadline, { firstVersion, overrideMake });
      const backupPath = await this._bounded(() => this._backup(path, original.content, { backupDir, operation: 'durable-delete' }), deadline);
      const immediate = requireGitMode((await this._driftState(deadline)).state, { firstVersion, overrideMake });
      if (immediate.savedVersion !== before.savedVersion || JSON.stringify(immediate.pendingPaths) !== JSON.stringify(before.pendingPaths)) {
        throw pendingChanged('delete');
      }
      if (overrideMake) {
        const bridge = await this._fileBridge(deadline);
        try {
          const reader = this._sandboxGit(bridge);
          if (!await reader.reaches(await reader.head(), overrideMake.head)) throw new Error('Pinned Make sandbox head is not an ancestor before override delete.');
        } finally { await bridge.dispose(); }
      }
      try {
        const accepted = await this._durable({ type: 'delete', path, expectedContent: original.content }, deadline);
        if (accepted?.refused) throw new Error(accepted.refused);
        const expectedChange = !treeHidden(path)
          ? { beforeEntries: treeState.entries, beforeRows: treeState.rows, removedPath: path } : undefined;
        await this._durableAgreement(path, null, deadline, { expectedChange });
      } catch (cause) {
        const error = new Error(`Make durable delete outcome is uncertain: ${cause.message}. Inspect before retrying.`);
        error.backupPath = backupPath;
        throw error;
      }
      try { await this._settleMutation(tracker, deadline); }
      catch (error) { error.backupPath = backupPath; error.confirmedDelete = { path }; throw error; }
      return { fileKey: this.fileKey, path, beforeSha256: sha256(original.content), backupPath,
        verification: 'tree-vfs-sandbox-delete-matched', persistence: 'pending-version' };
    }, { durable: true });
  }

  // What each of `items` shows in the client VFS and the sandbox against what
  // `wanted(item)` says it must hold (null: absent). Independent reads overlap.
  // treeEntries lets a new file's absence check start at the nearest listed ancestor.
  _batchReads(items, wanted, { readBridge, absentBridge, treeEntries }, deadline) {
    return mapLimit(items, READ_CONCURRENCY, async item => {
      const want = wanted(item);
      const vfs = await this._durable({ type: 'read', path: item.path }, deadline);
      if (want === null) {
        const absent = await this._sandboxAbsent(absentBridge, item.path, treeEntries);
        return { vfs: vfs.exists ? 'present' : 'absent', sandbox: absent ? 'absent' : 'present or unlisted' };
      }
      const sandbox = await this._bridgeRead(readBridge, item.path).catch(() => null);
      const view = (exists, content) => !exists ? 'absent' : content === want ? 'matched' : 'different';
      return { vfs: view(vfs.exists, vfs.content), sandbox: sandbox ? view(true, sandbox.content) : 'unreadable' };
    });
  }

  // Runs `use(bridges)` with a sandbox bridge for reads and, when an item is
  // expected absent, one with the short per-request cap an absence check needs.
  async _withBatchBridges(items, wanted, deadline, use) {
    let readBridge;
    let absentBridge;
    try {
      if (items.some(item => wanted(item) !== null)) readBridge = await this._fileBridge(deadline);
      if (items.some(item => wanted(item) === null)) {
        absentBridge = await this._fileBridge(deadline, { requestTimeoutMs: Math.min(5000, this._remaining(deadline)) });
      }
      return await use({ readBridge, absentBridge });
    } finally {
      await Promise.all([absentBridge, readBridge].map(bridge => bridge?.dispose().catch(() => {})));
    }
  }

  // The batch's read-back agreement, one pass of every view per round until all
  // agree or the deadline: the client VFS and the sandbox per file, then the
  // rendered tree once. phase 'before' holds each file's original content (a new
  // file absent) and also proves every new or deleted file has a listable
  // ancestor; phase 'after' holds the target content (a deleted file absent) and
  // checks the tree against expectedChange. Returns path -> verification.
  async _agreeBatch(state, phase, deadline, { treeState, baseFolders = [], expectedChange } = {}) {
    const after = phase === 'after';
    const items = after ? state.filter(item => !item.unchanged) : state;
    const wanted = item => (after ? item.content : item.original);
    let observed = null;
    const editorDisagreed = new Set();
    try {
      return await this._withBatchBridges(items, wanted, deadline, async bridges => {
        for (;;) {
          const tree = await this._sourceTree(deadline, expectedChange, treeState
            ? snapshot => { treeState.entries = snapshot.entries; treeState.rows = snapshot.rows; } : undefined);
          if (!after) {
            for (const item of items) if (item.del || item.original === null) await this._requireTreeAncestor(item.path, tree, deadline, baseFolders);
          }
          const listed = new Set(tree.filter(entry => entry.kind === 'file').map(entry => entry.path));
          const views = await this._batchReads(items, wanted, { ...bridges, treeEntries: after ? undefined : tree }, deadline);
          observed = items.map((item, index) => {
            const inTree = listed.has(item.path);
            const view = views[index];
            if (wanted(item) === null) return { path: item.path, ok: view.vfs === 'absent' && view.sandbox === 'absent' && !inTree,
              ...view, tree: inTree ? 'present' : 'absent' };
            return { path: item.path, ok: view.vfs === 'matched' && view.sandbox === 'matched' && (inTree || item.hidden), ...view,
              tree: inTree ? 'present' : item.hidden ? 'omits hidden files' : 'absent' };
          });
          if (observed.every(view => view.ok)) {
            const verification = new Map(items.map(item => [item.path, !after ? null
              : item.del ? 'tree-vfs-sandbox-delete-matched' : item.hidden ? 'vfs-sandbox-matched'
                : item.releaseAsset ? 'tree-vfs-sandbox-release-matched' : 'tree-vfs-sandbox-matched']));
            // As in a single write: the editor is a bonus view, compared only when it already shows one of these
            // files, before the first write against the original and after the last against the target.
            const eligible = items.filter(item => wanted(item) !== null && !item.hidden && !item.releaseAsset);
            if (!eligible.length) return verification;
            try {
              const editor = await this._editor({ type: 'inspect' }, deadline);
              const target = editor.editorCount > 0 ? eligible.find(item => item.path === editor.editorPath) : null;
              if (target) {
                const want = wanted(target);
                const current = await this._editor({ type: 'read-mounted', path: target.path }, deadline);
                const same = current.content === want ? 'matched'
                  : sameIgnoringLineEndings(current.content, want) ? 'matched-lf' : 'different';
                if (same === 'different') editorDisagreed.add(target.path);
                else {
                  editorDisagreed.delete(target.path);
                  if (after) verification.set(target.path, same === 'matched' ? 'editor-tree-vfs-sandbox-matched' : 'editor-lf-tree-vfs-sandbox-matched');
                }
              }
              if (!editorDisagreed.size) return verification;
            } catch { /* the editor view is unavailable this round; the next round asks again, as a single write does */ }
            for (const view of observed) if (editorDisagreed.has(view.path)) Object.assign(view, { editor: 'different', ok: false });
          }
          await this._bounded(() => new Promise(resolve => setTimeout(resolve, 100)), deadline);
        }
      });
    } catch (cause) {
      if (!observed || !['Make operation timed out.', 'Timed out while reading the Make file tree.'].includes(cause.message)) throw cause;
      const first = observed.find(view => !view.ok) ?? observed[0];
      const views = Object.entries(first).filter(([name]) => name !== 'path' && name !== 'ok').map(([name, value]) => `${name} ${value}`).join(', ');
      const error = new Error(`Make read-back for ${first.path} timed out before every view agreed (${views}); ` +
        `${observed.filter(view => !view.ok).length} of ${observed.length} file(s) had not agreed.`);
      error.observed = observed;
      throw error;
    }
  }

  // Many writes and deletes as one operation instead of one full durable
  // operation per file: the tree is scanned once before and once after, the
  // files' current content is read concurrently, the writes go one at a time in
  // the given order, every file's bytes are read back from the client VFS and
  // the sandbox, and Make's change tracker settles once for the whole set.
  //
  // items: ordered { path, content } writes and { path, delete: true } deletes,
  // each with its own expectedSha256 (required for an existing file or a delete,
  // forbidden for a new file); { releaseAsset: true } as in writeDurable. At most
  // 25 files (see make-batch.js). Dependency files and VENDOR.json are refused:
  // they are written one at a time. Returns, in order, what writeDurable /
  // deleteDurable would: { path, changed, sha256, backupPath, verification, ... }.
  //
  // Every sha256 precondition, the sandbox pre-read, the editor view and the
  // new-file/delete ancestor proof run before the first write, and every file's
  // backup is made before it; a changed file refuses the whole batch, and the
  // page-side expectedContent guard refuses one that changes later. After the
  // first write any failure, including a cleanup failure after a complete
  // batch, carries error.batchWritesStarted = true, error.completedWrites (read
  // back and equal) and error.uncertainWrites (may have landed); nothing is
  // written again. A failure of the write loop or of the read-back after it,
  // other than a page refusal, also carries error.batchTracker for
  // confirmDurableBatch and, when the read-back timed out, error.observed (the
  // last view of each file).
  writeDurableBatch(items, { baseFolders = [], backupDir = join(homedir(), '.figma-cli', 'make-backups') } = {}) {
    const plan = batchPlan(items);
    // What this call knows once its first write is sent, for a failure that
    // _operation raises after the callback (focus-emulation cleanup) and so
    // carries no batch fields of its own.
    const sent = { started: false, results: null, uncertain: () => [] };
    return this._writeDurableBatch(plan, { baseFolders, backupDir }, sent).catch(error => {
      if (sent.started && !error.batchWritesStarted) {
        error.batchWritesStarted = true;
        error.completedWrites = sent.results ? sent.results.filter(result => result.changed) : [];
        error.uncertainWrites = sent.results ? [] : sent.uncertain();
      }
      throw error;
    });
  }

  _writeDurableBatch(plan, { baseFolders, backupDir }, sent) {
    return this._operation(async deadline => {
      const ui = await this._ensureCode(deadline);
      if (ui.busy || ui.offline || ui.readOnly === true) throw new Error('Make editor is busy, offline or read-only.');
      const before = requireGitMode((await this._driftState(deadline)).state, {});
      const state = [];
      for (const item of plan) {
        const existing = await this._durable({ type: 'read', path: item.path }, deadline);
        const originalSha256 = existing.exists ? sha256(existing.content) : null;
        if (item.del) {
          if (!existing.exists || originalSha256 !== item.expectedSha256) throw new Error(`Make source is missing or changed; delete refused: ${item.path}.`);
        } else {
          if (existing.exists !== (item.expectedSha256 != null)) throw new Error(`Expected SHA-256 is required for an existing file and forbidden for a new file: ${item.path}.`);
          if (existing.exists && originalSha256 !== item.expectedSha256) throw new Error(`Make source changed; SHA-256 does not match: ${item.path}.`);
        }
        state.push({ ...item, original: existing.exists ? existing.content : null, originalSha256,
          unchanged: !item.del && existing.exists && existing.content === item.content });
      }
      const treeState = {};
      await this._agreeBatch(state, 'before', deadline, { treeState, baseFolders });
      const changed = state.filter(item => !item.unchanged);
      const unchangedResult = item => ({ fileKey: this.fileKey, path: item.path, changed: false, sha256: item.originalSha256, verification: 'unchanged' });
      if (!changed.length) return state.map(unchangedResult);
      // Make's tracker must list the union of what was pending and what these files change.
      const expected = new Set(before.pendingPaths);
      const listed = new Map();
      for (const item of changed) {
        const tracker = await this._pendingAfterMutation(before, item.path, item.del ? null : item.content, deadline, {});
        listed.set(item, tracker.expectedPaths.includes(item.path));
        if (listed.get(item)) expected.add(item.path); else expected.delete(item.path);
      }
      // The tracker's list once only `subset` of the changed files landed, for confirmDurableBatch.
      const trackerFor = subset => {
        const paths = new Set(before.pendingPaths);
        for (const item of subset) if (listed.get(item)) paths.add(item.path); else paths.delete(item.path);
        return { before, expectedPaths: [...paths].sort() };
      };
      for (const item of changed) {
        item.backupPath = item.original === null ? null : await this._bounded(() => this._backup(item.path, item.original, {
          backupDir, operation: item.del ? 'durable-delete' : 'durable-write', ...(item.del ? {} : { replacementSha256: sha256(item.content) }),
        }), deadline);
      }
      const immediate = requireGitMode((await this._driftState(deadline)).state, {});
      if (immediate.savedVersion !== before.savedVersion || JSON.stringify(immediate.pendingPaths) !== JSON.stringify(before.pendingPaths)) {
        throw pendingChanged('batch write');
      }
      const resultOf = (item, verification) => (item.del
        ? { fileKey: this.fileKey, path: item.path, changed: true, beforeSha256: item.originalSha256, sha256: null,
          backupPath: item.backupPath, verification, persistence: 'pending-version' }
        : { fileKey: this.fileKey, path: item.path, changed: true, beforeSha256: item.originalSha256, sha256: sha256(item.content),
          bytes: Buffer.byteLength(item.content), backupPath: item.backupPath, verification, persistence: 'pending-version' });
      const uncertainOf = item => ({ fileKey: this.fileKey, path: item.path, op: item.del ? 'delete' : item.original === null ? 'add' : 'modify',
        beforeSha256: item.originalSha256, backupPath: item.backupPath });
      // The batch's own reading of "what may have landed": every accepted file
      // whose client VFS and sandbox now hold the target is confirmed.
      const agreeing = async items => {
        const target = item => (item.del ? null : item.content);
        const views = await this._withBatchBridges(items, target, deadline,
          bridges => this._batchReads(items, target, bridges, deadline));
        return items.filter((_, index) => views[index].vfs === (items[index].del ? 'absent' : 'matched') &&
          views[index].sandbox === (items[index].del ? 'absent' : 'matched'));
      };
      sent.uncertain = () => changed.map(uncertainOf);
      const failed = async (message, { accepted, inFlight = null, cause, refused = null }) => {
        let confirmed = [];
        try { confirmed = await agreeing(accepted); } catch { /* every accepted file stays uncertain */ }
        const error = new Error(message);
        error.batchWritesStarted = true;
        error.completedWrites = confirmed.map(item => resultOf(item, 'vfs-sandbox-matched-after-uncertain-write'));
        error.uncertainWrites = [...accepted.filter(item => !confirmed.includes(item)), ...(inFlight ? [inFlight] : [])].map(uncertainOf);
        if (!refused) error.batchTracker = trackerFor([...accepted, ...(inFlight ? [inFlight] : [])]);
        if (cause?.observed) error.observed = cause.observed;
        return error;
      };
      const accepted = [];
      let refused = null;
      let inFlight = null;
      sent.started = true;
      try {
        for (const item of changed) {
          inFlight = item;
          const reply = await this._durable({ type: item.del ? 'delete' : 'write', path: item.path,
            ...(item.del ? {} : { content: item.content }), expectedContent: item.original }, deadline);
          if (reply?.refused) { refused = item; inFlight = null; throw new Error(reply.refused); }
          accepted.push(item);
          inFlight = null;
        }
      } catch (cause) {
        throw await failed(refused
          ? `Make refused the batch write at ${refused.path}: ${cause.message} ${accepted.length} of ${changed.length} file(s) were written before it.`
          : `Make durable batch write outcome is uncertain: ${cause.message}. Inspect before retrying.`, { accepted, inFlight, cause, refused });
      }
      let verification;
      try {
        verification = await this._agreeBatch(state, 'after', deadline, { expectedChange: {
          beforeEntries: treeState.entries, beforeRows: treeState.rows,
          writtenPaths: changed.filter(item => !item.del && item.original === null && !item.hidden).map(item => item.path),
          removedPaths: changed.filter(item => item.del && !item.hidden).map(item => item.path) } });
      } catch (cause) {
        throw await failed(`Make durable batch write outcome is uncertain: ${cause.message}. Inspect before retrying.`, { accepted, cause });
      }
      try {
        let waited = false;
        await this._settleTracker(before, [...expected], deadline, { onWait: () => { waited = true; } });
        // As after any single write that had to wait: both views must still hold the confirmed content.
        if (waited && (await agreeing(changed)).length !== changed.length) throw contentChanged();
      } catch (error) {
        error.batchWritesStarted = true;
        error.completedWrites = changed.map(item => resultOf(item, verification.get(item.path)));
        error.uncertainWrites = [];
        throw error;
      }
      sent.results = state.map(item => (item.unchanged ? unchangedResult(item) : resultOf(item, verification.get(item.path))));
      return sent.results;
    }, { durable: true });
  }

  // Check planned hashes against the sandbox inventory, and for override text
  // paths retain the client content for a second check at createVersion.
  async _requirePlannedContent(status, plannedContent, checkClient = false) {
    const sha = status.workingSha256 ?? new Map();
    const wrong = [];
    const unread = [];
    const read = [];
    const protectedFiles = [];
    for (const [path, planned] of plannedContent) {
      if ((checkClient || sha.has(path)) && (sha.get(path) ?? null) !== planned) wrong.push(path);
      if (checkClient && status.workingText?.get(path) === false) continue;
      if (checkClient || (!sha.has(path) && (planned !== null || treeHidden(path)))) read.push([path, planned]);
    }
    if (read.length) {
      await this._operation(async deadline => {
        for (const [path, planned] of read) {
          let vfs;
          try { vfs = await this._durable({ type: 'read', path }, deadline); } catch { vfs = null; }
          if (!vfs || typeof vfs.exists !== 'boolean') unread.push(path);
          else if ((vfs.exists ? sha256(vfs.content) : null) !== planned) wrong.push(path);
          else if (checkClient) protectedFiles.push({ path, expectedContent: vfs.exists ? vfs.content : null });
        }
      });
    }
    if (unread.length) throw new Error(`Make could not read back ${JSON.stringify(unread.sort())} to confirm their content against the plan; version refused.`);
    if (wrong.length) throw new Error(`Make holds content that differs from the plan in ${wrong.length} path(s) ${JSON.stringify(wrong.sort().slice(0, 20))}; version refused.`);
    return protectedFiles;
  }

  // Make does not list these paths as pending, so their bytes are captured
  // from both the client VFS and the session sandbox, which must agree.
  async _unlistedSnapshot(paths, deadline) {
    if (!paths.length) return [];
    const files = [];
    const bridge = await this._fileBridge(deadline);
    try {
      for (const path of paths) {
        const vfs = await this._durable({ type: 'read', path }, deadline);
        const sandbox = await this._bridgeRead(bridge, path);
        if (!vfs.exists || vfs.content !== sandbox.content) {
          throw new Error(`Make client VFS and sandbox disagree for unlisted path ${path}.`);
        }
        files.push({ path, sha256: sha256(vfs.content) });
      }
    } finally { await bridge.dispose(); }
    return files;
  }

  async _vfsBlobs(paths, deadline) {
    const blobs = new Map();
    for (const path of paths) {
      try {
        const vfs = await this._durable({ type: 'read', path }, deadline);
        blobs.set(path, vfs?.exists === true && typeof vfs.content === 'string' ? gitBlobSha(Buffer.from(vfs.content)) : null);
      } catch (error) { blobs.set(path, error); }
    }
    return blobs;
  }

  // Every saver ends in saveVersion or saveCheckedVersion. Both attempt the
  // chat entry Make needs for comments after their own checks (make-comment-entry.js).
  saveVersion(title, expectedPaths) {
    saveRequest(title, expectedPaths);
    return saveWithEntry(this, () => this._saveVersion(title, expectedPaths));
  }

  commentEntryStatus(options) { return commentEntryStatus(this, options); }

  repairCommentEntry(options) { return repairCommentEntry(this, options); }

  // The full file maps of saved commits, read from the sandbox git objects.
  _flatTrees(commits) {
    return this._operation(async deadline => {
      const bridge = await this._fileBridge(deadline);
      try {
        const reader = this._sandboxGit(bridge);
        const flats = [];
        for (const commit of commits) flats.push(await reader.flatten(await reader.commitTree(commit)));
        return flats;
      } finally { await bridge.dispose(); }
    });
  }

  async _saveVersion(title, expectedPaths) {
    let proof = null;
    let saved = null;
    let residue = null;
    const created = cause => {
      const error = new Error(`Make version ${saved.versionNumber} (${saved.gitSha}) was created but the clean baseline or unlisted-file read-back was not observed: ${cause.message}. Do not retry the save.`);
      error.version = saved;
      return error;
    };
    const attempt = () => this._operation(async deadline => {
      const ui = await this._ensureCode(deadline);
      if (ui.busy || ui.offline || ui.readOnly === true) throw new Error('Make editor is busy, offline or read-only.');
      const initial = requireGitMode((await this._driftState(deadline)).state);
      const stale = proof?.savedVersion === initial.savedVersion ? [...proof.blobs.keys()] : [];
      // Foreign paths are never a settling condition for a save.
      if (initial.pendingPaths.some(path => !expectedPaths.includes(path) && !stale.includes(path))) {
        if (!proof) return null;
        requireExactPending(initial, [...expectedPaths, ...stale]);
      }
      const before = await this._settleTracker(initial, [...expectedPaths, ...stale], deadline,
        { optionalPaths: [...UNLISTED_PERSISTED_PATHS, ...stale], initial });
      const listedStale = stale.filter(path => before.pendingPaths.includes(path));
      const { listed: changedFiles, unlisted } = requireExactPending(before, [...expectedPaths, ...listedStale]);
      const unlistedFiles = await this._unlistedSnapshot(unlisted, deadline);
      const vfs = await this._vfsBlobs(listedStale, deadline);
      const unreadable = listedStale.filter(path => vfs.get(path) instanceof Error);
      if (unreadable.length) {
        throw new Error(`Make client VFS could not be read for ${JSON.stringify(unreadable)} (${vfs.get(unreadable[0]).message}); version refused.`);
      }
      const edited = listedStale.filter(path => vfs.get(path) !== proof.blobs.get(path));
      if (edited.length) throw new Error(`Make lists ${JSON.stringify(edited)} as pending and its client VFS does not hold the saved content; version refused.`);
      let version;
      try { version = await this._durable({ type: 'save', title, expectedPaths: changedFiles, expectedGitSha: before.savedVersion }, deadline); }
      catch (cause) { throw new Error(`Make version outcome is uncertain: ${cause.message}. Inspect versions before retrying.`); }
      if (version?.refused) throw new Error(version.refused);
      if (typeof version?.id !== 'string' || !version.id || !Number.isSafeInteger(version.versionNumber) ||
          !/^[a-f0-9]{40}$/.test(version.gitSha || '')) throw new Error('Make version response is incomplete; inspect versions before retrying.');
      saved = { fileKey: this.fileKey, title, threadId: version.threadId, versionId: version.id, versionNumber: version.versionNumber,
        gitSha: version.gitSha, previousGitSha: before.savedVersion, changedFiles,
        ...(unlistedFiles.length ? { unlistedFiles } : {}) };
      try {
        let since;
        for (;;) {
          const after = (await this._driftState(deadline)).state;
          const ready = after?.mode === 'git' && after.hasBaseline && !after.isLoading && !after.error &&
            after.savedVersion === version.gitSha;
          if (ready && after.pendingCount === 0) { residue = null; break; }
          const left = ready && Array.isArray(after.pendingPaths) && after.pendingCount === after.pendingPaths.length &&
            after.pendingPaths.every(path => changedFiles.includes(path)) ? JSON.stringify(after.pendingPaths) : null;
          if (left !== residue) { residue = left; since = Date.now(); }
          else if (left && Date.now() - since >= 2000) break;
          await this._bounded(() => new Promise(resolve => setTimeout(resolve, 100)), deadline);
        }
        if (!unlistedFiles.length) return { ...saved, verification: 'saved-version-clean-pending' };
        const afterUnlisted = await this._unlistedSnapshot(unlisted, deadline);
        if (JSON.stringify(afterUnlisted) !== JSON.stringify(unlistedFiles)) {
          throw new Error(`unlisted files changed across the save: ${unlisted.join(', ')}`);
        }
        return { ...saved, verification: 'saved-version-clean-pending; unlisted-post-save-read-matched' };
      } catch (cause) { throw created(cause); }
    });
    let result = await attempt();
    if (result === null) {
      const status = await this.projectStatus({ pendingContent: true });
      const pending = classifyPending(status);
      proof = { savedVersion: status.persistence?.savedVersion,
        blobs: new Map(pending.stalePaths.filter(path => !expectedPaths.includes(path))
          .map(path => [path, status.makeFlat.get(path).blob])) };
      result = await attempt();
    }
    if (!residue) return result;
    try {
      const status = await this.projectStatus({ pendingContent: true });
      const pending = classifyPending(status);
      if (status.persistence?.savedVersion !== saved.gitSha || !pending.verified || pending.pendingPaths.length) {
        throw new Error(`Make still lists ${JSON.stringify(status.persistence?.pendingPaths ?? null)} without a saved-content match`);
      }
      return result;
    } catch (cause) { throw created(cause); }
  }

  // The first version of a git-mode file that has never been saved. Make lists
  // no pending files without a baseline. Earlier Make sandboxes committed writes;
  // checkpoint sandboxes observed in December 2026 keep HEAD at sourceCommit,
  // so the expected set is checked against the working copy's difference from
  // `since`, a sandbox commit the caller read before writing. The saved tree
  // must equal the working tree that check read.
  saveFirstVersion(title, expectedPaths, { since } = {}) {
    return this.saveCheckedVersion(title, expectedPaths, { firstVersion: true, since });
  }

  // Save a version whose content is checked as a tree, not through Make's
  // pending list. Make lists no pending files before its first version, and it
  // never lists paths under a dot folder such as .figma-cli/ (scratch probe,
  // 2026-10-14). The expected set must equal the working copy's difference
  // from the base: the saved version's tree, the first-version `since` commit,
  // or the pinned sandbox head for an override. The saved tree must equal the
  // working tree this check read. Normal saves allow only verified checkpoint
  // additions pending; with `listed` (deploy), createVersion gets Make's list. An override
  // additionally checks the full working-copy diff against its reviewed plan.
  // `makeManaged` (make mode and normal deploy saves only) leaves Make's own
  // .figma/make/ config out of that diff: createVersion carries Make's working
  // copy of it, and those callers never write it.
  // `plannedContent` (deploy) maps every planned path to the sha256 it must hold
  // (null for a delete). Make's pending list is never the proof of a path's
  // content: before createVersion each one is checked against the working copy
  // read just now, so a path Make does not list (an unchanged-looking config
  // file) still has to equal the plan byte for byte. An override maps the
  // protected paths its reviewed plan recorded instead.
  async saveCheckedVersion(title, expectedPaths, options = {}) {
    saveRequest(title, expectedPaths);
    if (options.firstVersion && !/^[a-f0-9]{40}$/.test(options.since || '')) {
      throw new Error('--first-version requires --since <commit>: the sandbox head make status reported before the writes.');
    }
    return saveWithEntry(this, () => this._saveCheckedVersion(title, expectedPaths, options));
  }

  async _saveCheckedVersion(title, expectedPaths, { firstVersion = false, since, listed = false, overrideMake, makeManaged = false, verifiedContent, landedContent, plannedContent }) {
    let before = await this.projectStatus({ classifyText: !!overrideMake && !!plannedContent });
    if (listed) before = await this.settleCheckedStatus(before, { overrideMake, plannedPaths: expectedPaths, verifiedContent, landedContent });
    const protectedFiles = plannedContent ? await this._requirePlannedContent(before, plannedContent, !!overrideMake) : [];
    const state = requireGitMode(before.persistence, { firstVersion, overrideMake });
    if (overrideMake) await this._operation(async deadline => {
      const bridge = await this._fileBridge(deadline);
      try {
        if (!await this._sandboxGit(bridge).reaches(before.head, overrideMake.head)) {
          throw new Error('Pinned Make sandbox head is not an ancestor before override save.');
        }
      } finally { await bridge.dispose(); }
    });
    if (firstVersion && before.treeSource !== 'sandbox-head') throw new Error('Make sandbox HEAD was not the comparison base; first version refused.');
    if (!firstVersion && !overrideMake) {
      if (before.treeSource !== 'saved-version') throw new Error('Make saved version was not the comparison base; version refused.');
      const savedAdds = savedCheckpointAdds(before);
      const others = (listed ? state.pendingPaths.filter(path => !expectedPaths.includes(path)) : state.pendingPaths)
        .filter(path => !savedAdds.has(path));
      if (others.length) {
        throw new Error(`Make lists other pending changes; expected ${listed ? 'only the expected paths' : 'none'}, found ${JSON.stringify(others)}.`);
      }
    }
    const baseFlat = !firstVersion && !overrideMake ? before.makeFlat : await this._operation(async deadline => {
      const bridge = await this._fileBridge(deadline);
      try {
        const reader = this._sandboxGit(bridge);
        const base = overrideMake ? overrideMake.head : since;
        if (!await reader.reaches(before.head, base)) {
          throw new Error(`Commit ${base} is not in the sandbox history of HEAD ${before.head}; version refused.`);
        }
        return await reader.flatten(await reader.commitTree(base));
      } finally { await bridge.dispose(); }
    });
    // A deploy save (listed or override) compares content, and skips paths the
    // working-copy inventory never reads (a tracked .npmrc).
    const deploySave = listed || !!overrideMake;
    const notRead = deploySave ? notInventoried(before.workingFlat) : () => false;
    const unread = makeManaged ? path => isMakeManaged(path) || notRead(path) : notRead;
    const changedFiles = requireFirstVersionPending(baseFlat, before.workingFlat, overrideMake?.expectedDiff || expectedPaths,
      { contentOnly: deploySave, skip: unread });
    if (overrideMake && expectedPaths.some(path => !overrideMake.allowedPaths.includes(path))) {
      throw new Error('Override save paths differ from the reviewed receipt.');
    }
    const saved = await this._operation(async deadline => {
      const ui = await this._ensureCode(deadline);
      if (ui.busy || ui.offline || ui.readOnly === true) throw new Error('Make editor is busy, offline or read-only.');
      const now = requireGitMode((await this._driftState(deadline)).state, { firstVersion, overrideMake });
      if (JSON.stringify(now) !== JSON.stringify(state)) {
        throw new Error(`Make state changed before the ${firstVersion ? 'first ' : ''}version.`);
      }
      const bridge = await this._fileBridge(deadline);
      try {
        const reader = this._sandboxGit(bridge);
        if (overrideMake ? !await reader.reaches(await reader.head(), overrideMake.head) : await reader.head() !== before.head) {
          throw new Error(`Make sandbox HEAD changed before the ${firstVersion ? 'first ' : ''}version.`);
        }
      } finally { await bridge.dispose(); }
      let created;
      try {
        created = await this._durable({ type: 'save', ...(firstVersion ? { firstVersion: true } : {}),
          ...(overrideMake ? { overrideMake: { ...overrideMake, savedFiles: undefined } } : {}), title,
          ...(overrideMake ? { protectedFiles } : {}),
          expectedPaths: listed ? state.pendingPaths : [],
          expectedGitSha: firstVersion ? null : state.savedVersion }, deadline);
      }
      catch (cause) { throw uncertainSave(`Make version outcome is uncertain: ${cause.message}. Inspect versions before retrying.`); }
      if (created?.refused) throw new Error(created.refused);
      if (typeof created?.id !== 'string' || !created.id || !Number.isSafeInteger(created.versionNumber) ||
          !/^[a-f0-9]{40}$/.test(created.gitSha || '')) throw uncertainSave('Make version response is incomplete; inspect versions before retrying.');
      return { fileKey: this.fileKey, title, threadId: created.threadId, ...(firstVersion ? { firstVersion: true } : {}), versionId: created.id,
        versionNumber: created.versionNumber, gitSha: created.gitSha, previousGitSha: firstVersion ? null : state.savedVersion,
        ...(firstVersion ? { since } : {}), sandboxHead: before.head, changedFiles, workingTree: before.workingTree };
    });
    try {
      const deadline = Math.min(Date.now() + this.timeoutMs, this.deadline);
      let after;
      let ahead = null;
      for (;;) {
        const pointer = (await this._operation(limit => this._driftState(limit))).state;
        if (pointer?.mode === 'git' && pointer.hasBaseline && !pointer.isLoading && !pointer.error &&
            pointer.savedVersion === saved.gitSha) {
          after = await this.projectStatus();
          if (after.persistence?.savedVersion === saved.gitSha) {
            const baseline = savedBaseline(after);
            if (baseline.ok) break;
            if (baseline.code !== 'DEPLOY_MAKE_AHEAD' || !savedHead(after).ok) {
              throw Object.assign(new Error(baseline.reason), { code: baseline.code });
            }
            ahead = baseline;
          }
        }
        if (Date.now() >= deadline) {
          throw ahead ? Object.assign(new Error(ahead.reason), { code: ahead.code }) : new Error('Make operation timed out.');
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (after.treeSource !== 'saved-version' || after.persistence?.savedVersion !== saved.gitSha) {
        throw new Error('the saved version is not the baseline Make reports');
      }
      // A deploy compares content: listing exposes no file mode, so a file
      // Make rewrote itself (its own reinstall of pnpm-lock.yaml) can keep
      // 100755 where the working tree guessed 100644 (scratch, 2026-10-15).
      const contentDiffers = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter(path => !unread(path) && a.get(path)?.blob !== b.get(path)?.blob);
      const expectedTree = deploySave ? before.workingTree : treeWithBaseModes(before.workingFlat, baseFlat);
      const differs = deploySave
        ? contentDiffers(after.makeFlat, before.workingFlat).length || contentDiffers(after.workingFlat, after.makeFlat).length
        : after.makeTree !== expectedTree || after.workingTree !== after.makeTree;
      if (differs) throw new Error(`saved tree ${after.makeTree} differs from the checked working tree ${expectedTree}`);
      const modeOnly = listed || !deploySave ? [...after.makeFlat].filter(([path, entry]) => before.workingFlat.get(path)?.mode !== entry.mode).map(([path]) => path).sort() : [];
      return { ...saved, tree: after.makeTree, ...(modeOnly.length ? { modeOnly } : {}),
        verification: `${firstVersion ? 'first-version' : 'saved-version'}-clean-baseline; saved-${deploySave ? 'content' : 'tree'}-matched` };
    } catch (cause) {
      const error = new Error(`Make version ${saved.versionNumber} (${saved.gitSha}) was created but its baseline or tree was not verified: ${cause.message}. Do not retry the save.`);
      error.version = saved;
      if (cause.code) error.code = cause.code;
      throw error;
    }
  }

  // Reload only this Make tab, then wait for the new document's Make state:
  // what a later session sees, rather than this page's in-memory copy.
  reloadPage({ allowError = false } = {}) {
    return this._operation(async deadline => {
      const nonce = randomUUID();
      await this._evaluate(`(() => { window.__figmaCliReload = ${JSON.stringify(nonce)}; return true; })()`, deadline);
      await this._bounded(() => this.transport.send('Page.reload', {}, { timeoutMs: this._remaining(deadline) }), deadline);
      for (;;) {
        await this._bounded(() => new Promise(resolve => setTimeout(resolve, 250)), deadline);
        let state = null;
        try {
          const fresh = await this._evaluate(`window.__figmaCliReload !== ${JSON.stringify(nonce)} && document.readyState === 'complete'`, deadline);
          if (fresh === true) state = (await this._driftState(deadline)).state;
        } catch (error) {
          // The old document's context is destroyed while the page navigates.
          if (error.message === 'Make operation timed out.') throw error;
        }
        if (state && !state.isLoading && (allowError || !state.error)) return { reloaded: true, persistence: state };
      }
    });
  }

  // A fresh document can report persistence before its code panel and agent
  // filesystem socket are usable. Probe one tiny sandbox file before verify.
  probeFilesystemReady() {
    return this._operation(async deadline => {
      await this._ensureCode(deadline);
      const bridge = await this._fileBridge(deadline);
      try { await this._bridgeReadBytes(bridge, '.git/HEAD'); }
      finally { await bridge.dispose(); }
    });
  }

  // Bound each renderer/socket batch independently. Large kits can take more
  // than one command timeout in total, but no Runtime.callFunctionOn owns the
  // whole tree. Version/pending state is checked at every batch boundary.
  inventoryVendor(root = 'src/vendor/atomic-aui', options = {}) {
    return this._retryClosedSocket(() => this._inventoryVendor(root, options));
  }

  async _inventoryVendor(root, { includeBytes = false, batchSize = 24 } = {}) {
    sourcePath(root);
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 64) throw new Error('Inventory batch size must be 1–64.');
    const directories = [root];
    const files = [];
    const seenDirectories = new Set();
    const inventory = new Map();
    const contents = new Map();
    let baseline;
    while (directories.length || files.length) {
      await this._operation(async deadline => {
        const state = (await this._driftState(deadline)).state;
        if (baseline !== undefined && JSON.stringify(state) !== JSON.stringify(baseline)) throw inventoryChanged('Make state changed during inventory.', baseline, state);
        if (baseline === undefined) baseline = state;
        const bridge = await this._fileBridge(deadline);
        try {
          let count = 0;
          // Folders, then files, are requested READ_CONCURRENCY at a time and
          // applied in queue order (see _inventoryProject).
          while (count < batchSize && (directories.length || files.length)) {
            const room = batchSize - count;
            if (directories.length) {
              const wave = directories.splice(0, Math.min(room, directories.length));
              for (const directory of wave) {
                if (seenDirectories.has(directory)) throw new Error(`Make directory was listed twice: ${directory}`);
                seenDirectories.add(directory);
              }
              const listed = await mapLimit(wave, READ_CONCURRENCY, async directory => {
                const remotePath = `code/${directory}`;
                const reply = await bridge.invoke('function(type, data, id) { return this.request(type, data, id); }', [
                  'fs/dir/list', { path: remotePath, includeHidden: true }, randomUUID(),
                ]);
                if (reply?.success !== true || reply.data?.path !== remotePath || !Array.isArray(reply.data.files)) {
                  throw new Error(`Make directory listing is unavailable: ${directory}`);
                }
                const names = new Set();
                return reply.data.files.map(entry => {
                  const name = sourcePath(entry?.name);
                  if (name.includes('/') || entry.path !== name || names.has(name) ||
                      (entry.isFile === true) === (entry.isDirectory === true)) {
                    throw new Error(`Make directory listing is ambiguous: ${directory}`);
                  }
                  names.add(name);
                  return { path: `${directory}/${name}`, isDirectory: entry.isDirectory, size: entry.size };
                });
              });
              wave.forEach((directory, index) => {
                for (const { path, isDirectory, size } of listed[index]) {
                  if (isDirectory) directories.push(path);
                  else files.push({ path, size });
                }
                if (seenDirectories.size + inventory.size + directories.length + files.length > this.maxEntries) {
                  throw new Error('Make drift inventory exceeds the entry limit.');
                }
              });
              count += wave.length;
            } else {
              const wave = files.splice(0, Math.min(room, files.length));
              const reads = await mapLimit(wave, READ_CONCURRENCY, async ({ path, size }) => {
                const bytes = await this._bridgeReadBytes(bridge, path);
                if (Number.isSafeInteger(size) && bytes.length !== size) throw new Error(`Make file changed during inventory: ${path}`);
                return bytes;
              });
              wave.forEach(({ path }, index) => {
                const bytes = reads[index];
                const relative = path.slice(root.length + 1);
                if (inventory.has(relative)) throw new Error(`Duplicate Make file: ${path}`);
                inventory.set(relative, { path: relative, bytes: bytes.length, sha256: digest(bytes) });
                if (includeBytes) contents.set(relative, bytes);
                if (seenDirectories.size + inventory.size + directories.length + files.length > this.maxEntries) {
                  throw new Error('Make drift inventory exceeds the entry limit.');
                }
              });
              count += wave.length;
            }
          }
        } finally { await bridge.dispose(); }
        const after = (await this._driftState(deadline)).state;
        if (JSON.stringify(after) !== JSON.stringify(baseline)) throw inventoryChanged('Make state changed during inventory.', baseline, after);
      });
    }
    return { inventory, contents, state: baseline, batches: Math.ceil((seenDirectories.size + inventory.size) / batchSize) };
  }

  // Project-root inventory for the git tree hash. It lists every file under
  // the Make project root, hidden ones included, minus what Make's sandbox git
  // excludes: .git, the PROJECT_EXCLUDES baseline, .git/info/exclude (passed
  // in as `exclude`) and each folder's .gitignore. As in git, a tracked path is
  // kept even when an ignore rule matches it; the baseline always wins. An
  // untracked node_modules folder is skipped. Excluded files are never read.
  // Version/pending state is bracketed per batch, as for inventoryVendor.
  inventoryProject(options = {}) {
    return this._retryClosedSocket(() => this._retryTrackerInventory(() => this._inventoryProject(options)));
  }

  async _inventoryProject({ includeBytes = false, classifyText = false, batchSize = 24, tracked = [], exclude = null } = {}) {
    const keep = typeof includeBytes === 'function' ? includeBytes : () => includeBytes === true;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 64) throw new Error('Inventory batch size must be 1–64.');
    const list = async (bridge, directory) => {
      const remotePath = directory ? `code/${directory}` : 'code';
      const reply = await bridge.invoke('function(type, data, id) { return this.request(type, data, id); }', [
        'fs/dir/list', { path: remotePath, includeHidden: true }, randomUUID(),
      ]);
      if (reply?.success !== true || reply.data?.path !== remotePath || !Array.isArray(reply.data.files)) {
        throw new Error(`Make directory listing is unavailable: ${directory || '(project root)'}`);
      }
      const names = new Set();
      return reply.data.files.map(entry => {
        const name = sourcePath(entry?.name);
        if (name.includes('/') || entry.path !== name || names.has(name) ||
            (entry.isFile === true) === (entry.isDirectory === true)) {
          throw new Error(`Make directory listing is ambiguous: ${directory || '(project root)'}`);
        }
        // VS Code FileType.SymbolicLink; Make reports no link target to hash.
        if (Number.isInteger(entry.type) && (entry.type & 64)) throw new Error(`Make symbolic links are unsupported: ${directory ? `${directory}/` : ''}${name}`);
        names.add(name);
        return { name, isDirectory: entry.isDirectory === true, size: entry.size };
      });
    };
    const hard = parseIgnore(PROJECT_EXCLUDES.join('\n'));
    const trackedFiles = new Set(tracked);
    const trackedFolders = new Set([...trackedFiles].flatMap(path => path.split('/').slice(0, -1)
      .map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
    const directories = [{ path: '', rules: exclude ? parseIgnore(exclude.toString('utf8')) : [], ignored: false }];
    const files = [];
    const seenDirectories = new Set();
    const inventory = new Map();
    const contents = new Map();
    const excluded = [];
    let baseline;
    while (directories.length || files.length) {
      await this._operation(async deadline => {
        const state = (await this._driftState(deadline)).state;
        if (baseline !== undefined && JSON.stringify(state) !== JSON.stringify(baseline)) throw inventoryChanged('Make state changed during inventory.', baseline, state);
        if (baseline === undefined) baseline = state;
        const bridge = await this._fileBridge(deadline);
        try {
          let count = 0;
          // The queued folders (or, once none are queued, files) of this batch
          // are requested READ_CONCURRENCY at a time and applied in queue
          // order, so the queues, the output and every check equal the
          // one-at-a-time walk's. A wave never holds more than the batch has room for.
          while (count < batchSize && (directories.length || files.length)) {
            const room = batchSize - count;
            if (directories.length) {
              const wave = directories.splice(0, Math.min(room, directories.length));
              for (const { path: directory } of wave) {
                if (seenDirectories.has(directory)) throw new Error(`Make directory was listed twice: ${directory}`);
                seenDirectories.add(directory);
              }
              const listed = await mapLimit(wave, READ_CONCURRENCY, async ({ path: directory, rules: inherited }) => {
                const entries = await list(bridge, directory);
                let rules = inherited;
                const ignoreFile = entries.find(entry => entry.name === '.gitignore' && !entry.isDirectory);
                if (ignoreFile && !isIgnored(rules, directory ? `${directory}/.gitignore` : '.gitignore', false)) {
                  rules = [...rules, ...parseIgnore((await this._bridgeReadBytes(bridge, directory ? `${directory}/.gitignore` : '.gitignore')).toString('utf8'), directory)];
                }
                return { entries, rules };
              });
              wave.forEach(({ path: directory, ignored: inIgnored }, index) => {
                const { entries, rules } = listed[index];
                const join = name => directory ? `${directory}/${name}` : name;
                for (const entry of entries) {
                  const path = join(entry.name);
                  const ignored = inIgnored || isIgnored(rules, path, entry.isDirectory);
                  const untrackedModules = entry.isDirectory && entry.name === 'node_modules';
                  const keepTracked = entry.isDirectory ? trackedFolders.has(path) : trackedFiles.has(path);
                  if ((!directory && entry.name === '.git') || isIgnored(hard, path, entry.isDirectory) ||
                      ((ignored || untrackedModules) && !keepTracked)) {
                    excluded.push(entry.isDirectory ? `${path}/` : path);
                    continue;
                  }
                  if (entry.isDirectory) directories.push({ path, rules, ignored });
                  else files.push({ path, size: entry.size });
                }
                if (seenDirectories.size + inventory.size + directories.length + files.length > this.maxEntries) {
                  throw new Error('Make project inventory exceeds the entry limit.');
                }
              });
              count += wave.length;
            } else {
              const wave = files.splice(0, Math.min(room, files.length));
              const reads = await mapLimit(wave, READ_CONCURRENCY, async ({ path, size }) => {
                const bytes = await this._bridgeReadBytes(bridge, path);
                if (Number.isSafeInteger(size) && bytes.length !== size) throw new Error(`Make file changed during inventory: ${path}`);
                return bytes;
              });
              wave.forEach(({ path }, index) => {
                const bytes = reads[index];
                if (inventory.has(path)) throw new Error(`Duplicate Make file: ${path}`);
                let text = true;
                if (classifyText) {
                  try { text = bytes.length <= 2 * 1024 * 1024 && !new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\0'); }
                  catch { text = false; }
                }
                inventory.set(path, { path, bytes: bytes.length, sha256: digest(bytes), blob: gitBlobSha(bytes), ...(classifyText ? { text } : {}) });
                if (keep(path)) contents.set(path, bytes);
                if (seenDirectories.size + inventory.size + directories.length + files.length > this.maxEntries) {
                  throw new Error('Make project inventory exceeds the entry limit.');
                }
              });
              count += wave.length;
            }
          }
        } finally { await bridge.dispose(); }
        const after = (await this._driftState(deadline)).state;
        if (JSON.stringify(after) !== JSON.stringify(baseline)) throw inventoryChanged('Make state changed during inventory.', baseline, after);
      });
    }
    return { inventory, contents, state: baseline, excluded: excluded.sort(), excludeSource: exclude ? '.git/info/exclude' : 'baseline-only',
      batches: Math.ceil((seenDirectories.size + inventory.size) / batchSize) };
  }

  // A sandbox git reader over the filesystem bridge.
  _sandboxGit(bridge) {
    // Make never answers a listing of a missing folder, so each folder is
    // listed only after its parent shows it. '' is .git itself, which the
    // root listing omits, so its absence cannot be proven: any failed
    // listing fails the read.
    const listings = new Map();
    const listDir = async path => {
      if (!listings.has(path)) {
        let names = null;
        const slash = path.lastIndexOf('/');
        if (!path || (await listDir(slash < 0 ? '' : path.slice(0, slash)))?.includes(path.slice(slash + 1))) {
          const remotePath = path ? `code/.git/${path}` : 'code/.git';
          let reply;
          try {
            reply = await bridge.invoke('function(type, data, id) { return this.request(type, data, id); }', [
              'fs/dir/list', { path: remotePath, includeHidden: true }, randomUUID(),
            ]);
          } catch (error) { throw new Error(`Make sandbox git is unavailable: ${remotePath}: ${error.message}`); }
          if (reply?.success !== true || reply.data?.path !== remotePath || !Array.isArray(reply.data.files)) {
            throw new Error(`Make sandbox git is unavailable: ${remotePath} could not be listed.`);
          }
          names = reply.data.files.map(entry => entry.name);
        }
        listings.set(path, names);
      }
      return listings.get(path);
    };
    const readFile = async path => {
      const slash = path.lastIndexOf('/');
      const names = await listDir(slash < 0 ? '' : path.slice(0, slash));
      return names?.includes(path.slice(slash + 1)) ? this._bridgeReadBytes(bridge, `.git/${path}`) : null;
    };
    return new SandboxGit({ readFile, listDir });
  }

  // Read-only inputs for `make status`: the saved version's own tree from the
  // sandbox git objects (exact file modes), the project inventory with that
  // tree's paths kept as tracked, the working-copy tree, the marker and the
  // AI-turn version history.
  projectStatus(options = {}) {
    return this._retryClosedSocket(() => this._retryTrackerInventory(() => this._projectStatus(options)));
  }

  async _projectStatus({ classifyText = false, savedInventory = false, savedProtected, pendingContent = false } = {}) {
    if (savedInventory && typeof savedProtected !== 'function') throw new Error('Saved inventory requires a protected-path matcher.');
    const git = await this._operation(async deadline => {
      const state = (await this._driftState(deadline)).state;
      const history = await this._evaluate(`(${makeVersionHistory.toString()})()`, deadline);
      const bridge = await this._fileBridge(deadline);
      try {
        const reader = this._sandboxGit(bridge);
        const head = await reader.head();
        const headRef = await reader.headRef();
        const savedPointer = /^[a-f0-9]{40}$/.test(state?.savedVersion || '') ? state.savedVersion : null;
        const saved = state?.hasBaseline ? savedPointer : null;
        let savedPointerTree = null;
        let savedMissing = false;
        if (savedPointer && (saved || savedInventory)) {
          try { savedPointerTree = await reader.commitTree(savedPointer); }
          catch (error) {
            if (error.message !== `Make sandbox git object ${savedPointer} is missing.`) throw error;
            savedMissing = true;
          }
        }
        const savedTree = saved ? savedPointerTree : null;
        const tree = savedTree || await reader.commitTree(head);
        const flat = await reader.flatten(tree);
        const exclude = await reader.readFile('info/exclude');
        const savedSha256 = savedInventory ? new Map() : null;
        const savedBlobs = savedInventory ? new Map() : null;
        if (savedSha256 && !savedMissing && savedPointerTree) {
          const savedFlat = saved ? flat : await reader.flatten(savedPointerTree);
          for (const [path, entry] of savedFlat) {
            if (savedProtected(path)) {
              savedBlobs.set(path, entry.blob);
              continue;
            }
            const blob = await reader.object(entry.blob);
            if (blob.type !== 'blob') throw new Error(`Saved Make path is not a file: ${path}`);
            savedSha256.set(path, digest(blob.content));
          }
        }
        const after = (await this._driftState(deadline)).state;
        if (JSON.stringify(after) !== JSON.stringify(state)) throw inventoryChanged('Make state changed while reading its git objects.', state, after);
        const headFlat = savedTree && saved !== head ? await reader.flatten(await reader.commitTree(head)) : flat;
        const checkpoint = savedTree ? await reader.checkpoint(saved) : null;
        return { state, history, head, headRef, checkpoint, tree, flat, headFlat,
          treeSource: savedTree ? 'saved-version' : 'sandbox-head', savedMissing, exclude, savedSha256, savedBlobs };
      } finally { await bridge.dispose(); }
    });
    const scan = await this.inventoryProject({ includeBytes: path => path === PROJECT_MARKER || path === '.gitattributes', classifyText,
      tracked: [...new Set([...git.flat.keys(), ...git.headFlat.keys()])], exclude: git.exclude });
    if (JSON.stringify(scan.state) !== JSON.stringify(git.state)) throw inventoryChanged('Make state changed during inventory.', git.state, scan.state);
    const isLfs = lfsMatcher(scan.contents.get('.gitattributes')?.toString('utf8'));
    const working = workingFlat(scan.inventory, git.flat);
    const lfsPaths = [...new Set([...scan.inventory.keys(), ...git.flat.keys()])].filter(isLfs).sort();
    const candidates = pendingContent && git.treeSource === 'saved-version' && Array.isArray(scan.state?.pendingPaths)
      ? scan.state.pendingPaths.filter(path => working.has(path) && git.flat.get(path)?.blob === working.get(path).blob) : [];
    const pendingVfsBlobs = candidates.length ? await this._operation(async deadline => {
      const blobs = await this._vfsBlobs(candidates, deadline);
      const after = (await this._driftState(deadline)).state;
      if (JSON.stringify(after) !== JSON.stringify(scan.state)) throw inventoryChanged('Make state changed while reading pending content.', scan.state, after);
      return blobs;
    }) : new Map();
    return { persistence: scan.state, history: git.history, head: git.head, headRef: git.headRef,
      checkpoint: git.checkpoint,
      makeTree: git.tree, treeSource: git.treeSource,
      savedMissing: git.savedMissing,
      makeFlat: git.flat, headFlat: git.headFlat, workingFlat: working, workingTree: treeOf(working), fileCount: scan.inventory.size,
      workingSha256: new Map([...scan.inventory].map(([path, file]) => [path, file.sha256])),
      workingBytes: new Map([...scan.inventory].map(([path, file]) => [path, file.bytes])),
      ...(savedInventory ? { savedSha256: git.savedSha256, savedBlobs: git.savedBlobs } : {}),
      ...(pendingContent ? { pendingVfsBlobs } : {}),
      ...(classifyText ? { workingText: new Map([...scan.inventory].map(([path, file]) => [path, file.text])) } : {}),
      excluded: scan.excluded, excludeSource: scan.excludeSource, lfsPaths, isLfs,
      markerBytes: scan.contents.get(PROJECT_MARKER) ?? null, batches: scan.batches };
  }

  // The parent commits of a Make version, read from the sandbox git objects.
  versionParents(sha) {
    return this._operation(async deadline => {
      const bridge = await this._fileBridge(deadline);
      try { return await this._sandboxGit(bridge).parents(sha); }
      finally { await bridge.dispose(); }
    });
  }

  // UTF-8 text of paths in the saved version's own tree, read from the sandbox
  // git objects; null for a path that version does not have.
  readSaved(paths) {
    for (const path of paths) sourcePath(path);
    return this._operation(async deadline => {
      const state = requireGitMode((await this._driftState(deadline)).state);
      const bridge = await this._fileBridge(deadline);
      try {
        const reader = this._sandboxGit(bridge);
        const flat = await reader.flatten(await reader.commitTree(state.savedVersion));
        const texts = new Map();
        for (const path of paths) {
          const entry = flat.get(path);
          const blob = entry ? await reader.object(entry.blob) : null;
          if (blob && blob.type !== 'blob') throw new Error(`Saved Make path is not a file: ${path}`);
          texts.set(path, blob ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(blob.content) : null);
        }
        if ((await this._driftState(deadline)).state?.savedVersion !== state.savedVersion) {
          throw new Error('Make version changed while reading the saved files.');
        }
        return texts;
      } finally { await bridge.dispose(); }
    });
  }

  // The team-mode marker as Make's client VFS holds it, for the write gate.
  projectMarker() {
    return this._operation(async deadline => {
      const entry = await this._durable({ type: 'read', path: PROJECT_MARKER }, deadline);
      return entry.exists ? Buffer.from(entry.content, 'utf8') : null;
    });
  }

  async drift(manifestBytes, { root = 'src/vendor/atomic-aui', receiptBytes } = {}) {
    const manifest = vendorManifest(manifestBytes, root);
    const receipt = externalReceipt(receiptBytes, { fileKey: this.fileKey, manifestSha256: manifest.sha256 });
    const { inventory, contents, state, batches } = await this.inventoryVendor(root, { includeBytes: true });
    const pending = await contentPending(this, state);
    const result = compareVendor(manifest, inventory, {
      manifestFile: inventory.get('VENDOR.json'), stateBefore: state, stateAfter: state, receipt, pendingPaths: pending.pendingPaths,
    });
    if (contents.has('tokens/generated.manifest.json')) {
      try { verifyGeneratedManifest(contents.get('tokens/generated.manifest.json'), inventory); }
      catch (error) { result.reasons.push(error.message); result.ok = false; }
    }
    return { fileKey: this.fileKey, ...result, stalePendingPaths: pending.stalePaths, batches, scanTruncation: { arrayItems: 0, depth: 0 } };
  }

  async _fileBridge(deadline, { requestTimeoutMs = bridgeRequestTimeout(this._remaining(deadline)) } = {}) {
    const response = await this.transport.send('Runtime.evaluate', {
      expression: `(${captureMakeFileSocket.toString()})(${JSON.stringify(this.fileKey)}, null, ${requestTimeoutMs}, ${this._remaining(deadline)})`,
      returnByValue: false,
    }, { timeoutMs: this._remaining(deadline) });
    if (response.exceptionDetails || !response.result?.objectId) throw new Error('Could not observe Make filesystem connection.');
    const objectId = response.result.objectId;
    const invoke = async (fn, args = []) => {
      const result = await this.transport.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration: fn, arguments: args.map(value => ({ value })),
        returnByValue: true, awaitPromise: true,
      }, { timeoutMs: this._remaining(deadline) });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'Make filesystem operation failed.');
      return result.result?.value;
    };
    const dispose = async () => {
      try { await this.transport.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration: 'function() { this.dispose(); }', returnByValue: true,
      }, { timeoutMs: Math.min(5000, Math.max(400, deadline - Date.now())) }); }
      finally {
        // Releasing a CDP handle is best-effort housekeeping. A slow browser
        // must not turn an already verified source write into an uncertain one.
        await this.transport.send('Runtime.releaseObject', { objectId },
          { timeoutMs: Math.min(5000, Math.max(400, deadline - Date.now())) }).catch(() => {});
      }
    };
    // A provisioned socket stays pending until Make acknowledges creating its
    // workspace (about a second after provisioning, observed live); wait
    // longer for that than for a capture that has not started.
    const captured = async (ms, pendingMs = ms) => {
      const started = Date.now();
      for (;;) {
        const status = await invoke('function() { return this.status(); }');
        if (status?.captured && status.workspace) return true;
        if (Date.now() - started >= (status?.pending ? pendingMs : ms) || Date.now() >= deadline) return false;
        await this._bounded(() => new Promise(resolve => setTimeout(resolve, 50)), deadline);
      }
    };
    try {
      // Usually captured already: from a socket cached earlier in this page, or
      // from the reconnect that focus emulation triggered at operation start.
      if (await captured(1500, 8000)) return { invoke, dispose };
      // A page whose agent socket stayed open since it provisioned unobserved
      // sends nothing that identifies it. Close that socket so Make reconnects
      // and provisions under the armed hook (about 1.5 s, observed live), but
      // never while Make is generating.
      const state = await this._editor({ type: 'inspect' }, deadline);
      if (!state.busy && await this._reconnectAgentSocket(deadline) && await captured(4000, 8000)) return { invoke, dispose };
    } catch (error) { await dispose(); throw error; }
    await dispose();
    const error = new Error('No Make filesystem connection was observed; no files were written. Make opens one when its page reconnects; ' +
      'if the project tab is in the foreground, switch to another Figma tab, wait a minute, and run the command again.');
    error.code = 'MAKE_FILESYSTEM_UNAVAILABLE';
    throw error;
  }

  async _reconnectAgentSocket(deadline) {
    const prototype = await this.transport.send('Runtime.evaluate', { expression: 'WebSocket.prototype' }, { timeoutMs: this._remaining(deadline) });
    if (!prototype.result?.objectId) return 0;
    try {
      const sockets = await this.transport.send('Runtime.queryObjects', { prototypeObjectId: prototype.result.objectId }, { timeoutMs: this._remaining(deadline) });
      if (!sockets.objects?.objectId) return 0;
      try {
        const result = await this.transport.send('Runtime.callFunctionOn', {
          objectId: sockets.objects.objectId, arguments: [{ value: this.fileKey }], returnByValue: true,
          functionDeclaration: `function(fileKey) {
            const record = globalThis[Symbol.for('figma-cli.make.filesystem.' + fileKey)];
            const host = new URL(location.href).hostname;
            let closed = 0;
            for (const socket of this) {
              try {
                const url = new URL(socket.url);
                if (socket.readyState !== WebSocket.OPEN || socket === record?.socket || url.protocol !== 'wss:' ||
                    url.hostname !== host || url.pathname !== '/api/agentcontrol/subscribe') continue;
                socket.close();
                closed++;
              } catch {}
            }
            return closed;
          }`,
        }, { timeoutMs: this._remaining(deadline) });
        return result.result?.value || 0;
      } finally { await this.transport.send('Runtime.releaseObject', { objectId: sockets.objects.objectId },
        { timeoutMs: Math.min(5000, Math.max(400, deadline - Date.now())) }).catch(() => {}); }
    } finally { await this.transport.send('Runtime.releaseObject', { objectId: prototype.result.objectId },
      { timeoutMs: Math.min(5000, Math.max(400, deadline - Date.now())) }).catch(() => {}); }
  }

  async _backup(path, content, metadata) {
    const root = resolve(metadata.backupDir);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(root, 'make-'));
    await chmod(directory, 0o700);
    const backupPath = join(directory, 'original.txt');
    await writePrivateFile(backupPath, content);
    await writePrivateFile(join(directory, 'metadata.json'), JSON.stringify({
      fileKey: this.fileKey, path, sha256: sha256(content), operation: metadata.operation,
      ...(metadata.replacementSha256 ? { replacementSha256: metadata.replacementSha256 } : {}),
      createdAt: new Date().toISOString(),
    }, null, 2) + '\n');
    return backupPath;
  }

  importFiles(files) {
    const validated = validateImportFiles(files);
    return this._operation(async deadline => {
      const state = await this._ensureCode(deadline);
      if (state.busy || state.offline) throw new Error('Make is busy or offline; import refused.');
      const existing = await listMakeFiles(this._treeTransport(deadline), {
        timeoutMs: this._remaining(deadline), maxEntries: this.maxEntries,
      });
      validateImportFiles(validated, existing);
      const bridge = await this._fileBridge(deadline);
      await this._bounded(() => this.transport.send('Network.enable', {}, {
        timeoutMs: this._remaining(deadline),
      }), deadline);
      const watchers = validated.map(file => watchMakeSave(this.transport, {
        path: file.path, content: file.content, timeoutMs: this._remaining(deadline),
      }));
      const sessionWrites = [];
      const observedWrites = [];
      const removeDiagnostics = this.transport.onEvent(({ method, params }) => {
        if (!['Network.webSocketFrameSent', 'Network.webSocketFrameReceived'].includes(method)) return;
        try {
          const message = JSON.parse(params.response.payloadData);
          if (!message.type?.startsWith('fs/') || observedWrites.length >= 20) return;
          observedWrites.push({ direction: method.endsWith('Sent') ? 'sent' : 'received', type: message.type,
            path: message.data?.path, encoding: message.data?.encoding, success: message.success,
            size: message.data?.size });
        } catch {}
      });
      const pending = watchers.map((watcher, index) => watcher.promise.then(receipt => {
        const { path, bytes, sha256 } = validated[index];
        const result = { path, bytes, sha256, receipt };
        sessionWrites.push(result);
        return result;
      }));
      pending.forEach(promise => promise.catch(() => {}));
      try {
        const ready = await this._editor({ type: 'inspect' }, deadline);
        if (!ready.codeReady || ready.busy || ready.offline) throw new Error('Make became unavailable before import.');
        for (const file of validated) {
          const reply = await bridge.invoke('function(type, data, id) { return this.request(type, data, id); }', [
            'fs/file/write', { path: `code/${file.path}`, content: Buffer.from(file.content).toString('base64'), encoding: 'base64' }, randomUUID(),
          ]);
          if (reply.success !== true || reply.data?.path !== `code/${file.path}` || reply.data?.size !== file.bytes) {
            throw new Error(`Make did not accept the session write of ${file.path}.`);
          }
          const readback = await bridge.invoke('function(type, data, id) { return this.request(type, data, id); }', [
            'fs/file/read', { path: `code/${file.path}`, encoding: 'base64' }, randomUUID(),
          ]);
          if (!readback.success || readback.data?.path !== `code/${file.path}` ||
              readback.data?.encoding !== 'base64' || readback.data?.content !== Buffer.from(file.content).toString('base64')) {
            throw new Error(`Make source readback did not match ${file.path}.`);
          }
        }
        const written = await this._bounded(() => Promise.all(pending), deadline);
        return { fileKey: this.fileKey, files: written, verification: 'session-readback-matched', ...sessionOnly };
      } catch (cause) {
        const error = new Error(`Make import outcome may be partial or uncertain: ${cause.message} No retry or rollback was attempted. Inspect the file tree before resuming.`);
        error.outcome = 'uncertain';
        error.sessionWrites = sessionWrites;
        error.requestedPaths = validated.map(file => file.path);
        error.observedWrites = observedWrites;
        throw error;
      } finally {
        removeDiagnostics();
        watchers.forEach(watcher => watcher.cancel());
        await bridge.dispose();
      }
    });
  }

  verifyFiles(files) {
    const validated = validateImportFiles(files);
    return this._operation(async deadline => {
      await this._ensureCode(deadline);
      const existing = await listMakeFiles(this._treeTransport(deadline), {
        timeoutMs: this._remaining(deadline), maxEntries: this.maxEntries,
      });
      for (const file of validated) {
        if (!existing.some(entry => entry.kind === 'file' && entry.path === file.path)) {
          throw new Error(`Make source file is missing: ${file.path}`);
        }
      }
      const bridge = await this._fileBridge(deadline);
      try {
        const verified = [];
        for (const file of validated) {
          const reply = await bridge.invoke('function(type, data, id) { return this.request(type, data, id); }', [
            'fs/file/read', { path: `code/${file.path}`, encoding: 'base64' }, randomUUID(),
          ]);
          if (!reply.success || reply.data?.path !== `code/${file.path}` || reply.data?.encoding !== 'base64' ||
              reply.data?.content !== Buffer.from(file.content).toString('base64')) {
            throw new Error(`Make source differs from expected content: ${file.path}`);
          }
          verified.push({ path: file.path, sha256: file.sha256, bytes: file.bytes });
        }
        return { fileKey: this.fileKey, verification: 'remote-content-matched', files: verified };
      } finally { await bridge.dispose(); }
    });
  }

  remove(path, { expectedSha256, backupDir = join(homedir(), '.figma-cli', 'make-backups') } = {}) {
    validateImportFiles([{ path, content: '' }]);
    if (!/^[a-fA-F0-9]{64}$/.test(expectedSha256 || '')) throw new Error('Removal requires the previous source SHA-256.');
    return this._operation(async deadline => {
      const state = await this._ensureCode(deadline);
      if (state.busy || state.offline) throw new Error('Make is busy or offline; removal refused.');
      const existing = await listMakeFiles(this._treeTransport(deadline), {
        timeoutMs: this._remaining(deadline), maxEntries: this.maxEntries,
      });
      if (!existing.some(entry => entry.path === path && entry.kind === 'file')) throw new Error('Exact source file not found.');
      const bridge = await this._fileBridge(deadline);
      let backupPath;
      try {
        let content;
        try { ({ content } = await this._bridgeRead(bridge, path)); }
        catch { throw new Error('Could not verify exact source before removal.'); }
        if (sha256(content) !== expectedSha256.toLowerCase()) throw new Error('Make source changed; removal refused.');
        backupPath = await this._bounded(() => this._backup(path, content, { backupDir, operation: 'remove' }), deadline);
        const reply = await bridge.invoke('function(type, data, id) { return this.request(type, data, id); }', [
          'fs/file/delete', { path: `code/${path}` }, randomUUID(),
        ]);
        if (reply.success !== true) throw new Error('Make did not accept the session removal.');
        return { path, backupPath, sha256: sha256(content), verification: 'session-delete-accepted', ...sessionOnly };
      } catch (error) {
        if (backupPath) { error.backupPath = backupPath; error.message += ' Removal outcome may be uncertain; inspect before retrying.'; }
        throw error;
      } finally { await bridge.dispose(); }
    });
  }

  // The whole replacement runs through the filesystem bridge, so a file at
  // any depth works without fitting its folder chain into the file-tree
  // viewport. The bridge writes the session's working copy only; Make's own
  // Save is never triggered, so the result is labelled session-only.
  replace(path, content, { expectedSha256, backupDir = join(homedir(), '.figma-cli', 'make-backups') } = {}) {
    return this._operation(async (deadline) => {
      if (typeof content !== 'string') throw new Error('Replacement content must be a UTF-8 string.');
      if (typeof expectedSha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(expectedSha256)) {
        throw new Error('Replacement requires the SHA-256 returned by read as expectedSha256.');
      }
      validateImportFiles([{ path, content }]);
      const state = await this._ensureCode(deadline);
      if (state.busy) throw new Error('Make is generating changes; replacement refused until generation finishes.');
      if (state.offline) throw new Error('Make reports that some changes will not be synced; replacement refused.');
      // A visible read-only editor means this project cannot be edited here.
      if (state.readOnly === true) throw new Error('Make source editor is read-only; replacement refused.');
      const existing = await listMakeFiles(this._treeTransport(deadline), {
        timeoutMs: this._remaining(deadline), maxEntries: this.maxEntries,
      });
      // Replacement never creates: the path must already be a project file.
      if (!existing.some(entry => entry.kind === 'file' && entry.path === path)) {
        throw new Error(`Make source file is missing: ${path}`);
      }
      const bridge = await this._fileBridge(deadline);
      try {
        const original = await this._bridgeRead(bridge, path);
        const originalSha256 = sha256(original.content);
        if (originalSha256 !== expectedSha256.toLowerCase()) {
          throw new Error('Make source changed since it was read; SHA-256 does not match.');
        }
        if (original.content === content) {
          return { path, backupPath: null, sha256: originalSha256, changed: false,
            verification: 'unchanged', persistence: 'unverified' };
        }
        const backupPath = await this._bounded(() => this._backup(path, original.content, {
          backupDir, operation: 'replace', replacementSha256: sha256(content),
        }), deadline);
        const remotePath = `code/${path}`;
        const replacement = Buffer.from(content, 'utf8');
        const encoded = replacement.toString('base64');
        const uncertain = (error) => {
          const failure = new Error(`Make replacement outcome is uncertain: ${error.message} Original backup: ${backupPath}. No retry or rollback was attempted.`);
          failure.backupPath = backupPath;
          failure.outcome = 'uncertain';
          return failure;
        };
        // From here, a lost response may mean the write ran. Never retry or undo.
        let outcome;
        try {
          outcome = await bridge.invoke('function(path, original, content, readId, writeId) { return this.replace(path, original, content, readId, writeId); }', [
            remotePath, original.base64, encoded, randomUUID(), randomUUID(),
          ]);
        } catch (error) { throw uncertain(error); }
        if (typeof outcome?.refused === 'string') {
          const refusal = new Error(`${outcome.refused} No write was sent. Original backup: ${backupPath}.`);
          refusal.backupPath = backupPath;
          refusal.outcome = 'refused';
          throw refusal;
        }
        let receipt;
        try {
          const reply = outcome?.reply;
          if (reply?.success !== true) {
            throw new Error(reply?.success === false ? 'Make rejected the session write.' : 'Make did not answer the session write.');
          }
          if (reply.data?.path !== remotePath || reply.data?.size !== replacement.length) {
            throw new Error('Make session-write reply did not match the source path and byte count.');
          }
          const readback = await this._bridgeRead(bridge, path);
          if (readback.base64 !== encoded || sha256(readback.content) !== sha256(content)) {
            throw new Error('Make source readback did not match the replacement.');
          }
          const { writtenAtMs, modifiedAtMs } = reply.data;
          receipt = { path, bytes: replacement.length,
            ...([writtenAtMs, modifiedAtMs].every(value => Number.isSafeInteger(value) && value >= 0) ? { writtenAtMs, modifiedAtMs } : {}) };
        } catch (error) { throw uncertain(error); }
        return { path, backupPath, sha256: sha256(content), changed: true,
          verification: 'session-readback-matched', readback: 'matched', ...sessionOnly, receipt };
      } finally { await bridge.dispose(); }
    });
  }

  close() {
    this.transport.close();
    this.fileKey = null;
  }
}
