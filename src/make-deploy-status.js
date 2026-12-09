import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deployDir, readReceipt } from './make-deploy.js';
import { readDeployRunner } from './make-deploy-runner.js';
import { readDeployLease } from './make-deploy-lock.js';

// The writer lease as a plain read: no fence, no renewal, no token. leaseUntil 0 is a
// lease an earlier status read fenced after it expired, so its original time is gone.
function readLease(fileKey, home) {
  try {
    const lease = readDeployLease(fileKey, { home });
    if (!lease.token) return { state: 'none' };
    const state = lease.leaseUntil > Date.now() ? 'live' : 'expired';
    return { state, runId: lease.runId, leaseUntil: lease.leaseUntil > 0 ? new Date(lease.leaseUntil).toISOString() : null };
  } catch (error) { return { state: 'unreadable', error: error.message }; }
}

// A writer that is not alive will not finish the remaining writes, so no finish time is promised.
const canFinish = (runner, lease) => runner ? runner.alive : lease?.state === 'live';

// A local receipt and runner view. No Make client, git, or GitHub operation is involved.
export function deployStatus({ receiptPath, fileKey, home } = {}) {
  if (receiptPath && fileKey) throw new Error('Choose --receipt or --file.');
  if (!receiptPath && !fileKey) throw new Error('Deploy status requires --receipt <path> or --file <key>.');
  const dir = deployDir(home);
  const paths = receiptPath ? [receiptPath] : existsSync(dir)
    ? readdirSync(dir).filter(name => name.endsWith('.json')).map(name => join(dir, name)) : [];
  const receipts = paths.map(path => {
    try { return readReceipt(path); }
    catch (error) { if (receiptPath) throw error; return null; }
  }).filter(receipt => receipt && (!fileKey || receipt.fileKey === fileKey));
  receipts.sort((a, b) => (b.sequence || 0) - (a.sequence || 0));
  const receipt = receipts[0];
  // Read the lease before the runner read, which may fence an expired lease and reset its time.
  const lease = receipt || fileKey ? readLease(receipt?.fileKey ?? fileKey, home) : null;
  const latestRunner = receiptPath ? null : readDeployRunner(fileKey, { home });
  if (!receiptPath && receipts.length > 1 && !receipt?.sequence && !latestRunner) throw new Error(`Receipts for ${fileKey} predate deploy sequencing; select one with --receipt.`);
  const runner = receipt?.runnerId ? readDeployRunner(receipt.fileKey, { home, runId: receipt.runnerId }) : latestRunner;
  if (!receipt && !runner) throw new Error(fileKey ? `No local deploy receipt or runner for ${fileKey}.` : 'No local deploy receipts found.');
  if (!receipt || (latestRunner && latestRunner.sequence > (receipt.sequence || 0))) return { fileKey: latestRunner.fileKey, receiptPath: null, deployId: null, completedWrites: 0, totalWrites: null,
    stage: 'starting', outcome: 'uncertain', startedAt: latestRunner.startedAt, lastWriteAt: null,
    averageSecondsPerFile: null, eta: null, runner: latestRunner, lease };
  const completed = new Set((receipt.completedWrites || []).filter(write => !write.uncertain && !write.backupOnly).map(write => write.path)).size;
  const total = receipt.plan.files.length;
  const startedMs = Date.parse(receipt.at);
  const lastWriteAt = receipt.lastWriteAt || null;
  const lastMs = Date.parse(lastWriteAt);
  const segmentMs = receipt.writeRun ? Date.parse(receipt.writeRun.startedAt) : startedMs;
  const segmentWrites = receipt.writeRun ? receipt.writeRun.completedWrites : completed;
  const averageSecondsPerFile = segmentWrites && Number.isFinite(lastMs) && Number.isFinite(segmentMs) && lastMs >= segmentMs
    ? Math.round((lastMs - segmentMs) / segmentWrites / 1000) : null;
  const remaining = Math.max(0, total - completed);
  const publicRunner = runner?.id && runner.id === receipt.runnerId ? runner : null;
  const eta = canFinish(publicRunner, lease) && receipt.stage === 'writing' && receipt.outcome === 'uncertain' && remaining && averageSecondsPerFile != null
    ? new Date(lastMs + remaining * averageSecondsPerFile * 1000).toISOString() : null;
  return { receiptPath: receipt.receiptPath, deployId: receipt.deployId, fileKey: receipt.fileKey,
    completedWrites: completed, totalWrites: total, stage: receipt.stage, outcome: receipt.outcome,
    startedAt: receipt.at, lastWriteAt, averageSecondsPerFile, eta,
    runner: publicRunner, lease };
}

const runnerText = runner => {
  const who = `run ${runner.id}, PID ${runner.pid}`;
  if (runner.state === 'running') return `running, alive (${who})`;
  if (runner.state === 'died') return `died, not alive: ${runner.reason === 'lease-expired' ? 'lease expired' : runner.reason || 'no final record'} (${who}${runner.observedAt ? `, observed ${runner.observedAt}` : ''})`;
  return `${runner.state}, not alive (${who}, exit ${runner.exitCode ?? runner.signal ?? 'unknown'})`;
};
const leaseText = lease => !lease ? null : lease.state === 'live' ? `lease live until ${lease.leaseUntil} (run ${lease.runId})`
  : lease.state === 'expired' ? `lease expired${lease.leaseUntil ? ` at ${lease.leaseUntil}` : ''} (run ${lease.runId})`
  : lease.state === 'unreadable' ? `lease unreadable: ${lease.error}` : 'no lease';

export function formatDeployStatus(status) {
  const { runner, lease } = status;
  const lines = [`deploy: ${status.completedWrites}/${status.totalWrites ?? '?'} ${status.stage} (${status.outcome})`,
    `started: ${status.startedAt}`, `last write: ${status.lastWriteAt || 'none'}`,
    `average: ${status.averageSecondsPerFile == null ? 'unknown' : `${status.averageSecondsPerFile}s/file`}`];
  if (canFinish(runner, lease)) lines.push(`expected finish: ${status.eta || 'unknown'}`);
  lines.push(`receipt: ${status.receiptPath || 'pending'}`, `runner: ${runner ? runnerText(runner) : 'none'}`);
  if (leaseText(lease)) lines.push(leaseText(lease));
  if (runner) lines.push(`log: ${runner.logPath}`);
  return lines.join('\n');
}
