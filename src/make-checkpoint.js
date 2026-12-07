// The one saved-baseline decision for deploy readiness, save settlement and
// verification. Make may list checkpoint additions forever after a restart.
// This is a read-only interpretation of Make's tracker. A stable, complete
// saved-version inventory must show every path whose saved and working entries
// differ among `expectedPaths`; otherwise nothing is verified. A listed path,
// expected or not, is stale only when its saved and working blob and mode are
// equal and the client VFS (`pendingVfsBlobs`, read by projectStatus with
// pendingContent) holds the saved blob.
export function classifyPending(status, expectedPaths = []) {
  const state = status?.persistence;
  const raw = state?.pendingPaths;
  const valid = state?.mode === 'git' && state.hasBaseline && /^[a-f0-9]{40}$/.test(state.savedVersion || '') &&
    !state.isLoading && !state.error && Array.isArray(raw) && state.pendingCount === raw.length &&
    new Set(raw).size === raw.length && raw.every(path => typeof path === 'string' && path.length > 0);
  const unknown = { pendingPaths: raw ?? null, stalePaths: [], verified: false };
  if (!valid || status.treeSource !== 'saved-version' || status.savedMissing ||
      !(status.makeFlat instanceof Map) || !(status.workingFlat instanceof Map)) return unknown;
  const saved = status.makeFlat, working = status.workingFlat;
  const expected = new Set(expectedPaths);
  const same = path => saved.has(path) && working.has(path) &&
    saved.get(path).blob === working.get(path).blob && saved.get(path).mode === working.get(path).mode;
  if ([...new Set([...saved.keys(), ...working.keys()])].some(path => !expected.has(path) && !same(path))) return unknown;
  const stalePaths = raw.filter(path => same(path) &&
    status.pendingVfsBlobs instanceof Map && status.pendingVfsBlobs.get(path) === saved.get(path).blob);
  return { pendingPaths: raw.filter(path => !stalePaths.includes(path)), stalePaths, verified: true };
}

// The listed paths a clean check must still count as unsaved, and those proven
// stale by a status read under the same tracker state.
export async function contentPending(client, state, allowedPending = null) {
  const listed = state?.pendingPaths;
  if (!Array.isArray(listed) || !listed.length || state.mode !== 'git' || !state.hasBaseline || state.isLoading || state.error) {
    return { pendingPaths: listed ?? null, stalePaths: [] };
  }
  const status = await client.projectStatus({ pendingContent: true });
  if (JSON.stringify(status.persistence) !== JSON.stringify(state)) return { pendingPaths: listed, stalePaths: [] };
  const { pendingPaths, stalePaths } = classifyPending(status, [...(allowedPending ?? [])]);
  return { pendingPaths, stalePaths };
}

export function savedCheckpointAdds(status) {
  const state = status?.persistence;
  if (status?.headRef !== 'ref: refs/heads/main' || status.head !== status.checkpoint?.sourceCommit ||
      status.checkpoint?.activeRef !== 'refs/heads/main' || status.treeSource !== 'saved-version' ||
      !(status.makeFlat instanceof Map) || !(status.workingFlat instanceof Map) ||
      !(status.headFlat instanceof Map) || !state?.savedVersion) return new Set();
  return new Set([...status.makeFlat]
    .filter(([path, saved]) => !status.headFlat.has(path) && saved.blob === status.workingFlat.get(path)?.blob)
    .map(([path]) => path));
}

export function savedHead(status) {
  if (status?.head === status?.persistence?.savedVersion) return { ok: true, checkpoint: false };
  const checkpoint = status?.checkpoint;
  if (!checkpoint || checkpoint.error) {
    return { ok: false, code: 'DEPLOY_CHECKPOINT_METADATA',
      reason: `Make sandbox head ${status?.head ?? 'unknown'} is not its saved pointer ${status?.persistence?.savedVersion ?? 'unknown'} and its checkpoint metadata is ${checkpoint?.error ?? 'missing'}` };
  }
  if (status.headRef !== 'ref: refs/heads/main' || status.head !== checkpoint.sourceCommit || checkpoint.activeRef !== 'refs/heads/main') {
    return { ok: false, code: 'DEPLOY_MAKE_STATE',
      reason: `Make sandbox head ${status.head ?? 'unknown'} at ${status.headRef ?? 'no ref'} is not the saved checkpoint sourceCommit ${checkpoint.sourceCommit ?? 'unknown'} active on ${checkpoint.activeRef ?? 'no ref'}; both must be on refs/heads/main` };
  }
  return { ok: true, checkpoint: true };
}

export function savedBaseline(status) {
  const state = status?.persistence;
  if (state?.mode !== 'git' || !state.hasBaseline || state.isLoading || state.error ||
      !Array.isArray(state.pendingPaths) || state.pendingCount !== state.pendingPaths.length ||
      new Set(state.pendingPaths).size !== state.pendingPaths.length) {
    return { ok: false, code: 'DEPLOY_MAKE_STATE', reason: 'Make saved state or pending list is unavailable' };
  }
  if (status.treeSource !== 'saved-version') return { ok: false, code: 'DEPLOY_MAKE_STATE', reason: 'Make saved tree is unavailable' };
  const head = savedHead(status);
  if (!head.ok) {
    return state.pendingPaths.length
      ? { ok: false, code: 'DEPLOY_MAKE_AHEAD', reason: `Make lists ${state.pendingPaths.length} unsaved change(s) ${JSON.stringify(state.pendingPaths)}; ${head.reason}` }
      : head;
  }
  if (!head.checkpoint) {
    return state.pendingPaths.length
      ? { ok: false, code: 'DEPLOY_MAKE_AHEAD', reason: `Make lists ${state.pendingPaths.length} unsaved change(s) ${JSON.stringify(state.pendingPaths)}` }
      : { ok: true, checkpoint: false };
  }
  const additions = savedCheckpointAdds(status);
  const foreign = state.pendingPaths.filter(path => !additions.has(path));
  if (foreign.length) {
    return { ok: false, code: 'DEPLOY_MAKE_AHEAD', reason: `Make lists pending paths outside the saved checkpoint additions or with different content ${JSON.stringify(foreign)}` };
  }
  return { ok: true, checkpoint: true };
}
