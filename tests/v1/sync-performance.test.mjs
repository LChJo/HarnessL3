import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Runtime } from '../../build/core/runtime.js'
import { fixture as runtimeFixture } from './helpers.mjs'
import { WorkspaceRegistry } from '../../build/core/workspace.js'
import { FreshnessManager } from '../../build/core/freshness.js'
import { Archive } from '../../build/core/archive.js'
import { CurrentStateStore } from '../../build/core/current-state.js'

async function fixture(t, git = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'harnessl3-deep-'))
  const work = path.join(root, 'work'), seed = path.join(root, 'seed')
  await mkdir(work)
  await mkdir(seed)
  await writeFile(path.join(seed, 'LICENSE'), 'test')
  if (git) execFileSync('git', ['init', '-b', 'main', work], { windowsHide: true })
  const registry = new WorkspaceRegistry(path.join(root, 'data'), { seedRoot: seed })
  const { paths, worktree } = await registry.init(work)
  const config = JSON.parse(await readFile(paths.config, 'utf8'))
  config.source = { includePatterns: ['packages/*/src/joi', 'apps/**/lib/*.ts'], excludePatterns: ['packages/drop'] }
  await writeFile(paths.config, JSON.stringify(config))
  for (const file of ['packages/a/src/joi/index.ts', 'packages/a/src/other.ts', 'packages/drop/src/joi/no.ts', 'apps/a/b/lib/test.ts', 'apps/lib/x.md', 'apps/lib/x.ts', 'packages/a/src/joi/skip.ts']) {
    await mkdir(path.dirname(path.join(work, file)), { recursive: true })
    await writeFile(path.join(work, file), 'test')
  }
  await writeFile(path.join(work, 'packages/a/.gitignore'), 'skip.ts\n')
  const store = path.join(root, 'data/worktrees', worktree.id)
  let queue = Promise.resolve()
  const serial = fn => { const next = queue.then(fn); queue = next.catch(() => {}); return next }
  const manager = new FreshnessManager({ worktree, archive: new Archive(store, { verification: 'operational' }), stateStore: new CurrentStateStore(store), serial })
  t.after(async () => {
    await manager.close()
    assert.equal(path.dirname(root), path.resolve(tmpdir()))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return { manager, seed, work, serial }
}

for (const git of [true, false]) test('TC07 deep untracked includes respect ancestors and ignores in ' + (git ? 'Git' : 'directories'), async t => {
  const { manager, seed } = await fixture(t, git)
  const state = await manager.status(seed)
  assert.equal(state.scanPending, false, JSON.stringify([state.diagnostics, manager.recentInvalidations]))
  assert.deepEqual(state.pendingPaths, ['apps/a/b/lib/test.ts', 'apps/lib/x.ts', 'packages/a/src/joi/index.ts'])
  manager.watchEvent('packages/a/.gitignore', 'change')
  assert.ok(manager.currentState().sourceEpoch > state.sourceEpoch)
})

test('TC07 a cold notification finishes discovery but retries before opening source files', async t => {
  const { manager, seed } = await fixture(t)
  const original = manager.capture.bind(manager)
  let interrupted = false
  manager.capture = (...args) => {
    const pending = original(...args)
    if (!interrupted) {
      interrupted = true
      manager.watchEvent('.git/HEAD', 'change')
    }
    return pending
  }
  const state = await manager.status(seed)
  assert.equal(state.scanPending, false)
  assert.equal(manager.metrics().fileReads, 6)
  assert.ok(manager.metrics().coldDiscoveryRetries >= 1)
  assert.ok(manager.metrics().completeCaptures <= 3)
})

function declaration(state) {
  return {
    schemaVersion: 1, requestId: randomUUID(), phaseId: randomUUID(), target: state.target, sourceEpoch: state.sourceEpoch,
    expectedSourceVersion: state.sourceVersion, expectedModelRevision: state.modelRevision,
    scope: { paths: ['packages/a/src/joi/index.ts'], entities: [] }, disposition: 'no-semantic-change',
    reason: 'fixture', checks: [{ name: 'fixture', status: 'passed', evidence: [] }],
  }
}

for (const git of [true, false]) test('TC08 second pass catches silent queue-time edits in ' + (git ? 'Git' : 'directories'), async t => {
  const { manager, seed, work, serial } = await fixture(t, git)
  const baseline = await manager.status(seed)
  manager.watcher.close()
  const before = manager.metrics()
  let readsAtQueue
  manager.serial = operation => {
    readsAtQueue = manager.metrics().fileReads - before.fileReads
    return serial(async () => {
      // No watcher invalidation. Even an undeclared same-size edit must invalidate this global binding.
      await writeFile(path.join(work, 'apps/lib/x.ts'), 'edit')
      return operation()
    })
  }
  const proof = declaration(baseline)
  try {
    await assert.rejects(manager.verify(proof, seed), { code: 'SYNC_RACE' })
  } finally { manager.serial = serial }
  assert.equal(readsAtQueue, 3)
  assert.equal(manager.metrics().fileReads - before.fileReads, 6)
  assert.deepEqual(manager.currentState().pendingPaths, baseline.pendingPaths)
  assert.equal(manager.currentState().scanPending, true)
})

test('TC08 unrelated commits run during the first pass and concurrent duplicates share one verification', async t => {
  const { manager, seed, serial } = await fixture(t)
  const baseline = await manager.status(seed)
  const before = manager.metrics()
  const proof = declaration(baseline)
  const capture = manager.capture.bind(manager)
  let probe
  manager.capture = (...args) => {
    const pending = capture(...args)
    probe = serial(async () => manager.metrics().fileReads - before.fileReads)
    return pending
  }
  const results = await Promise.all([manager.verify(proof, seed), manager.verify(proof, seed)])
  assert.equal(await probe, 0)
  assert.deepEqual(results.map(item => item.replayed).sort(), [false, true])
  assert.equal(results[0].seq, results[1].seq)
  const after = manager.metrics()
  assert.equal(after.completeCaptures - before.completeCaptures, 1)
  assert.equal(after.fileReads - before.fileReads, 6)
  assert.equal(after.bytesRead - before.bytesRead, 24)
  for (const name of ['enumerationMs', 'firstPassMs', 'secondPassMs', 'fileReadMs', 'fileOpenMs', 'fileHashMs', 'proofQueueHeldMs']) {
    assert.ok(after[name] > before[name], name)
  }
})

test('TC08 queue wait keeps the lease active and shutdown drains a prepared proof', async t => {
  const { manager, seed, serial } = await fixture(t)
  const baseline = await manager.status(seed)
  manager.leaseMs = 100
  let release, queued
  const gate = new Promise(resolve => { release = resolve })
  const waiting = new Promise(resolve => { queued = resolve })
  manager.serial = operation => {
    queued()
    return serial(async () => { await gate; return operation() })
  }
  const attempt = manager.verify(declaration(baseline), seed)
  await waiting
  manager.serial = serial
  await delay(250)
  const watching = manager.metrics().watcher
  const closing = manager.close()
  release()
  await closing
  assert.equal(watching, true)
  assert.equal((await attempt).scopeStatus, 'passed')
  assert.ok(manager.metrics().proofQueueWaitMs >= 100)
  assert.equal(manager.currentState().pendingPaths.length, 2)
})

test('TC08 stale and interrupted checks preserve pending and replay without a new capture', async t => {
  const { manager, seed } = await fixture(t)
  const state = await manager.status(seed)
  assert.equal(state.scanPending, false, JSON.stringify([state.diagnostics, manager.recentInvalidations]))
  const proof = declaration(state)
  const interruptedBeforeProof = manager.metrics().interruptedCaptures
  const original = manager.capture.bind(manager)
  manager.capture = (...args) => {
    const pending = original(...args)
    manager.watchEvent('.git/HEAD', 'change')
    return pending
  }
  await assert.rejects(manager.verify(proof, seed), { code: 'SYNC_RACE' })
  assert.equal(manager.metrics().interruptedCaptures - interruptedBeforeProof, 1)
  const count = manager.metrics().completeCaptures
  const stale = { ...proof, requestId: randomUUID() }
  for (const replayed of [false, true]) await assert.rejects(manager.verify(stale, seed), error => {
    assert.equal(error.code, 'SYNC_RACE')
    assert.equal(error.details.replayed, replayed)
    assert.equal(error.details.result.scanPending, true)
    assert.deepEqual(error.details.result.pendingPaths, state.pendingPaths)
    return true
  })
  assert.equal(manager.metrics().completeCaptures, count)
  assert.equal(manager.metrics().staleProofs, 1)
})

test('TC17 verified task preparation consumes status and only the commit re-reads source', async t => {
  const f = await runtimeFixture(t, 'harnessl3-prepared-', { legacy: false })
  const cwd = path.join(f.directory, 'work')
  await mkdir(cwd)
  await writeFile(path.join(cwd, 'a.ts'), '1')
  const runtime = new Runtime(f.dataRoot)
  try {
    const call = (operation, flags = {}, positionals = []) => runtime.execute({ operation, flags, positionals, cwd, requestId: randomUUID() })
    const init = await call('init')
    assert.equal(init.ok, true)
    const resource = await runtime.worktreeResources(init.data.result.worktree)
    const source = t.mock.method(resource.tasks, 'source')
    const status = t.mock.method(resource.freshness, 'status')
    const verified = await call('task start', { title: 'verified', mode: 'verified' })
    assert.equal(verified.ok, true, JSON.stringify(verified.error))
    assert.equal((await call('task prompt', {}, [verified.data.taskId])).ok, true)
    assert.equal((await call('task start', { title: 'snapshot' })).ok, true)
    assert.equal(status.mock.callCount(), 2)
    assert.equal(source.mock.callCount(), 2)
  } finally { await runtime.close() }
})
