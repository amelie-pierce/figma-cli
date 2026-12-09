import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployDir, planDigest, RECEIPT_SCHEMA } from '../src/make-deploy.js';
import { deployStatus, formatDeployStatus } from '../src/make-deploy-status.js';
import { acquireDeployLock, releaseDeployLock } from '../src/make-deploy-runner.js';
import { readDeployLease } from '../src/make-deploy-lock.js';

const cliEntry = fileURLToPath(new URL('../src/index.js', import.meta.url));

describe('make deploy status (receipt only)', () => {
  it('reports completed writes, timing and ETA from a fixture receipt whose writer holds a live lease', t => {
    const home = mkdtempSync(join(tmpdir(), 'deploy-status-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const owner = acquireDeployLock('key', { home, runId: 'foreground-run' });
    t.after(() => releaseDeployLock(owner));
    const dir = deployDir(home);
    mkdirSync(dir, { recursive: true });
    const plan = { files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/c.ts' }] };
    const receiptPath = join(dir, 'sample.json');
    writeFileSync(receiptPath, JSON.stringify({ schema: RECEIPT_SCHEMA, plan, planDigest: planDigest(plan), fileKey: 'key',
      at: '2026-10-15T01:00:00.000Z', lastWriteAt: '2026-10-15T01:01:00.000Z', stage: 'writing', outcome: 'uncertain',
      completedWrites: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/c.ts', backupOnly: true }, { path: 'src/a.ts', uncertain: true }] }));
    const status = deployStatus({ receiptPath, home });
    assert.equal(status.completedWrites, 2);
    assert.equal(status.totalWrites, 3);
    assert.equal(status.averageSecondsPerFile, 30);
    assert.equal(status.eta, '2026-10-15T01:01:30.000Z');
    assert.match(formatDeployStatus(status), /2\/3 writing \(uncertain\)/);
    assert.deepEqual(deployStatus({ fileKey: 'key', home }), status);
    const cli = spawnSync(process.execPath, [cliEntry, 'make', 'deploy', 'status', '--receipt', receiptPath, '--json'],
      { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).completedWrites, 2);
  });

  it('uses the current write segment and keeps the estimate fixed between writes', t => {
    const home = mkdtempSync(join(tmpdir(), 'deploy-status-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const owner = acquireDeployLock('key', { home, runId: 'foreground-run' });
    t.after(() => releaseDeployLock(owner));
    const dir = deployDir(home);
    mkdirSync(dir, { recursive: true });
    const plan = { files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/c.ts' }] };
    const receiptPath = join(dir, 'resumed.json');
    writeFileSync(receiptPath, JSON.stringify({ schema: RECEIPT_SCHEMA, plan, planDigest: planDigest(plan), fileKey: 'key',
      at: '2026-10-15T00:00:00.000Z', writeRun: { startedAt: '2026-10-15T01:00:00.000Z', completedWrites: 1 },
      lastWriteAt: '2026-10-15T01:01:00.000Z', stage: 'writing', outcome: 'uncertain',
      completedWrites: [{ path: 'src/a.ts', confirmedOnResume: true }, { path: 'src/b.ts' }] }));
    const first = deployStatus({ receiptPath, home });
    const later = deployStatus({ receiptPath, home });
    assert.equal(first.averageSecondsPerFile, 60);
    assert.equal(first.eta, '2026-10-15T01:02:00.000Z');
    assert.equal(later.eta, first.eta);
  });

  it('requires receipt selection and picks the newest receipt for an exact file key', t => {
    const home = mkdtempSync(join(tmpdir(), 'deploy-status-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const dir = deployDir(home);
    mkdirSync(dir, { recursive: true });
    const plan = { files: [{ path: 'src/a.ts' }] };
    for (const [name, key, at, sequence] of [['older', 'key', '2026-10-15T01:00:00.000Z', 1],
      ['selected', 'key', '2026-10-15T01:02:00.000Z', 2], ['other', 'other', '2026-10-15T01:03:00.000Z', 1]]) {
      writeFileSync(join(dir, `${name}.json`), JSON.stringify({ schema: RECEIPT_SCHEMA, plan, planDigest: planDigest(plan),
        fileKey: key, at, sequence, stage: 'deployed', outcome: 'ok', completedWrites: [{ path: 'src/a.ts' }] }));
    }
    assert.throws(() => deployStatus({ home }), /requires --receipt/);
    assert.equal(deployStatus({ fileKey: 'key', home }).receiptPath, join(dir, 'selected.json'));
    const byFile = spawnSync(process.execPath, [cliEntry, 'make', 'deploy', 'status', '--file', 'key', '--json'],
      { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
    assert.equal(byFile.status, 0, byFile.stderr);
    assert.equal(JSON.parse(byFile.stdout).receiptPath, join(dir, 'selected.json'));
    const cli = spawnSync(process.execPath, [cliEntry, 'make', 'deploy', 'status'],
      { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /requires --receipt/);
  });

  it('keeps old receipts without timing fields readable', t => {
    const home = mkdtempSync(join(tmpdir(), 'deploy-status-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const dir = deployDir(home);
    mkdirSync(dir, { recursive: true });
    const plan = { files: [{ path: 'src/a.ts' }] };
    const receiptPath = join(dir, 'old.json');
    writeFileSync(receiptPath, JSON.stringify({ schema: RECEIPT_SCHEMA, plan, planDigest: planDigest(plan), fileKey: 'old',
      at: '2026-10-15T01:00:00.000Z', stage: 'deployed', outcome: 'ok', completedWrites: [{ path: 'src/a.ts' }] }));
    const status = deployStatus({ receiptPath, home });
    assert.equal(status.lastWriteAt, null);
    assert.equal(status.averageSecondsPerFile, null);
    assert.equal(status.eta, null);
  });
});

describe('make deploy status (lease, read only)', () => {
  const receiptFor = (home, writes) => {
    const dir = deployDir(home);
    mkdirSync(dir, { recursive: true });
    const plan = { files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] };
    const receiptPath = join(dir, 'foreground.json');
    writeFileSync(receiptPath, JSON.stringify({ schema: RECEIPT_SCHEMA, plan, planDigest: planDigest(plan), fileKey: 'key',
      at: '2026-10-15T01:00:00.000Z', lastWriteAt: '2026-10-15T01:01:00.000Z', stage: 'writing', outcome: 'uncertain',
      completedWrites: writes }));
    return receiptPath;
  };

  it('shows live, expired and absent leases when no runner record exists, without changing the lease', async t => {
    const home = mkdtempSync(join(tmpdir(), 'deploy-status-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    receiptFor(home, [{ path: 'src/a.ts' }]);
    assert.match(formatDeployStatus(deployStatus({ fileKey: 'key', home })), /runner: none\nno lease$/);

    const owner = acquireDeployLock('key', { home, runId: 'foreground-run', leaseMs: 200 });
    const before = readDeployLease('key', { home });
    const live = deployStatus({ fileKey: 'key', home });
    assert.equal(live.runner, null);
    assert.deepEqual(live.lease, { state: 'live', runId: 'foreground-run', leaseUntil: new Date(before.leaseUntil).toISOString() });
    assert.match(formatDeployStatus(live), new RegExp(`runner: none\\nlease live until ${before.leaseUntil ? new Date(before.leaseUntil).toISOString() : ''} \\(run foreground-run\\)`));
    assert.doesNotMatch(JSON.stringify(live), new RegExp(before.token));

    await new Promise(resolve => setTimeout(resolve, 260));
    const expired = deployStatus({ fileKey: 'key', home });
    assert.deepEqual(expired.lease, { state: 'expired', runId: 'foreground-run', leaseUntil: new Date(before.leaseUntil).toISOString() });
    assert.match(formatDeployStatus(expired), new RegExp(`lease expired at ${expired.lease.leaseUntil} \\(run foreground-run\\)`));

    // Neither read touched the lease record: same revision, same sequence.
    const after = readDeployLease('key', { home });
    assert.equal(after.revision, before.revision);
    assert.equal(after.sequence, before.sequence);

    releaseDeployLock(owner);
    assert.deepEqual(deployStatus({ fileKey: 'key', home }).lease, { state: 'none' });
  });

  it('promises a finish time only while the writer of a runner-less deploy holds a live lease', async t => {
    const home = mkdtempSync(join(tmpdir(), 'deploy-status-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    // 1 of 2 files written in the 60 s after 01:00, so the last file is due at 01:02.
    receiptFor(home, [{ path: 'src/a.ts' }]);
    const none = deployStatus({ fileKey: 'key', home });
    assert.equal(none.eta, null);
    assert.doesNotMatch(formatDeployStatus(none), /expected finish/);

    const owner = acquireDeployLock('key', { home, runId: 'foreground-run', leaseMs: 200 });
    const live = deployStatus({ fileKey: 'key', home });
    assert.equal(live.eta, '2026-10-15T01:02:00.000Z');
    assert.match(formatDeployStatus(live), /\nexpected finish: 2026-10-15T01:02:00\.000Z\n/);

    await new Promise(resolve => setTimeout(resolve, 260));
    const expired = deployStatus({ fileKey: 'key', home });
    assert.equal(expired.runner, null);
    assert.equal(expired.lease.state, 'expired');
    assert.equal(expired.eta, null);
    const text = formatDeployStatus(expired);
    assert.doesNotMatch(text, /expected finish/);
    assert.match(text, /runner: none\nlease expired at \d{4}-\d\d-\d\dT[\d:.]+Z \(run foreground-run\)/);
    releaseDeployLock(owner);
  });

  it('reports an unreadable lease instead of failing the status', t => {
    const home = mkdtempSync(join(tmpdir(), 'deploy-status-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    receiptFor(home, []);
    const owner = acquireDeployLock('key', { home, runId: 'foreground-run' });
    const dir = join(home, '.figma-cli', 'deploys', 'locks');
    const lockDir = join(dir, readdirSync(dir)[0]);
    writeFileSync(join(lockDir, readdirSync(lockDir).find(name => name.endsWith('.json'))), '{not json');
    const status = deployStatus({ fileKey: 'key', home });
    assert.equal(status.lease.state, 'unreadable');
    assert.match(formatDeployStatus(status), /\nlease unreadable: Unreadable deploy lease for key/);
    assert.ok(owner);
  });

  it('shows the lease through the status command in text and JSON', t => {
    const home = mkdtempSync(join(tmpdir(), 'deploy-status-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    receiptFor(home, [{ path: 'src/a.ts' }]);
    const owner = acquireDeployLock('key', { home, runId: 'foreground-run' });
    const run = args => spawnSync(process.execPath, [cliEntry, 'make', 'deploy', 'status', '--file', 'key', ...args],
      { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
    const text = run([]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /runner: none\nlease live until \d{4}-\d\d-\d\dT[\d:.]+Z \(run foreground-run\)/);
    const json = run(['--json']);
    assert.equal(JSON.parse(json.stdout).lease.runId, 'foreground-run');
    assert.equal(JSON.parse(json.stdout).lease.state, 'live');
    releaseDeployLock(owner);
  });
});
