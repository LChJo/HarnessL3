import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { tmpdir } from 'node:os'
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
  return { manager, seed }
}

for (const git of [true, false]) test('TC07 deep untracked includes respect ancestors and ignores in ' + (git ? 'Git' : 'directories'), async t => {
  const { manager, seed } = await fixture(t, git)
  const state = await manager.status(seed)
  assert.equal(state.scanPending, false, JSON.stringify([state.diagnostics, manager.recentInvalidations]))
  assert.deepEqual(state.pendingPaths, ['apps/a/b/lib/test.ts', 'apps/lib/x.ts', 'packages/a/src/joi/index.ts'])
  manager.watchEvent('packages/a/.gitignore', 'change')
  assert.ok(manager.currentState().sourceEpoch > state.sourceEpoch)
})

test('TC08 stale and interrupted checks preserve pending and replay without a new capture', async t => {
  const { manager, seed } = await fixture(t)
  const state = await manager.status(seed)
  assert.equal(state.scanPending, false, JSON.stringify([state.diagnostics, manager.recentInvalidations]))
  const proof = { schemaVersion: 1, requestId: randomUUID(), phaseId: randomUUID(), target: state.target, sourceEpoch: state.sourceEpoch, expectedSourceVersion: state.sourceVersion, expectedModelRevision: state.modelRevision, scope: { paths: ['packages/a/src/joi/index.ts'], entities: [] }, disposition: 'no-semantic-change', reason: 'fixture', checks: [{ name: 'fixture', status: 'passed', evidence: [] }] }
  const original = manager.capture.bind(manager)
  manager.capture = (...args) => {
    const pending = original(...args)
    manager.watchEvent('.git/HEAD', 'change')
    return pending
  }
  await assert.rejects(manager.verify(proof, seed), { code: 'SYNC_RACE' })
  assert.equal(manager.metrics().interruptedCaptures, 1)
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
