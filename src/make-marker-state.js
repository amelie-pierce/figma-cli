import { createHash } from 'node:crypto';
import { gitBlobSha } from './git-tree.js';
import { PROJECT_MARKER } from './make-project.js';
import { unsavedEdits, unsavedPaths } from './make-unsaved.js';

// What each copy of the team marker (.figma-cli/project.json) holds, and the
// refusal text that names the copy that differs. Make keeps three copies: the
// open tab's own file store (client VFS), the sandbox's working copy and the
// saved version. Hashes and sizes only: marker content never goes in a message.

const short = hash => hash.slice(0, 12);

function copyView(bytes) {
  if (bytes == null) return { present: false };
  const buffer = Buffer.from(bytes);
  return { present: true, bytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex'), blob: gitBlobSha(buffer) };
}

// present: null means unknown: no saved version to compare with, or a copy
// that could not be read. The saved copy is known by its git hash only.
function savedView(status) {
  if (status?.treeSource !== 'saved-version' || !(status.makeFlat instanceof Map)) return { present: null };
  const entry = status.makeFlat.get(PROJECT_MARKER);
  return entry ? { present: true, blob: entry.blob } : { present: false };
}

const keyOf = view => view.present === null ? null : view.present ? view.blob : 'none';

// { tab, sandbox, saved, agree }. tab and sandbox are the raw bytes (or null
// for no copy); `tabError` marks a tab copy that could not be read. agree: the
// tab and the sandbox hold the same bytes and so does the saved version, when
// it is known; null when a copy is unknown.
export function markerViews(tab, sandbox, status, { tabError } = {}) {
  const views = { tab: tabError ? { present: null, error: tabError } : copyView(tab), sandbox: copyView(sandbox), saved: savedView(status) };
  const t = keyOf(views.tab), s = keyOf(views.sandbox), v = keyOf(views.saved);
  return { ...views, agree: t == null || s == null ? null : t === s && (v == null || v === s) };
}

// Which copy differs from the saved version once the tab and the sandbox
// disagree: 'tab', 'sandbox', 'both', or 'unknown' when the saved version is
// not known.
export function staleCopy(views) {
  const saved = keyOf(views.saved);
  if (saved == null || keyOf(views.tab) == null) return 'unknown';
  const tab = keyOf(views.tab) !== saved, sandbox = keyOf(views.sandbox) !== saved;
  return tab && sandbox ? 'both' : tab ? 'tab' : 'sandbox';
}

const describe = (name, view) => view.present ? `${name} holds ${view.bytes} bytes (git hash ${short(view.blob)})`
  : view.present === false ? `${name} has no copy` : `${name} could not be read`;
const savedText = view => view.present ? `the saved version holds a copy identified by its git hash ${short(view.blob)} (the hash shows which copy differs)`
  : view.present === false ? 'the saved version has none' : 'the saved version is unknown (Make has no saved version to compare with)';

// The unsaved paths a reload would drop. `reload`: the next step is a reload,
// so they must be brought into main first; otherwise they go in the report.
function unsavedText(unsaved, reload) {
  const paths = (unsaved ?? []).filter(path => path !== PROJECT_MARKER);
  if (unsaved == null) return reload ? 'Check what Make holds unsaved first, because a reload drops it.' : 'What Make holds unsaved could not be read.';
  if (!paths.length) return `No unsaved path was found by content${reload ? ', so a reload should lose nothing' : ''}.`;
  const shown = `${paths.length} unsaved path(s) ${JSON.stringify(paths.slice(0, 10))}${paths.length > 10 ? ` and ${paths.length - 10} more` : ''}`;
  return reload ? `Make holds ${shown}: a reload drops them, so bring them into main first or confirm nobody needs them.`
    : `Make holds ${shown} that a reload would drop; name them in the report.`;
}

// The refusal for a tab and a sandbox that disagree on the marker. The same
// text serves make deploy and make mode; `rerun` is the command to run again
// after the reload. The caller appends its own "Nothing was ..." sentence.
export function markerDisagreement(views, { unsaved, rerun }) {
  const lead = `Make's two copies of ${PROJECT_MARKER} disagree: ${describe('the open tab (client VFS)', views.tab)}; ` +
    `${describe('the sandbox', views.sandbox)}; ${savedText(views.saved)}.`;
  const stale = staleCopy(views);
  if (stale === 'both') {
    return `${lead} Both copies differ from Make's saved version, so a reload cannot be trusted to repair this and make mode would refuse on the same check. ` +
      `${unsavedText(unsaved, false)} Stop here and report this to a repo admin, with the hashes above; do not reload, retry or change the mode.`;
  }
  if (stale === 'unknown') {
    return `${lead} Without a saved version figma-cli cannot tell which copy is right. ` +
      `${unsavedText(unsaved, false)} Stop here and report this to a repo admin, with the hashes above; do not reload, retry or change the mode.`;
  }
  return `${lead} ${stale === 'tab' ? 'The open tab' : 'The sandbox'} is the copy that differs from Make's saved version, so this Make session is out of step. ` +
    `${unsavedText(unsaved, true)} Then close the Make file, open it again, wait until it is idle and rerun ${rerun}.`;
}

// One line for make status: "absent", "66 bytes, git c5d51152f201", "unknown".
export const describeCopy = view => view.present ? `${view.bytes == null ? '' : `${view.bytes} bytes, `}git ${short(view.blob)}`
  : view.present === false ? 'absent' : 'unknown';

// What make status says when the copies agree with each other but not with
// the saved version: the marker is an unsaved change (make mode left it so).
export function markerUnsaved(views) {
  return `${PROJECT_MARKER} is not what Make's saved version holds: the open tab and the sandbox agree (${describeCopy(views.sandbox)}), ` +
    `${savedText(views.saved)}. It is an unsaved change.`;
}

export function unsavedStatusLine(paths) {
  if (paths === null) return 'Unsaved paths: unknown until the Make tab is reloaded';
  if (!paths.length) return null;
  return `Unsaved by content: ${paths.slice(0, 20).join(', ')}${paths.length > 20 ? ` and ${paths.length - 20} more` : ''}`;
}

// make status: add the marker's three copies, an attention line when they
// differ and the unsaved paths by content when the comparison base is usable to a result
// buildStatus built. Read-only; `vfsMarker` is the tab's copy (null for none),
// `vfsMarkerError` why it could not be read.
export function addMarkerState(result, { make, vfsMarker, vfsMarkerError, fileKey }) {
  const unreadable = result.make.savedVersionReadable === false;
  result.make.unsavedPaths = unreadable ? null : unsavedEdits(make);
  const marker = markerViews(vfsMarker ?? null, make.markerBytes ?? null, make, { tabError: vfsMarkerError });
  result.marker = marker;
  if (vfsMarkerError) result.attention.push(`The open tab's copy of ${PROJECT_MARKER} could not be read: ${vfsMarkerError}`);
  else if (marker.tab.present !== marker.sandbox.present || (marker.tab.present && marker.tab.blob !== marker.sandbox.blob)) {
    result.attention.push(markerDisagreement(marker, { unsaved: unreadable ? null : unsavedPaths(make), rerun: `figma-cli make status --file ${fileKey}` }));
  } else if (marker.agree === false) result.attention.push(markerUnsaved(marker));
  result.ok = result.attention.length === 0;
  return result;
}
