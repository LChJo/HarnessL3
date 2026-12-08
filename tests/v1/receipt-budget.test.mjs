import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fixture, binary } from './helpers.mjs'
import { spawnSync } from 'node:child_process'

test('TC07/22 large sync status is bounded and exact original paths remain recoverable', async t => {
  const f = await fixture(t, 'harness-v1-receipt-budget-', { legacy: false })
  const root = path.join(f.directory, 'plain')
  await mkdir(root)
  const paths = Array.from({ length: 256 }, (_, i) => 'source-with-a-long-name-for-receipt-budget-' + String(i).padStart(5, '0') + '.txt')
  await Promise.all(paths.map(file => writeFile(path.join(root, file), 'fixture')))
  assert.equal((await f.cli(['init'], { cwd: root })).code, 0)
  const status = await f.cli(['sync', 'status'], { cwd: root })
  assert.equal(status.code, 0)
  assert.ok(Buffer.byteLength(status.stdout) <= 8192, 'default status must fit the 8 KiB budget')
  const result = status.body.data.result
  assert.equal(result.pendingCount, paths.length)
  assert.equal(result.pendingPaths, undefined, 'a preview must not be treated as the complete pending set')
  assert.ok(result.pendingPathsPreview.length <= 20)
  assert.equal(result.scanPending, false)
  const ref = status.body.projection
  assert.equal(ref.complete, false)
  assert.equal(ref.recovery.state, 'cached')
  const restore = ['receipt', 'show', status.body.requestId, '--hash', ref.sha256]
  const full = await f.cli([...restore, '--full'], { cwd: root })
  assert.equal(full.code, 0)
  assert.deepEqual(full.body.data.result.pendingPaths, paths)
  assert.equal(createHash('sha256').update(full.stdout).digest('hex'), ref.sha256)
  const page = await f.cli([...restore, '--field', '/data/result/pendingPaths', '--offset', '20', '--limit', '20'], { cwd: root })
  assert.equal(page.code, 0)
  assert.deepEqual(page.body.data.result.items, paths.slice(20, 40))
  assert.equal(page.body.data.result.nextOffset, 40)
  assert.equal(page.body.data.result.sha256, ref.sha256)
  assert.ok(Buffer.byteLength(page.stdout) <= 8192)
})

test('TC08/22 verification, close and request recovery never repeat all pending paths by default', async t => {
  const f = await fixture(t, 'harness-v1-receipt-sync-', { legacy: false })
  const root = path.join(f.directory, 'plain')
  await mkdir(root)
  const paths = Array.from({ length: 256 }, (_, i) => 'source-with-a-long-name-for-receipt-budget-' + String(i).padStart(5, '0') + '.txt')
  await Promise.all(paths.map(file => writeFile(path.join(root, file), 'fixture')))
  const init = await f.cli(['init'], { cwd: root }), task = await f.cli(['task', 'start', '--title', 'receipt audit'], { cwd: root })
  assert.equal(init.code, 0); assert.equal(task.code, 0)
  const first = (await f.cli(['sync', 'status'], { cwd: root })).body.data.result
  const proof = state => ({ schemaVersion: 1, requestId: randomUUID(), target: init.body.target, phaseId: randomUUID(), sourceEpoch: state.sourceEpoch, expectedSourceVersion: state.sourceVersion, expectedModelRevision: state.modelRevision, scope: { paths: [paths[0]], entities: [] }, disposition: 'no-semantic-change', reason: 'Reviewed fixture', checks: [{ name: 'Fixture', status: 'passed', evidence: [paths[0]] }] })
  const verify = (p, args = []) => f.cli(['sync', 'verify', '--file', '-', ...args], { cwd: root, input: JSON.stringify(p) })
  await writeFile(path.join(root, paths[0]), 'changed')
  const latest = (await f.cli(['sync', 'status'], { cwd: root })).body.data.result
  const old = proof(first), failure = await verify(old)
  assert.equal(failure.code, 3)
  assert.equal(failure.body.error.code, 'SYNC_RACE')
  assert.equal(failure.body.error.details.recovery.reviewRequired, true)
  assert.deepEqual(failure.body.error.details.recovery.reviewScope, old.scope)
  assert.equal(failure.body.error.details.result.pendingCount, paths.length)
  assert.ok(Buffer.byteLength(failure.stdout) <= 8192)
  const replay = await verify(old, ['--full'])
  assert.equal(replay.code, 3)
  assert.equal(replay.body.error.details.replayed, true)
  assert.deepEqual(replay.body.error.details.result.pendingPaths, paths)
  const lookup = await f.cli(['request', 'status', old.requestId], { cwd: root })
  assert.equal(lookup.code, 0)
  assert.equal(lookup.body.data.result.state, 'completed')
  assert.ok(lookup.body.projection)
  assert.equal(lookup.body.data.result.receipt, undefined)
  assert.ok(lookup.body.data.result.receiptPreview)
  assert.ok(Buffer.byteLength(lookup.stdout) <= 8192)
  const valid = await verify(proof(latest))
  assert.equal(valid.code, 0)
  assert.equal(valid.body.data.result.scopeStatus, 'passed')
  assert.equal(valid.body.data.result.pendingCount, paths.length - 1)
  assert.ok(Buffer.byteLength(valid.stdout) <= 8192)
  const close = await f.cli(['task', 'close', task.body.data.taskId], { cwd: root })
  assert.equal(close.code, 0)
  assert.equal(close.body.data.result.syncStatus.state, 'pending')
  assert.equal(close.body.data.result.syncStatus.pendingCount, paths.length - 1)
  assert.ok(Buffer.byteLength(close.stdout) <= 8192)
  const original = await f.cli(['receipt', 'show', failure.body.requestId, '--hash', failure.body.projection.sha256, '--full'], { cwd: root })
  assert.equal(original.code, 3)
  assert.equal(createHash('sha256').update(original.stdout).digest('hex'), failure.body.projection.sha256)
  assert.deepEqual(original.body.error.details.result.pendingPaths, paths)
  assert.equal((await f.cli(['serve', 'stop'])).code, 0)
  const restored = await f.cli(['receipt', 'show', close.body.requestId, '--hash', close.body.projection.sha256, '--full'], { cwd: root })
  assert.equal(restored.code, 0)
  assert.equal(restored.body.data.result.syncStatus.pendingPaths.length, paths.length - 1)
  assert.equal(createHash('sha256').update(restored.stdout).digest('hex'), close.body.projection.sha256)
})

test('TC03/22 oversized parser diagnostics have bounded previews and exact Unicode-safe recovery', async t => {
  const f = await fixture(t, 'harness-v1-receipt-model-', { legacy: false })
  const root = path.join(f.directory, 'plain')
  await mkdir(root)
  assert.equal((await f.cli(['init'], { cwd: root })).code, 0)
  const model = path.join(root, '.harness', 'model', 'main.c4')
  const original = await readFile(model, 'utf8')
  await writeFile(model, original + '\nmodel {\n' + 'x'.repeat(175000) + '\n}\n')
  const invalid = await f.cli(['model', 'validate'], { cwd: root })
  assert.equal(invalid.code, 1)
  assert.equal(invalid.body.error.code, 'MODEL_INVALID')
  assert.ok(invalid.body.error.details.diagnosticCount >= 1)
  assert.ok(invalid.body.error.details.diagnosticsPreview[0].messagePreview.length <= 512)
  assert.ok(Buffer.byteLength(invalid.stdout) <= 8192)
  assert.ok(invalid.body.projection.originalBytes > 500000)
  const display = spawnSync(process.execPath, [binary, 'model', 'validate', '--data-dir', f.dataRoot, '--quiet-progress'], { cwd: root, encoding: 'utf8', windowsHide: true })
  assert.equal(display.status, 1)
  assert.equal(display.stdout, '')
  assert.ok(Buffer.byteLength(display.stderr) <= 8192)
  assert.equal(JSON.parse(display.stderr).error.code, 'MODEL_INVALID')
  const restore = ['receipt', 'show', invalid.body.requestId, '--hash', invalid.body.projection.sha256]
  const full = await f.cli([...restore, '--full'], { cwd: root })
  assert.equal(full.code, 1)
  assert.equal(createHash('sha256').update(full.stdout).digest('hex'), invalid.body.projection.sha256)
  assert.ok(full.body.error.details.diagnostics[0].message.length > 175000)
  const page = await f.cli([...restore, '--field', '/error/details/diagnostics/0/message', '--offset', '100', '--limit', '100'], { cwd: root })
  assert.equal(page.code, 0)
  assert.equal(page.body.data.result.text, full.body.error.details.diagnostics[0].message.slice(100, 200))
  assert.equal(page.body.data.result.nextOffset, 200)
  assert.equal((await f.cli(['receipt', 'show', invalid.body.requestId, '--hash', '0'.repeat(64), '--full'], { cwd: root })).body.error.code, 'NOT_FOUND')
  const guidance = await f.cli(['model', 'maintain'], { cwd: root })
  assert.equal(guidance.code, 0)
  assert.equal(guidance.body.data.result.modelState, 'invalid')
  assert.ok(Buffer.byteLength(guidance.stdout) <= 8192)
})


test('TC22 receipt cache rejects expired or corrupt exact references and remains bounded', async t => {
  const f = await fixture(t, 'harness-v1-receipt-cache-', { legacy: false })
  const { boundedReceipt, readReceipt, receiptPage } = await import('../../build/cli/receipt.js')
  const { DatabaseSync } = await import('node:sqlite')
  const make = message => ({ schemaVersion: 1, requestId: randomUUID(), target: null, replayed: false, ok: false, error: { code: 'MODEL_INVALID', message: 'Invalid', retryable: false, details: { diagnostics: [{ message }] } } })
  const original = make('汉😀'.repeat(5000)), projected = boundedReceipt(original, 'model validate', f.dataRoot)
  const ref = projected.projection
  assert.equal(ref.recovery.state, 'cached')
  assert.equal(receiptPage(readReceipt(f.dataRoot, original.requestId, ref.sha256), ref.sha256, '/error/details/diagnostics/0/message', 1, 3).text, '😀汉😀')
  const page = receiptPage(original, ref.sha256, '/error/details/diagnostics', 0, 20)
  assert.equal(page.items[0].oversized, true)
  assert.equal(page.items[0].field, '/error/details/diagnostics/0')
  assert.equal(page.nextOffset, null)
  const dbFile = path.join(f.dataRoot, 'cli-receipts.sqlite')
  const db = new DatabaseSync(dbFile)
  try {
    db.prepare('UPDATE receipts SET created = ? WHERE hash = ?').run(Date.now() - 86400000, ref.sha256)
    assert.throws(() => readReceipt(f.dataRoot, original.requestId, ref.sha256), { code: 'NOT_FOUND' })
    const fresh = make('x'.repeat(12000)), freshProjection = boundedReceipt(fresh, 'model validate', f.dataRoot)
    db.prepare('UPDATE receipts SET body = ? WHERE hash = ?').run('{}', freshProjection.projection.sha256)
    assert.throws(() => readReceipt(f.dataRoot, fresh.requestId, freshProjection.projection.sha256), { code: 'ARCHIVE_CORRUPT' })
    for (let i = 0; i < 65; i++) boundedReceipt(make(String(i) + 'x'.repeat(10000)), 'model validate', f.dataRoot)
    assert.equal(db.prepare('SELECT count(*) as n FROM receipts').get().n, 64)
    assert.equal(db.prepare('SELECT count(*) as n FROM receipts WHERE hash = ?').get(ref.sha256).n, 0)
    const blocked = path.join(f.directory, 'not-a-directory')
    await writeFile(blocked, 'file')
    const unavailable = boundedReceipt(original, 'model validate', blocked)
    assert.equal(unavailable.error.code, 'MODEL_INVALID')
    assert.equal(unavailable.projection.recovery.state, 'unavailable')
    assert.ok(Buffer.byteLength(JSON.stringify(unavailable)) <= 8192)
  } finally { db.close() }
})

test('TC22 oversized cache payloads respect the logical byte budget and per-entry limit', async t => {
  const f = await fixture(t, 'harness-v1-receipt-capacity-', { legacy: false })
  const { boundedReceipt } = await import('../../build/cli/receipt.js')
  const { DatabaseSync } = await import('node:sqlite')
  const make = size => ({ schemaVersion: 1, requestId: randomUUID(), target: null, replayed: false, ok: false, error: { code: 'MODEL_INVALID', message: 'Invalid', retryable: false, details: { diagnostics: [{ message: 'x'.repeat(size) }] } } })
  for (let i = 0; i < 3; i++) {
    const result = boundedReceipt(make(22 * 1024 * 1024), 'model validate', f.dataRoot)
    assert.equal(result.projection.recovery.state, 'cached')
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192)
  }
  const db = new DatabaseSync(path.join(f.dataRoot, 'cli-receipts.sqlite'))
  try {
    const row = db.prepare('SELECT count(*) as n, sum(bytes) as bytes FROM receipts').get()
    assert.equal(row.n, 2)
    assert.ok(row.bytes <= 64 * 1024 * 1024)
  } finally { db.close() }
  const result = boundedReceipt(make(33 * 1024 * 1024), 'model validate', f.dataRoot)
  assert.equal(result.projection.recovery.state, 'unavailable')
  assert.equal(result.projection.recovery.reason, 'receipt-exceeds-cache-entry-limit')
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192)
})

test('TC22 SQLite cache loading preserves unrelated runtime warnings', async t => {
  const f = await fixture(t, 'harness-v1-receipt-warning-', { legacy: false })
  const moduleUrl = new URL('../../build/cli/receipt.js', import.meta.url).href
  const script = `import { boundedReceipt } from ${JSON.stringify(moduleUrl)};
    import { randomUUID } from 'node:crypto';
    process.emitWarning('unrelated-before-cache', 'ExperimentalWarning');
    const response = { schemaVersion: 1, requestId: randomUUID(), target: null, replayed: false, ok: false, error: { code: 'MODEL_INVALID', message: 'Invalid', retryable: false, details: { diagnostics: [{ message: 'x'.repeat(12000) }] } } };
    const projected = boundedReceipt(response, 'model validate', ${JSON.stringify(f.dataRoot)});
    process.emitWarning('unrelated-after-cache', 'ExperimentalWarning');
    console.log(JSON.stringify(projected));`
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', windowsHide: true })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(JSON.parse(child.stdout).projection.recovery.state, 'cached')
  assert.match(child.stderr, /unrelated-before-cache/)
  assert.match(child.stderr, /unrelated-after-cache/)
  assert.doesNotMatch(child.stderr, /SQLite is an experimental feature/)
})
