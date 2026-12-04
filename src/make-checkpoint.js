// The one saved-baseline decision for deploy readiness, save settlement and
// verification. Make may list checkpoint additions forever after a restart.
export function savedCheckpointAdds(status) {
  const state = status?.persistence;
  if (status?.headRef !== 'ref: refs/heads/main' || status.head !== status.checkpoint?.sourceCommit ||
      status.checkpoint?.activeRef !== 'refs/heads/main' || status.treeSource !== 'saved-version' ||
      !(status.checkpointAddedSha256 instanceof Map) || !state?.savedVersion) return new Set();
  return new Set([...status.checkpointAddedSha256]
    .filter(([path, sha]) => status.makeFlat?.has(path) && !status.headFlat?.has(path) && status.workingSha256?.get(path) === sha)
    .map(([path]) => path));
}

export function savedHead(status) {
  if (status?.head === status?.persistence?.savedVersion) return { ok: true, checkpoint: false };
  const checkpoint = status?.checkpoint;
  if (!checkpoint || checkpoint.error) {
    return { ok: false, code: 'DEPLOY_CHECKPOINT_METADATA', reason: `Make saved checkpoint metadata is ${checkpoint?.error ?? 'missing'}` };
  }
  if (status.headRef !== 'ref: refs/heads/main' || status.head !== checkpoint.sourceCommit || checkpoint.activeRef !== 'refs/heads/main') {
    return { ok: false, code: 'DEPLOY_MAKE_STATE', reason: 'Make sandbox head is not the saved checkpoint sourceCommit on main' };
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
  if (!head.ok) return head;
  if (!head.checkpoint) {
    return state.pendingPaths.length
      ? { ok: false, code: 'DEPLOY_MAKE_AHEAD', reason: `Make lists ${state.pendingPaths.length} unsaved change(s) ${JSON.stringify(state.pendingPaths)}` }
      : { ok: true, checkpoint: false };
  }
  const additions = savedCheckpointAdds(status);
  if (state.pendingPaths.some(path =>
    !additions.has(path))) {
    return { ok: false, code: 'DEPLOY_MAKE_AHEAD', reason: `Make lists pending paths outside the saved checkpoint additions or with different content ${JSON.stringify(state.pendingPaths)}` };
  }
  return { ok: true, checkpoint: true };
}
