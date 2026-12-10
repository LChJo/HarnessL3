import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, realpath, rename, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile as callbackExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkspaceRegistry } from '../../build/core/workspace.js';
import { Archive } from '../../build/core/archive.js';
import { FreshnessManager } from '../../build/core/freshness.js';
import { CurrentStateStore } from '../../build/core/current-state.js';
import { sha256 } from '../../build/core/json.js';

const execFile = promisify(callbackExecFile);
const git = (root, ...args) => execFile('git', ['-C', root, ...args], { windowsHide: true });
async function until(predicate, label, timeout = 15000) {
  const started = Date.now();
  while (!await predicate()) {
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for ' + label);
    await delay(25);
  }
}

// Native recursive watchers (macOS FSEvents in particular) can replay
// notifications produced while the fixture was being written. Wait for the
// observed epoch to stay unchanged across a full quiet window so call-count
// and archive assertions measure the test's own actions only.
async function settle(manager, quietMs = 500, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let epoch = manager.currentState().sourceEpoch;
  while (Date.now() < deadline) {
    await delay(quietMs);
    const next = manager.currentState().sourceEpoch;
    if (next === epoch && !manager.debounce && !manager.running) return;
    epoch = next;
  }
  throw new Error('Timed out waiting for watcher notifications to settle');
}

async function fixture(t, { extraSource = false, warm = false, leaseMs } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'harnessl3-freshness-'));
  const managers = [];
  t.after(async () => {
    for (const manager of managers) await manager.close();
    assert.ok(path.basename(root).startsWith('harnessl3-freshness-'));
    await rm(root, { recursive: true, force: true });
  });
  const checkout = path.join(root, 'current checkout');
  const dataRoot = path.join(root, 'machine data');
  const seedRoot = path.join(root, 'seed');
  await mkdir(checkout);
  await mkdir(seedRoot);
  await writeFile(path.join(seedRoot, 'LICENSE'), 'Test fixture\n');
  const globalIgnore = path.join(root, 'global ignore');
  await writeFile(globalIgnore, '');
  await git(checkout, 'init', '-b', 'main');
  await git(checkout, 'config', 'user.name', 'Harness Fixture');
  await git(checkout, 'config', 'user.email', 'fixture@example.invalid');
  await git(checkout, 'config', 'core.autocrlf', 'false');
  await git(checkout, 'config', 'core.excludesfile', globalIgnore);
  await writeFile(path.join(checkout, 'README.md'), 'source baseline\n');
  await writeFile(path.join(checkout, '.gitignore'), 'ignored/\n');
  if (extraSource) await writeFile(path.join(checkout, 'other.ts'), 'other baseline\n');
  await git(checkout, 'add', '.');
  await git(checkout, 'commit', '-m', 'Initial fixture');
  const registry = new WorkspaceRegistry(dataRoot, { seedRoot });
  const initialized = await registry.init(checkout);
  const config = await registry.readConfig(checkout);
  await writeFile(initialized.paths.config, JSON.stringify({ ...config, skills: { root: 'project-skills' } }));
  const skillsRoot = path.join(checkout, 'project-skills');
  await mkdir(skillsRoot);
  const archiveRoot = path.join(dataRoot, 'worktrees', initialized.worktree.id);
  let queue = Promise.resolve();
  let queued;
  const serial = (operation) => {
    queued?.();
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
  const create = async ({ warm: prewarm = false, stateStore = false } = {}) => {
    const archive = new Archive(archiveRoot);
    const manager = new FreshnessManager({ worktree: initialized.worktree, archive, serial, ...(stateStore ? { stateStore: new CurrentStateStore(archiveRoot) } : {}), ...(leaseMs === undefined ? {} : { leaseMs }) });
    managers.push(manager);
    await manager.ready();
    if (prewarm) { await manager.status(skillsRoot); await settle(manager); }
    return { manager, archive };
  };
  const { manager, archive } = await create({ warm });
  return { root, checkout, skillsRoot, globalIgnore, initialized, manager, archive, create, serial, watchQueue: (callback) => { queued = callback; } };
}

function proof(state, worktree, overrides = {}) {
  return {
    schemaVersion: 1, requestId: randomUUID(), target: { projectId: worktree.projectId, worktreeId: worktree.id }, phaseId: randomUUID(),
    sourceEpoch: state.sourceEpoch, expectedSourceVersion: state.sourceVersion, expectedModelRevision: state.modelRevision,
    scope: { paths: state.pendingPaths.length ? state.pendingPaths : ['README.md'], entities: [] }, disposition: 'no-semantic-change',
    reason: 'Reviewed the stated source paths against the current model.', checks: [{ name: 'Fixture review', status: 'passed', evidence: ['README.md'] }], ...overrides,
  };
}

test('TC07 a removed watched workspace suspends observation and preserves its history', async t => {
  const f = await fixture(t, { warm: true });
  await rm(f.checkout, { recursive: true, force: true });
  await f.manager.observe(f.skillsRoot);
  await delay(400);
  const epoch = f.manager.currentState().sourceEpoch;
  const seq = f.archive.seq;
  await f.manager.observe(f.skillsRoot);
  await f.manager.observe(f.skillsRoot);
  await delay(600);
  assert.equal(f.manager.currentState().sourceEpoch, epoch, 'an absent root must not generate epochs indefinitely');
  assert.equal(f.archive.seq, seq, 'an absent root must not append history indefinitely');
  assert.equal(f.manager.watcher, undefined, 'native watcher must be released while its root is absent');
  assert.equal(f.manager.currentState().scanPending, true);
  assert.ok(f.manager.currentState().diagnostics.some(item => item.code === 'SOURCE_ROOT_UNAVAILABLE'));
  assert.ok(f.archive.seq > 0, 'prior history remains available');
});

test('TC07 a returning workspace reattaches coverage and rejects its pre-disappearance proof', async t => {
  const f = await fixture(t, { warm: true });
  const baseline = await f.manager.status(f.skillsRoot);
  const old = proof(baseline, f.initialized.worktree);
  const moved = path.join(f.root, 'temporarily moved');
  await rename(f.checkout, moved);
  await f.manager.observe(f.skillsRoot);
  assert.equal(f.manager.currentState().scanPending, true);
  await rename(moved, f.checkout);
  const restored = await f.manager.status(f.skillsRoot);
  assert.ok(restored.sourceEpoch > baseline.sourceEpoch);
  assert.equal(restored.scanPending, false);
  assert.ok(f.manager.watcher);
  await assert.rejects(f.manager.verify(old, f.skillsRoot), { code: 'SYNC_RACE' });
  await settle(f.manager);
  const current = await f.manager.status(f.skillsRoot);
  assert.equal((await f.manager.verify(proof(current, f.initialized.worktree), f.skillsRoot)).state, 'verified');
});

test('TC08 epoch-only conflicts explain the actual mismatch and preserve their receipt after recovery', async t => {
  const f = await fixture(t, { warm: true });
  const baseline = await f.manager.status(f.skillsRoot);
  const declaration = proof(baseline, f.initialized.worktree);
  // A notification gap invalidates the proof even when bytes later match again.
  f.manager.gap();
  let receipt;
  await assert.rejects(f.manager.verify(declaration, f.skillsRoot), error => {
    assert.equal(error.code, 'SYNC_RACE');
    assert.deepEqual(error.details.result.sourceVersion, baseline.sourceVersion);
    assert.ok(error.details.conflicts.some(item => item.field === 'sourceEpoch' && item.expected === baseline.sourceEpoch && item.actual > baseline.sourceEpoch));
    assert.equal(error.details.recovery.nextAction, 'refresh-review-and-submit-new-proof');
    assert.equal(error.details.recovery.reuseRequestId, false);
    assert.equal(error.details.recovery.cause, 'observation-changed');
    assert.equal(error.details.recovery.reviewRequired, true);
    assert.deepEqual(error.details.recovery.reviewScope, declaration.scope);
    assert.equal(error.details.recovery.current.sourceEpoch, error.details.result.sourceEpoch);
    assert.match(error.message, /pending/);
    receipt = error.details;
    return true;
  });
  const fresh = await f.manager.status(f.skillsRoot);
  await f.manager.verify(proof(fresh, f.initialized.worktree), f.skillsRoot);
  await assert.rejects(f.manager.verify(declaration, f.skillsRoot), error => {
    assert.deepEqual(error.details.conflicts, receipt.conflicts);
    assert.equal(error.details.replayed, true);
    return true;
  });
  assert.equal(f.manager.currentState().state, 'verified');
});

test('TC07 background observation hashes changed leaves without promoting its baseline to a current full scan', async t => {
  const f = await fixture(t, { extraSource: true, warm: true });
  const baseline = await f.manager.status(f.skillsRoot);
  const capture = t.mock.method(f.manager, 'capture', () => { throw new Error('Unexpected complete source scan'); });
  await writeFile(path.join(f.checkout, 'README.md'), 'Changed source\n');
  await until(() => f.manager.currentState().sourceEpoch > baseline.sourceEpoch, 'source notification');
  // Let any replayed or duplicate native notification finish so the scheduled
  // background observation cannot race this explicit call into returning a
  // state without an incremental observation.
  await settle(f.manager);
  const observed = await f.manager.observe(f.skillsRoot);
  assert.equal(observed.state, 'pending');
  assert.equal(observed.scanPending, true);
  assert.deepEqual(observed.sourceVersion, baseline.sourceVersion);
  assert.ok(observed.sourceObservation.entries.some(entry => entry.path === 'README.md' && entry.contentHash === sha256(Buffer.from('Changed source\n'))));
  assert.ok(!observed.sourceObservation.entries.some(entry => entry.path === 'other.ts'));
  assert.equal(capture.mock.callCount(), 0);
  capture.mock.restore();
  const complete = await f.manager.status(f.skillsRoot);
  assert.notEqual(complete.sourceVersion.treeHash, baseline.sourceVersion.treeHash);
});

test('TC28 repeated notifications never append full synchronization history', async t => {
  const f = await fixture(t);
  // Drive the native notification boundary directly, without timing-dependent
  // multiplicity from the host watcher. No actual source bytes are changed.
  const paths = Array.from({ length: 8000 }, (_, i) => `src/feature-${String(i).padStart(5, '0')}/pending.ts`);
  f.manager.state.pendingPaths = paths;
  const before = f.archive.seq;
  for (let i = 0; i < 10; i++) {
    f.manager.markSource([paths[0]]);
    await f.manager.observedWrite;
  }
  assert.equal(f.manager.currentState().sourceEpoch, 10);
  assert.deepEqual(f.manager.currentState().pendingPaths, paths);
  assert.equal(f.archive.seq, before, 'background events are not durable business commits');
  for (let i = 0; i < 10000; i++) f.manager.markSource([paths[0]]);
  await f.serial(async () => undefined);
  assert.equal(f.manager.currentState().sourceEpoch, 10010);
  assert.deepEqual(f.manager.currentState().pendingPaths, paths);
  assert.equal(f.archive.seq, before);
  assert.deepEqual(await readdir(path.join(f.archive.root, 'snapshots')), []);
  for (let i = 0; i < 10000; i++) f.manager.markSource([`new/generated-${i}.ts`]);
  const storm = f.manager.currentState();
  assert.equal(storm.pendingWorkspace, true);
  assert.ok(storm.pendingPaths.length <= paths.length + 4097, 'path storm degrades to whole-workspace pending rather than unbounded state');
  assert.equal(f.archive.seq, before);
});

test('TC29 passive workspaces have no watcher and an idle lease expires without an archive commit or source scan', async t => {
  const f = await fixture(t, { leaseMs: 3000 });
  assert.equal(f.manager.watcher, undefined);
  assert.equal(f.manager.timer, undefined);
  const state = await f.manager.status(f.skillsRoot);
  assert.ok(f.manager.watcher);
  const archiveSeq = f.archive.seq;
  const capture = t.mock.method(f.manager, 'capture', () => { throw new Error('Idle coverage must not scan source'); });
  await until(() => !f.manager.watcher, 'lease expiration', 6000);
  assert.equal(f.manager.timer, undefined);
  assert.equal(f.manager.currentState().scanPending, true);
  assert.ok(f.manager.currentState().sourceEpoch > state.sourceEpoch);
  assert.equal(f.archive.seq, archiveSeq);
  assert.equal(capture.mock.callCount(), 0);
  capture.mock.restore();
  await assert.rejects(f.manager.verify(proof(state, f.initialized.worktree), f.skillsRoot), { code: 'SYNC_RACE' });
});

test('TC30 restart invalidates an issued proof even when the source bytes never changed', async t => {
  const f = await fixture(t);
  const state = await f.manager.status(f.skillsRoot);
  const issued = proof(state, f.initialized.worktree);
  const baseline = await f.manager.verify(proof(state, f.initialized.worktree), f.skillsRoot);
  await f.manager.close();
  const reopened = await f.create();
  assert.ok(reopened.manager.currentState().sourceEpoch > baseline.sourceEpoch);
  await assert.rejects(reopened.manager.verify(issued, f.skillsRoot), { code: 'SYNC_RACE' });
});

test('TC07 concurrent status callers share one complete reconciliation but a later call rechecks bytes', async t => {
  const f = await fixture(t, { warm: true });
  const original = f.manager.capture.bind(f.manager);
  const capture = t.mock.method(f.manager, 'capture', original);
  const results = await Promise.all([f.manager.status(f.skillsRoot), f.manager.status(f.skillsRoot), f.manager.status(f.skillsRoot)]);
  assert.equal(capture.mock.callCount(), 1);
  assert.ok(results.every(state => state.sourceVersion.treeHash === results[0].sourceVersion.treeHash));
  await f.manager.status(f.skillsRoot);
  assert.equal(capture.mock.callCount(), 2);
});

test('TC08 Git lock and reflog notifications do not invalidate a reviewed source declaration', async t => {
  const f = await fixture(t, { warm: true });
  const baseline = await f.manager.status(f.skillsRoot);
  const declaration = proof(baseline, f.initialized.worktree);
  // A Git client may acquire a lock or update its reflog without changing HEAD,
  // index entries, ignore rules or any source byte. Inject those native paths.
  for (const relative of ['.git/index.lock', '.git/HEAD.lock', '.git/logs/HEAD', '.git/objects/pack/tmp_pack_fixture', '.git/FETCH_HEAD']) f.manager.watchEvent(relative);
  assert.equal(f.manager.currentState().sourceEpoch, baseline.sourceEpoch);
  const verified = await f.manager.verify(declaration, f.skillsRoot);
  assert.equal(verified.state, 'verified');
});

test('TC08 repeated no-op fetches during verification preserve the issued Windows source binding', async t => {
  if (process.platform !== 'win32') { t.skip('Requires Windows native directory change notifications'); return; }
  const f = await fixture(t);
  const remote = path.join(f.root, 'remote.git');
  await git(f.root, 'clone', '--bare', f.checkout, remote);
  await git(f.checkout, 'remote', 'add', 'origin', remote);
  await git(f.checkout, 'fetch', 'origin');
  await git(f.checkout, 'remote', 'set-head', 'origin', 'main');
  await f.manager.status(f.skillsRoot);
  await settle(f.manager);
  const baseline = await f.manager.status(f.skillsRoot);
  const original = f.manager.capture.bind(f.manager);
  const before = f.manager.metrics().nativeEvents;
  const capture = t.mock.method(f.manager, 'capture', async root => {
    const result = await original(root);
    await git(f.checkout, 'fetch', 'origin');
    await delay(200);
    return result;
  });
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  assert.equal(capture.mock.callCount(), 1, 'verification captures the complete source once inside the commit queue');
  assert.ok(f.manager.metrics().nativeEvents > before, 'real fetch notifications were observed');
  assert.equal(verified.sourceEpoch, baseline.sourceEpoch);
  assert.deepEqual(verified.sourceVersion, baseline.sourceVersion);
  assert.equal(verified.state, 'verified');
});

test('TC08 Windows directory change notifications are distinct from Git metadata file changes and rename events', async t => {
  if (process.platform !== 'win32') { t.skip('Requires Windows native directory change notifications'); return; }
  const f = await fixture(t);
  await mkdir(path.join(f.checkout, '.git', 'refs', 'remotes', 'origin'), { recursive: true });
  await f.manager.status(f.skillsRoot);
  await settle(f.manager);
  const baseline = await f.manager.status(f.skillsRoot);
  f.manager.watcher.close();
  for (const relative of ['.git', '.git/objects', '.git/refs/remotes/origin', '.GIT/fetch_head']) f.manager.watchEvent(relative, 'change');
  assert.equal(f.manager.currentState().sourceEpoch, baseline.sourceEpoch);
  f.manager.watchEvent('.git/refs/remotes/origin/main', 'change');
  f.manager.watchEvent('.git', 'rename');
  await assert.rejects(f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot), error => {
    assert.equal(error.code, 'SYNC_RACE');
    assert.equal(error.details.recovery.path, '.git');
    assert.ok(error.details.recovery.recentInvalidations.some(item => item.path === '.git/refs/remotes/origin/main'));
    assert.ok(error.details.recovery.recentInvalidations.some(item => item.path === '.git'));
    return true;
  });
});

test('TC07 status absorbs a bounded burst of source notifications before returning a proof binding', async t => {
  const f = await fixture(t, { warm: true });
  // Native notification delivery is covered separately. Pin the interleaving
  // here so this regression measures full recapture rather than OS timing.
  f.manager.watcher.close();
  const original = f.manager.capture.bind(f.manager);
  let edits = 0;
  const capture = t.mock.method(f.manager, 'capture', async root => {
    const captured = await original(root);
    if (edits < 2) {
      await writeFile(path.join(f.checkout, 'README.md'), `source revision ${++edits}\n`);
      f.manager.markSource(['README.md']);
    }
    return captured;
  });
  const current = await f.manager.status(f.skillsRoot);
  assert.equal(current.scanPending, false);
  assert.equal(current.sourceVersion.status, 'dirty');
  assert.ok(capture.mock.callCount() >= 3);
  capture.mock.restore();
  await settle(f.manager);
  const fresh = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(fresh, f.initialized.worktree), f.skillsRoot);
  assert.equal(verified.state, 'verified');
});

test('TC07 continuous edits return bounded pending status with actionable diagnostics', async t => {
  const f = await fixture(t, { warm: true });
  f.manager.watcher.close();
  const original = f.manager.capture.bind(f.manager);
  let edits = 0;
  const capture = t.mock.method(f.manager, 'capture', async root => {
    const captured = await original(root);
    await writeFile(path.join(f.checkout, 'README.md'), `ongoing revision ${++edits}\n`);
    f.manager.markSource(['README.md']);
    return captured;
  });
  const current = await f.manager.status(f.skillsRoot);
  assert.equal(current.scanPending, true);
  assert.equal(current.state, 'pending');
  assert.ok(current.pendingPaths.includes('README.md'));
  assert.ok(current.diagnostics.some(item => item.code === 'SOURCE_CHANGING' && /pending/.test(item.message)));
  assert.ok(capture.mock.callCount() <= 3);
});

test('TC08 source-selecting Git metadata still invalidates a declaration', async t => {
  const f = await fixture(t, { warm: true });
  const baseline = await f.manager.status(f.skillsRoot);
  const declaration = proof(baseline, f.initialized.worktree);
  for (const relative of ['.git/index', '.git/HEAD', '.git/refs/heads/main', '.git/config', '.git/info/exclude', '.git/objects/info/alternates', '.git', '.git/unknown-state']) {
    const epoch = f.manager.currentState().sourceEpoch;
    f.manager.watchEvent(relative, relative === '.git' ? undefined : 'change');
    assert.ok(f.manager.currentState().sourceEpoch > epoch, relative);
  }
  await assert.rejects(f.manager.verify(declaration, f.skillsRoot), error => {
    assert.equal(error.code, 'SYNC_RACE');
    assert.equal(error.details.recovery.path, '.git/unknown-state');
    assert.ok(error.details.recovery.recentInvalidations.length <= 8);
    return true;
  });
});

test('TC16 compact state references share receipt bytes and restore alongside unchanged inline history', async t => {
  const f = await fixture(t, { warm: true });
  await f.manager.status(f.skillsRoot);
  const rows = f.archive.records({ kind: 'freshness-state' });
  assert.ok(rows.length);
  for (const row of rows) {
    assert.equal(row.payload.state, undefined);
    assert.equal(row.payload.stateHash, row.receiptHash);
    const snapshot = await f.archive.readSnapshot(row.payload.stateHash);
    assert.equal(snapshot.schemaVersion, 1);
    assert.deepEqual(snapshot.target, { projectId: f.initialized.worktree.projectId, worktreeId: f.initialized.worktree.id });
  }
  const baseline = f.manager.currentState();
  await f.manager.close();
  const old = await f.archive.commit({ scope: 'old-inline-state', requestId: randomUUID(), request: {}, payload: { kind: 'freshness-state', state: baseline }, receipt: baseline, archives: f.archive.references() });
  const before = await readFile(path.join(f.archive.root, 'journal.jsonl'));
  const restored = await f.create();
  assert.equal(restored.archive.seq, old.seq);
  assert.deepEqual(restored.manager.currentState().sourceVersion, baseline.sourceVersion);
  assert.equal(restored.manager.currentState().scanPending, true);
  assert.deepEqual(await readFile(path.join(f.archive.root, 'journal.jsonl')), before);
});

test('TC30 an older writer appending below the checkpoint generation cannot roll back conservative invalidation', async t => {
  const f = await fixture(t);
  const first = await f.create({ stateStore: true });
  first.manager.markSource(['README.md']);
  const baseline = await first.manager.status(f.skillsRoot);
  const checkpointEpoch = first.manager.currentState().sourceEpoch;
  assert.ok(checkpointEpoch > 0);
  assert.equal(first.archive.seq, 0, 'status persists a checkpoint, not a journal commit');
  await first.manager.close();
  // Simulate an older version on the same loose root: it never saw the
  // checkpoint and appends a lower-generation freshness record. Its early
  // pending state carries no complete-source references of its own.
  const regressed = { ...baseline, sourceEpoch: 0, lastCompleteSource: null, lastValidModelSnapshotHash: null, proofId: null, verifiedAt: null };
  const old = await f.archive.commit({ scope: 'old-inline-state', requestId: randomUUID(), request: {}, payload: { kind: 'freshness-state', state: regressed }, receipt: regressed, archives: f.archive.references() });
  assert.ok(old.seq > 0);
  const restored = await f.create({ stateStore: true });
  const current = restored.manager.currentState();
  assert.ok(current.sourceEpoch > checkpointEpoch, 'the issued generation must never regress');
  assert.equal(current.state, 'pending');
  assert.equal(current.scanPending, true);
  assert.ok(current.diagnostics.some(item => item.code === 'CURRENT_STATE_EPOCH_REGRESSED'));
});

test('TC07 watcher failure invalidates the old epoch and a complete status can restore coverage', async t => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const oldProof = proof(baseline, f.initialized.worktree);
  f.manager.watcher.emit('error', new Error('Injected coverage failure'));
  const gap = f.manager.currentState();
  assert.equal(gap.state, 'unknown');
  assert.ok(gap.sourceEpoch > baseline.sourceEpoch);
  assert.equal(gap.scanPending, true);
  assert.ok(gap.diagnostics.some(item => item.code === 'SOURCE_WATCH_ERROR'));
  const recovered = await f.manager.status(f.skillsRoot);
  assert.equal(recovered.scanPending, false);
  await assert.rejects(f.manager.verify(oldProof, f.skillsRoot), { code: 'SYNC_RACE' });
});

async function referencedDocument(t, { relative = 'decision.md' } = {}) {
  const f = await fixture(t, { extraSource: true });
  const document = path.join(f.checkout, relative);
  await mkdir(path.dirname(document), { recursive: true });
  await writeFile(document, 'Confirmed decision\n');
  const evidenceId = randomUUID(), entityId = randomUUID();
  await writeFile(path.join(f.checkout, '.harness', 'evidence.json'), JSON.stringify({ schemaVersion: 1, evidence: [
    { id: evidenceId, kind: 'document', claim: 'Confirmed decision', location: { path: relative }, hash: sha256(await readFile(document)), observedAt: new Date().toISOString() },
  ] }));
  await writeFile(path.join(f.checkout, '.harness', 'model', 'main.c4'), `specification { element system }
model { app = system "Application" { metadata {
  harness_id "${entityId}" brief "Confirmed decision" source "fact" status "verified" evidence "${evidenceId}" version "1"
} } }
`);
  return { ...f, document, relative, evidenceId, entityId };
}

async function linkedDocument(t) {
  const targetRelative = 'ignored/target/decision.md';
  const f = await referencedDocument(t, { relative: targetRelative });
  await symlink(path.dirname(f.document), path.join(f.checkout, 'ignored', 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const relative = 'ignored/alias/decision.md';
  const evidencePath = path.join(f.checkout, '.harness', 'evidence.json');
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  evidence.evidence[0].location.path = relative;
  await writeFile(evidencePath, JSON.stringify(evidence));
  return { ...f, relative, targetRelative };
}

test('TC07 linked document target writes and rollback invalidate old proofs outside the source scan', async t => {
  const f = await linkedDocument(t);
  await settle(f.manager);
  const baseline = await f.manager.status(f.skillsRoot);
  const oldProof = proof(baseline, f.initialized.worktree);
  const verified = await f.manager.verify({ ...oldProof, requestId: randomUUID() }, f.skillsRoot);
  await writeFile(f.document, 'Changed linked decision\n');
  await until(() => f.manager.currentState().sourceEpoch > verified.sourceEpoch, 'linked reference target change');
  await settle(f.manager);
  const changed = await f.manager.status(f.skillsRoot);
  assert.equal(changed.state, 'pending');
  assert.ok(changed.pendingPaths.includes(f.relative));
  assert.ok(changed.diagnostics.some(item => item.code === 'EVIDENCE_CHANGED' && item.evidenceId === f.evidenceId));
  await writeFile(f.document, 'Confirmed decision\n');
  await until(() => f.manager.currentState().sourceEpoch > changed.sourceEpoch, 'linked reference target rollback');
  await settle(f.manager);
  const restored = await f.manager.status(f.skillsRoot);
  assert.deepEqual(restored.sourceVersion, baseline.sourceVersion);
  assert.equal(restored.sourceScanRevision, baseline.sourceScanRevision);
  await assert.rejects(f.manager.verify(oldProof, f.skillsRoot), error => error.code === 'SYNC_RACE');
  const current = await f.manager.status(f.skillsRoot);
  assert.equal((await f.manager.verify(proof(current, f.initialized.worktree), f.skillsRoot)).state, 'verified');
});

test('TC07 a missing linked directory keeps its target recreation observed', async t => {
  const f = await linkedDocument(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  const target = await realpath(path.dirname(f.document));
  assert.equal(path.relative(await realpath(f.checkout), target).split(path.sep).join('/'), 'ignored/target');
  await rm(target, { recursive: true });
  await until(() => f.manager.currentState().sourceEpoch > verified.sourceEpoch, 'linked directory removal');
  const missing = await f.manager.status(f.skillsRoot);
  assert.ok(missing.diagnostics.some(item => item.code === 'EVIDENCE_MISSING' && item.evidenceId === f.evidenceId));
  const oldProof = proof(missing, f.initialized.worktree);
  await mkdir(target);
  await writeFile(f.document, 'Confirmed decision\n');
  await until(() => f.manager.currentState().sourceEpoch > missing.sourceEpoch, 'linked directory recreation');
  await f.manager.status(f.skillsRoot);
  await assert.rejects(f.manager.verify(oldProof, f.skillsRoot), error => error.code === 'SYNC_RACE');
  const current = await f.manager.status(f.skillsRoot);
  assert.equal((await f.manager.verify(proof(current, f.initialized.worktree), f.skillsRoot)).state, 'verified');
});

test('TC08 linked evidence failures and repaired pending paths match physical and alternative link scopes', async t => {
  const f = await linkedDocument(t);
  await symlink(path.dirname(f.document), path.join(f.checkout, 'ignored', 'second-alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const alternative = 'ignored/second-alias/decision.md';
  await settle(f.manager);
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  await writeFile(f.document, 'Changed linked decision\n');
  await until(() => f.manager.currentState().sourceEpoch > verified.sourceEpoch, 'linked scope input change');
  for (const relative of [f.relative, f.targetRelative, alternative]) {
    await settle(f.manager);
    const current = await f.manager.status(f.skillsRoot);
    await assert.rejects(f.manager.verify(proof(current, f.initialized.worktree, { scope: { paths: [relative], entities: [] } }), f.skillsRoot), error => {
      assert.equal(error.code, 'SYNC_UNRESOLVED');
      assert.equal(error.details.result.automaticChecks.find(item => item.name === 'referenced-evidence').status, 'failed');
      return true;
    });
  }
  const evidencePath = path.join(f.checkout, '.harness', 'evidence.json');
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  evidence.evidence[0].hash = sha256(await readFile(f.document));
  evidence.evidence[0].observedAt = new Date().toISOString();
  await writeFile(evidencePath, JSON.stringify(evidence));
  await settle(f.manager);
  const repaired = await f.manager.status(f.skillsRoot);
  const result = await f.manager.verify(proof(repaired, f.initialized.worktree, { scope: { paths: [alternative], entities: [] } }), f.skillsRoot);
  assert.equal(result.state, 'verified', JSON.stringify({ pendingPaths: result.pendingPaths, diagnostics: result.diagnostics }));
  assert.deepEqual(result.pendingPaths, []);
});

test('TC08 verifying one linked document preserves a pending sibling in the same directory', async t => {
  const f = await linkedDocument(t);
  const sibling = 'ignored/alias/sibling.md';
  const siblingPath = path.join(path.dirname(f.document), 'sibling.md');
  await writeFile(siblingPath, 'Sibling decision\n');
  const evidencePath = path.join(f.checkout, '.harness', 'evidence.json');
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  const siblingId = randomUUID();
  evidence.evidence.push({ ...evidence.evidence[0], id: siblingId, location: { path: sibling }, hash: sha256(await readFile(siblingPath)) });
  await writeFile(evidencePath, JSON.stringify(evidence));
  const modelPath = path.join(f.checkout, '.harness', 'model', 'main.c4');
  await writeFile(modelPath, (await readFile(modelPath, 'utf8')).replace(`evidence "${f.evidenceId}"`, `evidence "${f.evidenceId} ${siblingId}"`));
  const baseline = await f.manager.status(f.skillsRoot);
  await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  await writeFile(f.document, 'Changed linked decision\n');
  await writeFile(siblingPath, 'Changed sibling decision\n');
  const changed = await f.manager.status(f.skillsRoot);
  assert.ok(changed.diagnostics.some(item => item.code === 'EVIDENCE_CHANGED' && item.evidenceId === f.evidenceId));
  assert.ok(changed.diagnostics.some(item => item.code === 'EVIDENCE_CHANGED' && item.evidenceId === siblingId));
  for (const item of evidence.evidence) item.hash = sha256(await readFile(path.join(f.checkout, item.location.path)));
  await writeFile(evidencePath, JSON.stringify(evidence));
  const repaired = await f.manager.status(f.skillsRoot);
  const partial = await f.manager.verify(proof(repaired, f.initialized.worktree, { scope: { paths: [f.targetRelative], entities: [] } }), f.skillsRoot);
  assert.equal(partial.state, 'pending');
  assert.ok(partial.pendingPaths.includes(sibling));
  assert.ok(!partial.pendingPaths.includes(f.relative));
  const current = await f.manager.status(f.skillsRoot);
  const complete = await f.manager.verify(proof(current, f.initialized.worktree, { scope: { paths: [sibling], entities: [] } }), f.skillsRoot);
  assert.equal(complete.state, 'verified', JSON.stringify({ pendingPaths: complete.pendingPaths }));
  assert.deepEqual(complete.pendingPaths, []);
});

test('TC07 referenced documents inside .harness invalidate old proofs after a byte rollback', async t => {
  const f = await referencedDocument(t, { relative: '.harness/retained.md' });
  const baseline = await f.manager.status(f.skillsRoot);
  const oldProof = proof(baseline, f.initialized.worktree);
  const verified = await f.manager.verify({ ...oldProof, requestId: randomUUID() }, f.skillsRoot);
  await writeFile(f.document, 'Changed retained decision\n');
  await until(() => f.manager.currentState().sourceEpoch > verified.sourceEpoch, 'referenced .harness document change');
  const changed = await f.manager.status(f.skillsRoot);
  assert.equal(changed.state, 'pending');
  assert.ok(changed.pendingPaths.includes(f.relative));
  await writeFile(f.document, 'Confirmed decision\n');
  await until(() => f.manager.currentState().sourceEpoch > changed.sourceEpoch, 'referenced .harness document rollback');
  const restored = await f.manager.status(f.skillsRoot);
  assert.deepEqual(restored.sourceVersion, baseline.sourceVersion);
  assert.equal(restored.sourceScanRevision, baseline.sourceScanRevision);
  assert.equal(restored.modelRevision, baseline.modelRevision);
  await assert.rejects(f.manager.verify(oldProof, f.skillsRoot), error => error.code === 'SYNC_RACE');
  const current = await f.manager.status(f.skillsRoot);
  assert.equal((await f.manager.verify(proof(current, f.initialized.worktree), f.skillsRoot)).state, 'verified');
});

test('TC08 changed referenced documents remain visible and cannot be cleared by a passing caller declaration', async t => {
  const f = await referencedDocument(t);
  const baseline = await f.manager.status(f.skillsRoot);
  assert.equal((await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot)).state, 'verified');
  await writeFile(f.document, 'Changed decision\n');
  const changed = await f.manager.status(f.skillsRoot);
  await assert.rejects(f.manager.verify(proof(changed, f.initialized.worktree), f.skillsRoot), error => {
    assert.equal(error.code, 'SYNC_UNRESOLVED');
    assert.ok(error.details.result.diagnostics.some(item => item.code === 'EVIDENCE_CHANGED' && item.file === f.relative));
    assert.equal(error.details.result.automaticChecks.find(item => item.name === 'referenced-evidence').status, 'failed');
    return true;
  });
  assert.notEqual(f.manager.currentState().state, 'verified');
});

test('TC06 referenced document Git diagnostics distinguish ignored and untracked files without staging them', async t => {
  const f = await referencedDocument(t, { relative: 'ignored/设计 [draft].md' });
  const indexPath = path.join(f.checkout, '.git', 'index');
  const originalIndex = await readFile(indexPath);
  const ignored = await f.manager.status(f.skillsRoot);
  assert.ok(ignored.diagnostics.some(item => item.code === 'EVIDENCE_IGNORED' && item.file === f.relative));
  assert.equal((await f.manager.verify(proof(ignored, f.initialized.worktree), f.skillsRoot)).state, 'verified', 'Git advice does not require staging to verify healthy evidence');
  assert.deepEqual(await readFile(indexPath), originalIndex);
  await git(f.checkout, 'add', '-f', '--', f.relative);
  const tracked = await f.manager.status(f.skillsRoot);
  assert.ok(!tracked.diagnostics.some(item => ['EVIDENCE_IGNORED', 'EVIDENCE_UNTRACKED'].includes(item.code)));
  await git(f.checkout, 'rm', '--cached', '--', f.relative);
  await writeFile(path.join(f.checkout, '.gitignore'), 'other-output/\n');
  const untracked = await f.manager.status(f.skillsRoot);
  assert.ok(untracked.diagnostics.some(item => item.code === 'EVIDENCE_UNTRACKED' && item.file === f.relative));
});

test('TC07 explicit document references stay observed outside the source scan and reject proofs after a byte rollback', async t => {
  const f = await referencedDocument(t, { relative: 'ignored/decision.md' });
  const baseline = await f.manager.status(f.skillsRoot);
  const oldProof = proof(baseline, f.initialized.worktree);
  const verified = await f.manager.verify({ ...oldProof, requestId: randomUUID() }, f.skillsRoot);
  await writeFile(f.document, 'Changed ignored reference\n');
  await until(() => f.manager.currentState().sourceEpoch > verified.sourceEpoch, 'explicit reference change');
  assert.equal(f.manager.currentState().state, 'pending');
  const changed = await f.manager.status(f.skillsRoot);
  assert.deepEqual(changed.sourceVersion, baseline.sourceVersion, 'Reference observation does not expand the source manifest');
  assert.ok(changed.diagnostics.some(item => item.code === 'EVIDENCE_CHANGED'));
  await writeFile(f.document, 'Confirmed decision\n');
  await until(() => f.manager.currentState().sourceEpoch > changed.sourceEpoch, 'explicit reference rollback');
  const restored = await f.manager.status(f.skillsRoot);
  assert.deepEqual(restored.sourceVersion, baseline.sourceVersion);
  await assert.rejects(f.manager.verify(oldProof, f.skillsRoot), error => {
    assert.equal(error.code, 'SYNC_RACE', JSON.stringify(error.details?.result));
    return true;
  });
  const current = await f.manager.status(f.skillsRoot);
  assert.equal((await f.manager.verify(proof(current, f.initialized.worktree), f.skillsRoot)).state, 'verified');
});

test('TC08 moving a missing document repairs current evidence while preserving the archived reference', async t => {
  const f = await referencedDocument(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const archived = await f.archive.readSnapshot(baseline.lastValidModelSnapshotHash);
  await rm(f.document);
  const missing = await f.manager.status(f.skillsRoot);
  await assert.rejects(f.manager.verify(proof(missing, f.initialized.worktree), f.skillsRoot), error => {
    assert.equal(error.code, 'SYNC_UNRESOLVED');
    assert.ok(error.details.result.diagnostics.some(item => item.code === 'EVIDENCE_MISSING' && item.evidenceId === f.evidenceId));
    return true;
  });
  const moved = 'docs/retained-decision.md';
  await mkdir(path.join(f.checkout, 'docs'));
  await writeFile(path.join(f.checkout, moved), 'Confirmed decision\n');
  const evidencePath = path.join(f.checkout, '.harness', 'evidence.json');
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  evidence.evidence[0].location.path = moved;
  await writeFile(evidencePath, JSON.stringify(evidence));
  const repaired = await f.manager.status(f.skillsRoot);
  assert.equal((await f.manager.verify(proof(repaired, f.initialized.worktree), f.skillsRoot)).state, 'verified');
  const current = await f.archive.readSnapshot(f.manager.currentState().lastValidModelSnapshotHash);
  assert.equal(current.entities[0].id, f.entityId);
  assert.equal(current.evidence[0].id, f.evidenceId);
  assert.equal(current.evidence[0].location.path, moved);
  assert.deepEqual(await f.archive.readSnapshot(baseline.lastValidModelSnapshotHash), archived);
  assert.equal(archived.evidence[0].location.path, f.relative);
});

test('TC08 an unrelated local proof can be saved while referenced evidence remains unresolved', async t => {
  const f = await referencedDocument(t);
  const baseline = await f.manager.status(f.skillsRoot);
  await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  await writeFile(f.document, 'Changed decision\n');
  const changed = await f.manager.status(f.skillsRoot);
  const local = await f.manager.verify(proof(changed, f.initialized.worktree, { scope: { paths: ['other.ts'], entities: [] } }), f.skillsRoot);
  assert.equal(local.state, 'pending');
  assert.equal(local.scopeStatus, 'passed');
  assert.ok(local.pendingPaths.includes(f.relative));
  assert.equal(local.automaticChecks.find(item => item.name === 'referenced-evidence').status, 'passed');
  const entityScope = proof(local, f.initialized.worktree, { scope: { paths: [], entities: [f.entityId] } });
  await assert.rejects(f.manager.verify(entityScope, f.skillsRoot), error => error.code === 'SYNC_UNRESOLVED');
});

test('TC08 orphan evidence warnings do not block healthy current references to the same file', async t => {
  const f = await referencedDocument(t);
  const evidencePath = path.join(f.checkout, '.harness', 'evidence.json');
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  const orphanId = randomUUID();
  evidence.evidence.push({ ...evidence.evidence[0], id: orphanId, hash: '0'.repeat(64) });
  await writeFile(evidencePath, JSON.stringify(evidence));
  const state = await f.manager.status(f.skillsRoot);
  assert.ok(state.diagnostics.some(item => item.code === 'EVIDENCE_CHANGED' && item.evidenceId === orphanId));
  const verified = await f.manager.verify(proof(state, f.initialized.worktree), f.skillsRoot);
  assert.equal(verified.state, 'verified');
  assert.ok(verified.diagnostics.some(item => item.evidenceId === orphanId));
});

test('TC08 unreadable current evidence remains unresolved instead of being treated as a valid reference', async t => {
  const f = await referencedDocument(t);
  await rm(f.document);
  await mkdir(f.document);
  const state = await f.manager.status(f.skillsRoot);
  assert.ok(state.diagnostics.some(item => item.code === 'EVIDENCE_UNREADABLE' && item.evidenceId === f.evidenceId));
  await assert.rejects(f.manager.verify(proof(state, f.initialized.worktree), f.skillsRoot), error => error.code === 'SYNC_UNRESOLVED');
});

test('TC07 project-excluded evidence stays observed without changing the source scan policy', async t => {
  const f = await referencedDocument(t);
  const config = JSON.parse(await readFile(f.initialized.paths.config, 'utf8'));
  config.source.excludePatterns = [f.relative];
  await writeFile(f.initialized.paths.config, JSON.stringify(config));
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  await writeFile(f.document, 'Changed excluded decision\n');
  await until(() => f.manager.currentState().sourceEpoch > verified.sourceEpoch, 'project-excluded reference');
  const changed = await f.manager.status(f.skillsRoot);
  assert.deepEqual(changed.sourceVersion, baseline.sourceVersion);
  assert.equal(changed.sourceScanRevision, baseline.sourceScanRevision);
  assert.ok(changed.pendingPaths.includes(f.relative));
  await assert.rejects(f.manager.verify(proof(changed, f.initialized.worktree), f.skillsRoot), error => error.code === 'SYNC_UNRESOLVED');
});

test('TC08 Windows case-equivalent proof paths reject changed evidence and clear repaired aliases', async t => {
  if (process.platform !== 'win32') { t.skip('Requires native case-insensitive Windows path lookup'); return; }
  const f = await referencedDocument(t, { relative: 'ignored/decision.md' });
  const evidencePath = path.join(f.checkout, '.harness', 'evidence.json');
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  evidence.evidence[0].location.path = f.relative.toUpperCase();
  await writeFile(evidencePath, JSON.stringify(evidence));
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  await writeFile(f.document, 'Changed case-aliased decision\n');
  await until(() => f.manager.currentState().sourceEpoch > verified.sourceEpoch, 'case-equivalent proof input change');
  const changed = await f.manager.status(f.skillsRoot);
  const scope = { paths: [f.relative], entities: [] };
  await assert.rejects(f.manager.verify(proof(changed, f.initialized.worktree, { scope }), f.skillsRoot), error => {
    assert.equal(error.code, 'SYNC_UNRESOLVED');
    assert.equal(error.details.result.automaticChecks.find(item => item.name === 'referenced-evidence').status, 'failed');
    return true;
  });
  evidence.evidence[0].hash = sha256(await readFile(f.document));
  evidence.evidence[0].observedAt = new Date().toISOString();
  await writeFile(evidencePath, JSON.stringify(evidence));
  const repaired = await f.manager.status(f.skillsRoot);
  const result = await f.manager.verify(proof(repaired, f.initialized.worktree, { scope }), f.skillsRoot);
  assert.equal(result.state, 'verified');
  assert.deepEqual(result.pendingPaths, []);
});

test('TC07 Windows reference aliases with different casing still observe the real document', async t => {
  if (process.platform !== 'win32') { t.skip('Requires native case-insensitive Windows path lookup'); return; }
  const f = await referencedDocument(t, { relative: 'ignored/decision.md' });
  const evidencePath = path.join(f.checkout, '.harness', 'evidence.json');
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  evidence.evidence[0].location.path = f.relative.toUpperCase();
  await writeFile(evidencePath, JSON.stringify(evidence));
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  await writeFile(f.document, 'Changed case-aliased decision\n');
  await until(() => f.manager.currentState().sourceEpoch > verified.sourceEpoch, 'case-aliased reference event');
  const changed = await f.manager.status(f.skillsRoot);
  assert.equal(changed.state, 'pending');
  assert.ok(changed.diagnostics.some(item => item.code === 'EVIDENCE_CHANGED' && item.evidenceId === f.evidenceId));
});

test('TC07 initial status separates model validity from clean source and archives exact source rules', async (t) => {
  const f = await fixture(t);
  const state = await f.manager.status(f.skillsRoot);
  assert.equal(state.state, 'pending');
  assert.equal(state.modelState, 'valid');
  assert.equal(state.sourceVersion.status, 'clean');
  // Native watchers may replay notifications for fixture writes that happened
  // while the watcher started; the epoch counts those conservatively instead of
  // promising zero on every platform.
  assert.ok(Number.isSafeInteger(state.sourceEpoch) && state.sourceEpoch >= 0);
  assert.deepEqual(state.pendingPaths, ['.gitignore', 'README.md']);
  assert.ok(state.sourceScanRevision);
  const records = f.archive.records({ kind: 'freshness-state' });
  assert.ok(records.length);
  assert.ok(records.some(record => record.archives.length >= 4));
  for (const record of records) for (const reference of record.archives) if (reference.kind === 'snapshot') await f.archive.readSnapshot(reference.hash);
});

test('TC08 local proof clears only its explicit source scope and failed checks retain unresolved paths', async (t) => {
  const f = await fixture(t, { extraSource: true });
  const current = await f.manager.status(f.skillsRoot);
  const local = await f.manager.verify(proof(current, f.initialized.worktree, { scope: { paths: ['README.md'], entities: [] } }), f.skillsRoot);
  assert.equal(local.state, 'pending');
  assert.deepEqual(local.pendingPaths, ['.gitignore', 'other.ts']);
  const failed = proof(local, f.initialized.worktree, { checks: [{ name: 'Review incomplete', status: 'unknown', evidence: [] }] });
  await assert.rejects(f.manager.verify(failed, f.skillsRoot), (error) => error?.code === 'SYNC_UNRESOLVED');
  assert.equal(f.manager.currentState().state, 'failed');
  assert.deepEqual(f.manager.currentState().pendingPaths, ['.gitignore', 'other.ts']);
  const final = await f.manager.verify(proof(f.manager.currentState(), f.initialized.worktree), f.skillsRoot);
  assert.equal(final.state, 'verified');
  assert.deepEqual(final.pendingPaths, []);
  assert.ok(final.proofId);
});

test('TC08 watched source writes and byte rollback advance the epoch and reject an old proof', async (t) => {
  const f = await fixture(t);
  const current = await f.manager.status(f.skillsRoot);
  const oldProof = proof(current, f.initialized.worktree);
  const baseline = await readFile(path.join(f.checkout, 'README.md'));
  await writeFile(path.join(f.checkout, 'README.md'), 'temporary source change\n');
  await until(() => f.manager.currentState().sourceEpoch > current.sourceEpoch, 'source watcher epoch');
  await writeFile(path.join(f.checkout, 'README.md'), baseline);
  await assert.rejects(f.manager.verify(oldProof, f.skillsRoot), (error) => error?.code === 'SYNC_RACE');
  assert.equal(f.manager.currentState().state, 'pending');
  assert.ok(f.manager.currentState().pendingPaths.includes('README.md'));
  const refreshed = await f.manager.status(f.skillsRoot);
  assert.equal(refreshed.sourceVersion.treeHash, current.sourceVersion.treeHash);
  assert.ok(refreshed.sourceEpoch > current.sourceEpoch);
  await f.manager.close();
  const reopened = await f.create();
  assert.ok(reopened.manager.currentState().sourceEpoch >= refreshed.sourceEpoch);
  assert.notEqual((await reopened.manager.status(f.skillsRoot)).state, 'verified');
});

test('TC07 native-ignored output and skill edits do not advance the source epoch', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  await mkdir(path.join(f.checkout, 'ignored'));
  await writeFile(path.join(f.checkout, 'ignored', 'build.js'), 'ignored output');
  await writeFile(path.join(f.skillsRoot, 'SKILL.md'), 'editable skill bytes');
  await delay(500);
  const current = await f.manager.status(f.skillsRoot);
  assert.equal(current.sourceEpoch, verified.sourceEpoch);
  assert.equal(current.state, 'verified');
  assert.equal(current.sourceVersion.treeHash, verified.sourceVersion.treeHash);
  await rm(path.join(f.checkout, 'ignored'), { recursive: true });
  await delay(500);
  const afterIgnoredDeletion = await f.manager.status(f.skillsRoot);
  assert.equal(afterIgnoredDeletion.sourceEpoch, verified.sourceEpoch);
  assert.equal(afterIgnoredDeletion.state, 'verified');
});

test('TC07 model-only changes return pending without advancing sourceEpoch', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  const modelFile = path.join(f.checkout, '.harness', 'model', 'main.c4');
  const original = await readFile(modelFile, 'utf8');
  await writeFile(modelFile, original.replace('Project boundary;', 'Updated project boundary;'));
  await until(() => f.manager.currentState().state === 'pending', 'model pending');
  const current = await f.manager.status(f.skillsRoot);
  assert.equal(current.sourceEpoch, verified.sourceEpoch);
  assert.notEqual(current.modelRevision, verified.modelRevision);
  assert.equal(current.state, 'pending');
});

test('TC30 captured model rollback invalidates a declaration even when the original source and model bytes return', async t => {
  const f = await fixture(t, { warm: true });
  const baseline = await f.manager.status(f.skillsRoot);
  const old = proof(baseline, f.initialized.worktree);
  const modelFile = path.join(f.checkout, '.harness', 'model', 'main.c4');
  const original = await readFile(modelFile, 'utf8');
  await writeFile(modelFile, original.replace('Project boundary;', 'Rollback fixture changed boundary;'));
  f.manager.watchEvent('.harness/model/main.c4');
  const changed = await f.manager.status(f.skillsRoot);
  assert.notEqual(changed.modelRevision, baseline.modelRevision);
  await writeFile(modelFile, original);
  f.manager.watchEvent('.harness/model/main.c4');
  const restored = await f.manager.status(f.skillsRoot);
  assert.equal(restored.modelRevision, baseline.modelRevision);
  assert.ok(restored.sourceEpoch > baseline.sourceEpoch);
  await assert.rejects(f.manager.verify(old, f.skillsRoot), { code: 'SYNC_RACE' });
});

test('TC08 verification rechecks source inside the shared commit queue', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const request = proof(baseline, f.initialized.worktree);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const held = f.serial(async () => gate);
  let queued;
  const queuedPromise = new Promise((resolve) => { queued = resolve; });
  f.watchQueue(queued);
  const attempt = f.manager.verify(request, f.skillsRoot);
  await queuedPromise;
  f.watchQueue(undefined);
  await writeFile(path.join(f.checkout, 'README.md'), 'write after preflight, before commit\n');
  release();
  await held;
  await assert.rejects(attempt, (error) => error?.code === 'SYNC_RACE');
  assert.equal(f.manager.currentState().state, 'pending');
});

test('TC09 invalid current models retain the last valid identity and cannot produce a successful proof', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const request = proof(baseline, f.initialized.worktree);
  await writeFile(path.join(f.checkout, '.harness', 'model', 'main.c4'), 'not valid LikeC4 {');
  const current = await f.manager.status(f.skillsRoot);
  assert.equal(current.modelState, 'invalid');
  assert.equal(current.modelRevision, baseline.modelRevision);
  assert.ok(current.attemptedModelRevision);
  assert.notEqual(current.attemptedModelRevision, baseline.modelRevision);
  assert.equal(current.sourceVersion.status, 'clean');
  await assert.rejects(f.manager.verify(request, f.skillsRoot), (error) => ['MODEL_INVALID', 'SYNC_UNRESOLVED'].includes(error?.code));
  assert.notEqual(f.manager.currentState().state, 'verified');
});

test('TC08 proof replay returns the original receipt without clearing newer pending state', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const request = proof(baseline, f.initialized.worktree);
  const result = await f.manager.verify(request, f.skillsRoot);
  await writeFile(path.join(f.checkout, 'README.md'), 'later source\n');
  await until(() => f.manager.currentState().sourceEpoch > result.sourceEpoch, 'newer pending source');
  await f.manager.status(f.skillsRoot);
  const before = f.archive.seq;
  const replay = await f.manager.verify(request, f.skillsRoot);
  assert.equal(replay.replayed, true);
  assert.equal(replay.proofId, result.proofId);
  assert.equal(replay.state, 'verified');
  assert.equal(f.manager.currentState().state, 'pending');
  assert.equal(f.archive.seq, before);
});

test('TC08 invalid declared scope is recorded as a failure without leaving verifying state', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const request = proof(baseline, f.initialized.worktree, { scope: { paths: ['README.md'], entities: [randomUUID()] } });
  await assert.rejects(f.manager.verify(request, f.skillsRoot), (error) => error?.code === 'INVALID_ARGUMENT');
  assert.equal(f.manager.currentState().state, 'failed');
  assert.deepEqual(f.manager.currentState().pendingPaths, baseline.pendingPaths);
});

test('TC07 exclusion-policy changes advance epoch even when selected source bytes are unchanged', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const oldProof = proof(baseline, f.initialized.worktree);
  const config = JSON.parse(await readFile(f.initialized.paths.config, 'utf8'));
  config.source.excludePatterns = ['future-output/**'];
  await writeFile(f.initialized.paths.config, JSON.stringify(config));
  const current = await f.manager.status(f.skillsRoot);
  assert.deepEqual(current.sourceVersion, baseline.sourceVersion);
  assert.notEqual(current.sourceScanRevision, baseline.sourceScanRevision);
  assert.ok(current.sourceEpoch > baseline.sourceEpoch);
  await assert.rejects(f.manager.verify(oldProof, f.skillsRoot), (error) => error?.code === 'SYNC_RACE');
});

test('TC08 unknown source rules cannot be replaced by an empty successful verification scope', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  await rm(f.globalIgnore);
  await mkdir(f.globalIgnore);
  const current = await f.manager.status(f.skillsRoot);
  assert.equal(current.sourceVersion.status, 'unknown');
  assert.equal(current.sourceVersion.treeHash, null);
  assert.equal(current.sourceScanRevision, null);
  assert.notEqual(current.state, 'verified');
  await assert.rejects(f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot), (error) => error?.code === 'SYNC_UNRESOLVED');
});

test('TC16 missing freshness archives degrade synchronization while intact archive receipts remain readable', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const intactReceipt = f.archive.records().at(-1).receiptHash;
  await f.manager.close();
  await rm(path.join(f.archive.root, 'snapshots', baseline.lastCompleteSource.references.manifest + '.json'));
  const reopened = await f.create();
  assert.equal(reopened.manager.currentState().state, 'unknown');
  assert.equal(reopened.archive.status, 'recovery-required');
  assert.ok(await reopened.archive.readSnapshot(intactReceipt));
  await assert.rejects(reopened.manager.status(f.skillsRoot), (error) => error?.code === 'ARCHIVE_CORRUPT');
});

test('TC07 pending lists only byte-changed paths after a tracked edit', async (t) => {
  const f = await fixture(t, { extraSource: true });
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  assert.equal(verified.state, 'verified');
  await settle(f.manager);
  await writeFile(path.join(f.checkout, 'other.ts'), 'changed other\n');
  await until(() => f.manager.currentState().sourceEpoch > verified.sourceEpoch, 'tracked edit event');
  const changed = await f.manager.status(f.skillsRoot);
  assert.equal(changed.state, 'pending');
  assert.deepEqual(changed.pendingPaths, ['other.ts']);
  assert.equal(changed.unattested, undefined);
  assert.deepEqual(f.manager.scope(), { includePatterns: ['**'], excludePatterns: [] });
});

test('TC08 a coverage gap without byte changes keeps the workspace unattested until a new declaration', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  assert.equal(verified.state, 'verified');
  await settle(f.manager);
  f.manager.gap();
  const afterGap = await f.manager.status(f.skillsRoot);
  assert.equal(afterGap.state, 'pending');
  assert.equal(afterGap.unattested, true);
  assert.equal(afterGap.unattestedReason, 'unknown-event');
  assert.deepEqual(afterGap.pendingPaths, []);
  assert.ok(afterGap.sourceEpoch > verified.sourceEpoch);
  await assert.rejects(f.manager.verify({ ...proof(verified, f.initialized.worktree), requestId: randomUUID() }, f.skillsRoot), (error) => error?.code === 'SYNC_RACE');
  const current = await f.manager.status(f.skillsRoot);
  const declared = await f.manager.verify(proof(current, f.initialized.worktree), f.skillsRoot);
  assert.equal(declared.state, 'verified');
  assert.equal(declared.unattested, undefined);
  assert.deepEqual(declared.pendingPaths, []);
});

test('TC08 a restarted manager starts unattested and a new declaration clears it', async (t) => {
  const f = await fixture(t);
  const baseline = await f.manager.status(f.skillsRoot);
  const verified = await f.manager.verify(proof(baseline, f.initialized.worktree), f.skillsRoot);
  assert.equal(verified.state, 'verified');
  await settle(f.manager);
  await f.manager.close();
  const reopened = await f.create({ stateStore: true });
  const restored = await reopened.manager.status(f.skillsRoot);
  assert.equal(restored.state, 'pending');
  assert.equal(restored.unattested, true);
  assert.equal(restored.unattestedReason, 'service-restart');
  assert.deepEqual(restored.pendingPaths, []);
  const declared = await reopened.manager.verify(proof(restored, f.initialized.worktree), f.skillsRoot);
  assert.equal(declared.state, 'verified');
  assert.equal(declared.unattested, undefined);
});

test('TC07 a narrowed source policy drops out-of-scope pending paths and pends the whole new scope', async (t) => {
  const f = await fixture(t, { extraSource: true });
  const baseline = await f.manager.status(f.skillsRoot);
  assert.deepEqual(baseline.pendingPaths, ['.gitignore', 'README.md', 'other.ts']);
  const config = JSON.parse(await readFile(f.initialized.paths.config, 'utf8'));
  config.source.includePatterns = ['README.md'];
  await writeFile(f.initialized.paths.config, JSON.stringify(config));
  const narrowed = await f.manager.status(f.skillsRoot);
  assert.deepEqual(narrowed.pendingPaths, ['README.md']);
  assert.notEqual(narrowed.sourceScanRevision, baseline.sourceScanRevision);
  assert.ok(narrowed.sourceEpoch > baseline.sourceEpoch);
  const verified = await f.manager.verify(proof(narrowed, f.initialized.worktree), f.skillsRoot);
  assert.equal(verified.state, 'verified', JSON.stringify({ pendingPaths: verified.pendingPaths, diagnostics: verified.diagnostics }));
});

test('TC07 a narrowed source policy keeps pending paths that entities still reference', async (t) => {
  const f = await referencedDocument(t, { relative: 'docs/decision.md' });
  const baseline = await f.manager.status(f.skillsRoot);
  assert.ok(baseline.pendingPaths.includes(f.relative));
  const config = JSON.parse(await readFile(f.initialized.paths.config, 'utf8'));
  config.source.includePatterns = ['README.md'];
  await writeFile(f.initialized.paths.config, JSON.stringify(config));
  const narrowed = await f.manager.status(f.skillsRoot);
  assert.deepEqual(narrowed.pendingPaths, ['README.md', f.relative]);
});

test('TC07 pending drops existing paths outside the current scope and keeps deleted ones', async (t) => {
  const f = await fixture(t, { extraSource: true });
  await mkdir(path.join(f.checkout, 'ignored'), { recursive: true });
  await writeFile(path.join(f.checkout, 'ignored', 'kept.ts'), 'outside the scope\n');
  await settle(f.manager);
  const baseline = await f.manager.status(f.skillsRoot);
  assert.deepEqual(baseline.pendingPaths, ['.gitignore', 'README.md', 'other.ts']);
  // Simulate paths left pending by an earlier, wider scope: one still exists, one was deleted.
  f.manager.state.pendingPaths = [...baseline.pendingPaths, 'ignored/kept.ts', 'ignored/removed.ts'].sort();
  const current = await f.manager.status(f.skillsRoot);
  assert.deepEqual(current.pendingPaths, ['.gitignore', 'README.md', 'ignored/removed.ts', 'other.ts']);
});
