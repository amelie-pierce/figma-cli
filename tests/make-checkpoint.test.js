import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { checkpointMetadata } from '../src/sandbox-git.js';
import { savedBaseline } from '../src/make-checkpoint.js';
import { requireMakeReady, driftProblems } from '../src/make-deploy.js';

// Commit messages, pointers and pending paths were captured read-only from
// AIA, LMA v11 and TA on 2026-12-04. The bytes below are synthetic because
// that diagnosis did not collect project source contents.
const states = JSON.parse(readFileSync(new URL('./fixtures/make-checkpoint-states.json', import.meta.url)));
const sha = value => createHash('sha256').update(value).digest('hex');
const entry = value => ({ mode: '100644', blob: value });

function fixture(record) {
  const checkpoint = checkpointMetadata(Buffer.from(`tree ${'f'.repeat(40)}\n\n${record.savedMessage}`));
  const makeFlat = new Map(record.pendingPaths.map(path => [path, entry(path)]));
  return {
    persistence: { mode: 'git', hasBaseline: true, savedVersion: record.savedVersion,
      pendingCount: record.pendingPaths.length, pendingPaths: [...record.pendingPaths], isLoading: false, error: false },
    treeSource: 'saved-version', head: record.head, headRef: record.headRef, checkpoint,
    workingSha256: new Map(record.pendingPaths.map(path => [path, sha(path)])), makeFlat,
    workingFlat: new Map(makeFlat), headFlat: new Map(),
  };
}

for (const record of states) test(`${record.fileKey}: saved checkpoint is a ready baseline`, () => {
  const status = fixture(record);
  assert.deepEqual(status.checkpoint, { activeRef: 'refs/heads/main', sourceCommit: record.head });
  assert.equal(savedBaseline(status).ok, true);
  assert.doesNotThrow(() => requireMakeReady(status, {}));
  assert.deepEqual(driftProblems(status, { mode: 'normal', makeAfter: { versionGitSha: record.savedVersion }, plan: { excluded: [] } }, status.makeFlat), []);
});

test('checkpoint additions must match saved content and only those paths may remain pending', () => {
  const status = fixture(states[1]);
  const path = status.persistence.pendingPaths[0];
  status.workingFlat.set(path, entry('human edit'));
  assert.equal(savedBaseline(status).code, 'DEPLOY_MAKE_AHEAD');
  assert.throws(() => requireMakeReady(status, {}), { code: 'DEPLOY_MAKE_AHEAD' });
  status.workingFlat.set(path, entry(path));
  status.headFlat.set(path, entry(path));
  assert.equal(savedBaseline(status).code, 'DEPLOY_MAKE_AHEAD');
  status.headFlat.delete(path);
  status.makeFlat.delete(path);
  assert.equal(savedBaseline(status).code, 'DEPLOY_MAKE_AHEAD');
  status.makeFlat.set(path, entry(path));
  status.persistence.pendingPaths.push('src/human-added.ts');
  status.persistence.pendingCount++;
  assert.equal(savedBaseline(status).code, 'DEPLOY_MAKE_AHEAD');
});

test('tracked human edits and moved pointer are refused', () => {
  const status = fixture(states[2]);
  status.makeFlat.set('src/App.tsx', entry('saved'));
  status.workingFlat.set('src/App.tsx', entry('human'));
  assert.throws(() => requireMakeReady(status, {}), { code: 'DEPLOY_MAKE_AHEAD' });
  status.workingFlat.set('src/App.tsx', entry('saved'));
  status.head = 'e'.repeat(40);
  assert.equal(savedBaseline(status).code, 'DEPLOY_MAKE_AHEAD');
  status.persistence.pendingPaths = [];
  status.persistence.pendingCount = 0;
  assert.equal(savedBaseline(status).code, 'DEPLOY_MAKE_STATE');
  assert.match(savedBaseline(status).reason, new RegExp(`head e{40} .*sourceCommit ${status.checkpoint.sourceCommit}`));
  status.head = states[2].head;
  status.headRef = 'ref: refs/heads/other';
  assert.equal(savedBaseline(status).code, 'DEPLOY_MAKE_STATE');
  assert.match(savedBaseline(status).reason, /at ref: refs\/heads\/other is not/);
  status.headRef = states[2].headRef;
  status.persistence.savedVersion = 'a'.repeat(40);
  assert.match(driftProblems(status, { mode: 'normal', makeAfter: { versionGitSha: states[2].savedVersion }, plan: { excluded: [] } }, status.makeFlat).join(), /saved version is/);
});

test('missing and malformed checkpoint metadata fail closed when HEAD differs', () => {
  const status = fixture(states[0]);
  status.checkpoint = null;
  status.persistence.pendingPaths = [];
  status.persistence.pendingCount = 0;
  assert.equal(savedBaseline(status).code, 'DEPLOY_CHECKPOINT_METADATA');
  assert.throws(() => requireMakeReady(status, {}), { code: 'DEPLOY_CHECKPOINT_METADATA' });
  status.checkpoint = checkpointMetadata(Buffer.from(`tree ${'f'.repeat(40)}\n\nFigma-Checkpoint-Metadata:\n{broken`));
  assert.match(savedBaseline(status).reason, /malformed/);
  status.checkpoint = checkpointMetadata(Buffer.from(`tree ${'f'.repeat(40)}\n\nFigma-Checkpoint-Metadata:\n{"activeRef":"refs/heads/main"}`));
  assert.match(savedBaseline(status).reason, /invalid/);
});
