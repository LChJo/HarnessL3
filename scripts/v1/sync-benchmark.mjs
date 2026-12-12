// Exercise status and scoped verification on isolated Git workspaces. No user registrations or history.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { Archive } from '../../build/core/archive.js'
import { CurrentStateStore } from '../../build/core/current-state.js'
import { FreshnessManager } from '../../build/core/freshness.js'
import { PACKAGE_BUILD } from '../../build/core/package.js'
import { WorkspaceRegistry } from '../../build/core/workspace.js'

const { values } = parseArgs({ options: {
  files: { type: 'string', default: '10000' },
  workspaces: { type: 'string', default: '1' },
  rounds: { type: 'string', default: '3' },
  tracked: { type: 'boolean' },
} })
const files = Number(values.files), workspaces = Number(values.workspaces), rounds = Number(values.rounds)
for (const [number, min, max] of [[files, 10, 100000], [workspaces, 1, 4], [rounds, 1, 10]]) {
  assert(Number.isSafeInteger(number) && number >= min && number <= max)
}
const root = await mkdtemp(path.join(tmpdir(), 'harnessl3-sync-perf-'))
const seed = path.join(root, 'seed')
const managers = []
const log = data => console.log(JSON.stringify(data))
log({ node: process.version, platform: process.platform, threadPool: process.env.UV_THREADPOOL_SIZE ?? null, files, workspaces, rounds, tracked: !!values.tracked, build: PACKAGE_BUILD })

async function create(index) {
  const work = path.join(root, 'work-' + index), data = path.join(root, 'data-' + index)
  await mkdir(work)
  const git = (...args) => execFileSync('git', ['-C', work, ...args], { windowsHide: true, stdio: 'pipe' })
  git('init', '-b', 'main')
  const { worktree } = await new WorkspaceRegistry(data, { seedRoot: seed }).init(work)
  for (let i = 0; i < files; i += 100) {
    const directory = path.join(work, 'src', 'pkg-' + i, 'src')
    await mkdir(directory, { recursive: true })
    await Promise.all(Array.from({ length: Math.min(100, files - i) }, (_, j) =>
      writeFile(path.join(directory, 'file-' + j + '.ts'), 'export const n = ' + (i + j))))
  }
  if (values.tracked) git('add', '--', 'src')
  const store = path.join(data, 'worktrees', worktree.id)
  let queue = Promise.resolve(), heldMs = 0
  const serial = operation => {
    const result = queue.then(async () => {
      const start = performance.now()
      try { return await operation() } finally { heldMs += performance.now() - start }
    })
    queue = result.catch(() => {})
    return result
  }
  const manager = new FreshnessManager({ worktree, serial, archive: new Archive(store, { verification: 'operational' }), stateStore: new CurrentStateStore(store) })
  managers.push(manager)
  await manager.ready()
  let paths, version
  return async phase => {
    const before = manager.metrics(), previous = heldMs
    const start = performance.now()
    const proof = phase === 'verify' ? {
      schemaVersion: 1, requestId: randomUUID(), phaseId: randomUUID(), target: version.target,
      sourceEpoch: version.sourceEpoch, expectedSourceVersion: version.sourceVersion, expectedModelRevision: version.modelRevision,
      scope: { paths, entities: [] }, disposition: 'no-semantic-change', reason: 'Synthetic measurement',
      checks: [{ name: 'fixture', status: 'passed', evidence: [] }],
    } : null
    const pending = proof ? manager.verify(proof, seed) : manager.status(seed)
    let probe
    const timer = setInterval(() => {
      if (manager.metrics().completeCaptures === before.completeCaptures) return
      clearInterval(timer)
      const queued = performance.now()
      probe = serial(async () => Math.round(performance.now() - queued))
    }, 20)
    let state
    try { state = await pending } finally { clearInterval(timer) }
    const ms = Math.round(performance.now() - start)
    const probeMs = await probe
    assert.equal(state.scanPending, false)
    assert.equal(state.modelState, 'valid')
    if (!paths) {
      assert.equal(state.pendingPaths.length, files)
      paths = state.pendingPaths.slice(0, 9)
    }
    if (version) assert.deepEqual(state.sourceVersion, version.sourceVersion)
    if (proof) {
      assert.equal(state.scopeStatus, 'passed')
      assert.equal(state.pendingPaths.length, files - paths.length)
    }
    version = state
    const after = manager.metrics()
    const timings = Object.fromEntries(Object.keys(after).filter(key => (key.endsWith('Ms') && key !== 'gitCommandMs') || ['fileReads', 'bytesRead', 'gitProcesses', 'gitOutputBytes', 'coldDiscoveryRetries', 'interruptedCaptures'].includes(key)).map(key => [key, Math.round(after[key] - before[key])]))
    const gitCommandMs = Object.fromEntries(Object.entries(after.gitCommandMs).map(([name, value]) => [name, Math.round(value - (before.gitCommandMs[name] ?? 0))]))
    log({ index, phase, ms, gitCommandMs, serialMs: Math.round(heldMs - previous), probeMs, captures: after.completeCaptures - before.completeCaptures,
      ...timings, tree: state.sourceVersion.treeHash, peakMiB: Math.round(process.resourceUsage().maxRSS / 1024) })
  }
}

try {
  await mkdir(seed)
  await writeFile(path.join(seed, 'LICENSE'), 'fixture')
  const jobs = []
  for (let i = 0; i < workspaces; i++) jobs.push(await create(i))
  const run = async phase => {
    const results = await Promise.allSettled(jobs.map(job => job(phase)))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
  await run('cold')
  for (let i = 0; i < rounds; i++) {
    await run('status')
    await run('verify')
  }
} finally {
  await Promise.all(managers.map(manager => manager.close()))
  assert.equal(path.dirname(root), path.resolve(tmpdir()))
  assert.ok(path.basename(root).startsWith('harnessl3-sync-perf-'))
  await rm(root, { recursive: true, force: true, maxRetries: 4 })
}
