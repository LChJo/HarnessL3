import { execFile as callbackExecFile } from 'node:child_process'
import { promisify, isDeepStrictEqual } from 'node:util'
import { readFile, writeFile, mkdir, rename, mkdtemp, realpath, rm, lstat } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { canonicalJson, parseJsonStrict } from '../build/core/json.js'
import { runtimeFingerprint, parsePackageBuild } from '../build/core/package.js'
import { resolveDataRoot } from '../build/core/environment.js'
import { canonicalPath, isWithin } from '../build/core/paths.js'

const execFile = promisify(callbackExecFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const binary = path.join(root, 'bin/harnessl3.mjs')
const failure = (code, message, details = {}) => Object.assign(new Error(message), { code, details })
const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex')
const packet = data => ({ packet: data.packet, skillPlan: data.skillPlan, binding: data.binding })

export async function verifyInstallation(options = {}) {
  const started = Date.now(), timeoutMs = options.timeoutMs ?? 120_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw failure('INVALID_ARGUMENT', 'timeout-ms must be from 1 to 600000')
  const mode = options.mode ?? 'basic'
  if (!['basic', 'full'].includes(mode)) throw failure('INVALID_ARGUMENT', 'mode must be basic or full')
  const deadline = started + timeoutMs
  const report = { schemaVersion: 1, ok: false, mode, stage: 'package', checks: [], pathCheck: 'not-requested', historyCheck: 'not-requested', smoke: { status: 'not-requested' }, elapsedMs: 0 }
  const progress = message => process.stderr.write(`HarnessL3 verification (${Date.now() - started}ms): ${message}\n`)
  const command = async (args, requestId = randomUUID(), json = true, scope = {}) => {
    const waitMs = scope.cleanup ? 15_000 : Math.max(1, deadline - Date.now())
    const dataDir = scope.dataDir ?? options.dataDir
    const arguments_ = [binary, ...args, ...(json ? ['--json', '--request-id', requestId, '--timeout-ms', String(waitMs)] : []), ...(json && dataDir ? ['--data-dir', dataDir] : [])]
    let stdout, failed = false
    try { ({ stdout } = await execFile(process.execPath, arguments_, { cwd: scope.cwd, env: scope.env, windowsHide: true, timeout: waitMs, maxBuffer: 32 * 1024 * 1024 })) }
    catch (error) {
      if (json && !error.killed && typeof error.stdout === 'string' && error.stdout.trim()) { stdout = error.stdout; failed = true }
      else throw failure(error.killed ? 'VERIFICATION_TIMEOUT' : 'CLI_UNAVAILABLE', 'The installed CLI did not complete verification', { requestId, operation: args.join(' '), outcome: 'unknown' })
    }
    if (!json) return stdout.trim()
    let body
    try { body = parseJsonStrict(stdout) } catch { throw failure('INVALID_RESPONSE', 'The installed CLI did not return one JSON result', { requestId }) }
    if (body.requestId !== requestId) throw failure('INVALID_RESPONSE', 'The installed CLI returned a different requestId', { requestId })
    if (!body.ok) throw failure(body.error?.code ?? 'CLI_FAILED', body.error?.message ?? 'The installed CLI rejected verification', { requestId, ...body.error?.details })
    if (failed || body.data?.status === 'partial') throw failure('CLI_INCOMPLETE', 'The installed CLI did not complete the verification operation', { requestId, operation: args.join(' ') })
    return body
  }
  // Only fixed command arguments pass through cmd.exe for Windows npm .cmd
  // shims. No file paths, user input, or other interpolated data enter the shell.
  const pathCommand = async args => {
    const env = { ...process.env, ...(options.dataDir ? { HARNESSL3_HOME: path.resolve(options.dataDir) } : {}) }
    const windows = process.platform === 'win32'
    try {
      const { stdout } = await execFile(windows ? process.env.ComSpec || 'cmd.exe' : 'harnessl3', windows ? ['/d', '/c', `harnessl3 ${args.join(' ')}`] : args, { env, windowsHide: true, timeout: Math.max(1, deadline - Date.now()), maxBuffer: 32 * 1024 * 1024 })
      return stdout.trim().replaceAll('\r\n', '\n')
    } catch (error) {
      let diagnostic
      if (args.includes('--json')) { try { const envelope = parseJsonStrict(error.stdout); if (envelope.ok === false) diagnostic = envelope.error } catch { /* Preserve the actual process failure below. */ } }
      throw failure('PATH_COMMAND_FAILED', 'The harnessl3 command resolved through PATH did not complete; check the actual shell and npm prefix', { operation: args.join(' '), systemCode: error.code ?? null, ...(error.stderr ? { stderr: error.stderr } : {}), ...(diagnostic ? { diagnostic } : {}) })
    }
  }
  const pathResult = async (args, operation) => {
    let body
    try { body = parseJsonStrict(await pathCommand(args)) } catch (error) { if (error.code === 'PATH_COMMAND_FAILED') throw error; throw failure('PATH_COMMAND_MISMATCH', 'PATH command did not return an intact JSON result', { operation }) }
    if (!body.ok || body.data?.operation !== operation || body.data?.status !== 'complete') throw failure('PATH_COMMAND_MISMATCH', 'PATH command did not return the expected successful operation', { operation })
    return body.data.result
  }
  const smoke = async () => {
    // Never use the caller's project, configured data root or external skills
    // for this synthetic installation check. The fixture is ordinary-directory only.
    const parent = await realpath(tmpdir())
    const realRoot = await resolveDataRoot(options.dataDir)
    const registered = (await command(['worktree', 'list'])).data.result.items
    // Registry roots are already canonical, including unavailable worktrees;
    // do not require unrelated missing paths to be readable during installation.
    const protectedRoots = [realRoot, ...registered.map(item => item.root), ...(process.env.HARNESS_SKILLS_ROOT ? [await canonicalPath(process.env.HARNESS_SKILLS_ROOT)] : [])]
    if (path.dirname(parent) === parent || protectedRoots.some(value => isWithin(value, parent))) throw failure('SMOKE_TARGET_CONFLICT', 'The OS temporary directory is inside a protected data or worktree root (or is a volume root); use an isolated temporary directory', { directory: parent })
    for (let ancestor = parent; ; ancestor = path.dirname(ancestor)) {
      for (const boundary of ['.git', '.harness/project.json']) {
        let exists = true
        try { await lstat(path.join(ancestor, boundary)) } catch (error) { if (error.code === 'ENOENT') exists = false; else throw error }
        if (exists) throw failure('SMOKE_TARGET_CONFLICT', 'The OS temporary directory is inside an existing project boundary; use an isolated temporary directory', { directory: parent, boundary: path.join(ancestor, boundary) })
      }
      if (path.dirname(ancestor) === ancestor) break
    }
    const directory = await realpath(await mkdtemp(path.join(parent, 'harnessl3-install-smoke-')))
    const project = path.join(directory, 'project'), dataDir = path.join(directory, 'data')
    report.smoke = { status: 'pending', directory, cleanup: 'pending' }
    const scope = { cwd: directory, dataDir, env: { ...process.env, HARNESSL3_HOME: '', HARNESS_SKILLS_ROOT: '' } }
    const run = args => command(args, randomUUID(), true, scope)
    const requireCheck = (value, step) => { if (!value) throw failure('SMOKE_MISMATCH', 'The isolated CLI returned an unexpected result', { step }) }
    let problem
    try {
      await mkdir(project)
      scope.cwd = project
      await writeFile(path.join(project, 'README.md'), 'HarnessL3 installation verification fixture\n', 'utf8')
      const initialized = await run(['init', '--name', 'Installation verification fixture'])
      requireCheck(initialized.target?.worktreeId && initialized.target?.projectId, 'init')
      const entry = (await run(['task', 'start', '--title', 'Installation verification fixture'])).data
      const entity = entry.directory?.items?.[0], skill = entry.catalog?.find(item => item.id === 'development/quick')
      requireCheck(entry.taskId && entity?.id && skill, 'task start')
      const selected = (await run(['task', 'select', entry.taskId, '--read', entity.id, '--skill', skill.id, '--reason', 'Validate isolated installed context and method'])).data
      const file = selected.skillPlan?.skills?.find(item => item.id === skill.id)?.files?.find(item => item.path === 'SKILL.md')
      requireCheck(selected.packet?.contexts?.some(item => item.entity?.id === entity.id) && file?.hash, 'task select')
      const read = (await run(['task', 'read', entry.taskId, '--skill', skill.id, '--path', file.path])).data.files?.[0]
      requireCheck(read?.skillId === skill.id && read.file?.encoding === 'utf8' && read.file?.hash === file.hash && typeof read.file.content === 'string' && createHash('sha256').update(read.file.content).digest('hex') === file.hash, 'task read')
      const link = (await run(['web', 'open', '--no-open', '--task', entry.taskId])).data.result
      let url
      try { url = new URL(link.url) } catch { throw failure('SMOKE_MISMATCH', 'The isolated CLI returned an invalid Web link', { step: 'web open' }) }
      const parameters = new URLSearchParams(url.hash.slice(1))
      requireCheck(link.opened === false && url.protocol === 'http:' && url.hostname === '127.0.0.1' && [...parameters.keys()].join() === 's' && /^[A-Za-z0-9_-]{22}$/.test(parameters.get('s')) && link.url.length <= 50 && link.cardMarkdown?.endsWith('(' + link.url + ')'), 'web open')
      const login = await fetch(url.origin + '/session', { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json' }, body: JSON.stringify(Object.fromEntries(parameters)) })
      requireCheck(login.ok && isDeepStrictEqual((await login.json()).target, { worktree: initialized.target.worktreeId, task: entry.taskId }), 'web link target')
      await run(['task', 'close', entry.taskId])
      const restored = (await run(['task', 'handoff', entry.taskId])).data
      requireCheck(restored.completeness === 'complete' && isDeepStrictEqual(packet(restored), { packet: selected.packet, skillPlan: selected.skillPlan, binding: selected.binding }), 'task handoff')
      report.smoke = { status: 'passed', directory, cleanup: 'pending', checks: ['init-fixture', 'task-start', 'context-select', 'skill-read', 'short-web-link-target', 'task-close', 'archive-handoff'] }
    } catch (error) { problem = error; report.smoke.status = 'failed' }
    finally {
      try {
        const stopped = (await command(['serve', 'stop'], randomUUID(), true, { ...scope, cleanup: true })).data.result
        requireCheck(stopped.state === 'stopped', 'fixture service stop')
        if (!problem) {
          requireCheck(path.dirname(directory) === parent && path.basename(directory).startsWith('harnessl3-install-smoke-'), 'fixture cleanup boundary')
          await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
          report.smoke.cleanup = 'removed'
          delete report.smoke.directory
        } else report.smoke.cleanup = 'preserved-stopped'
      } catch (error) {
        report.smoke.cleanup = 'preserved'
        report.smoke.status = 'failed'
        if (!problem) problem = failure('SMOKE_CLEANUP_FAILED', 'Could not confirm fixture service shutdown or cleanup; fixture retained', { directory, systemCode: error.code ?? null })
      }
    }
    if (problem) throw problem
  }
  try {
    const info = parseJsonStrict(await readFile(path.join(root, 'build/build-info.json'), 'utf8'))
    const installed = parseJsonStrict(await readFile(path.join(root, 'package.json'), 'utf8'))
    const build = parsePackageBuild(info)
    if (info.schemaVersion !== 1 || build?.packageVersion !== installed.version || build.runtimeHash === null || typeof info.lockHash !== 'string' || !/^[a-f0-9]{64}$/.test(info.lockHash) || typeof info.node !== 'string' || !/^v24\.\d+\.\d+$/.test(info.node)) throw failure('BUILD_INFO_INVALID', 'Installed build provenance is missing or incompatible')
    if (await runtimeFingerprint() !== info.runtimeHash) throw failure('RUNTIME_HASH_MISMATCH', 'Installed runtime files differ from their build fingerprint')
    if (options.expectedCommit && (info.sourceCommit !== options.expectedCommit || info.sourceDirty !== false)) throw failure('BUILD_SOURCE_MISMATCH', 'The installed build does not match the expected clean Git source', { expectedCommit: options.expectedCommit, actualCommit: info.sourceCommit, sourceDirty: info.sourceDirty })
    const version = await command(['--version'], undefined, false)
    if (version !== installed.version) throw failure('PACKAGE_VERSION_MISMATCH', 'The installed command and package versions differ')
    const help = await command(['--help'], undefined, false)
    report.build = { schemaVersion: 1, ...build, lockHash: info.lockHash, node: info.node }
    report.checks.push('package', 'runtime-fingerprint', 'version', 'help')
    if (mode === 'full') {
      report.stage = 'path'
      report.pathCheck = 'failed'
      progress('checking the actual PATH command')
      if (await pathCommand(['--version']) !== version || await pathCommand(['--help']) !== help.replaceAll('\r\n', '\n')) throw failure('PATH_COMMAND_MISMATCH', 'PATH resolves a different harnessl3 version or build; fix command resolution before declaring installation complete')
      report.checks.push('path-command')
    }
    let baseline
    if (options.handoffBefore) {
      baseline = parseJsonStrict(await readFile(options.handoffBefore, 'utf8'))
      if (!baseline.ok || baseline.data?.kind !== 'handoff' || baseline.data.completeness !== 'complete' || !baseline.data.binding?.worktreeId) throw failure('INVALID_BASELINE', 'handoff-before must contain a successful complete task handoff')
    }
    report.stage = 'service'
    progress('checking service readiness')
    const startupRequestId = randomUUID()
    let service
    for (;;) {
      try { service = (await command(['serve', 'start'], startupRequestId)).data.result; break }
      catch (error) {
        // Starting/reusing the same singleton is safe. Unknown business requests
        // and failed archived reads are never automatically replayed here.
        if (error.code !== 'BUSY' || Date.now() >= deadline) throw error
        progress('service is still starting; waiting for the existing owner')
        await pause(Math.min(500, Math.max(1, deadline - Date.now())))
      }
    }
    const status = (await command(['serve', 'status'])).data.result
    const expectedBuild = { packageVersion: info.packageVersion, sourceCommit: info.sourceCommit, sourceDirty: info.sourceDirty, runtimeHash: info.runtimeHash }
    if (status.state !== 'running' || status.instanceId !== service.instanceId || !isDeepStrictEqual(status.build, expectedBuild)) throw failure('SERVICE_BUILD_MISMATCH', 'The running service does not match this installed build; stop the old service and verify again', { state: status.state, instanceId: status.instanceId })
    report.service = { state: status.state, instanceId: status.instanceId, build: status.build, recovery: status.diagnostic?.recovery ?? null }
    report.checks.push('service-ready', 'service-build')
    report.stage = 'rpc'
    progress('checking authenticated RPC')
    await command(['project', 'list'])
    report.checks.push('rpc')
    if (mode === 'full') {
      report.stage = 'path-rpc'
      const pathStatus = await pathResult(['serve', 'status', '--json'], 'serve status')
      if (pathStatus.state !== 'running' || pathStatus.instanceId !== status.instanceId || !isDeepStrictEqual(pathStatus.build, expectedBuild)) throw failure('PATH_COMMAND_MISMATCH', 'PATH command connects to a different service or build')
      await pathResult(['project', 'list', '--json'], 'project list')
      report.pathCheck = 'passed'
      report.checks.push('path-rpc')
    }
    if (baseline) {
      report.stage = 'handoff'
      progress('checking archived task recovery')
      const restored = await command(['task', 'handoff', baseline.data.taskId, '--worktree', baseline.data.binding.worktreeId])
      if (restored.data?.kind !== 'handoff' || restored.data.completeness !== 'complete' || !isDeepStrictEqual(packet(restored.data), packet(baseline.data))) throw failure('HANDOFF_CHANGED', 'The archived packet, skill plan or binding differs from before the update')
      report.historyCheck = 'matched-before-update'
      report.handoff = { taskId: restored.data.taskId, worktreeId: restored.data.binding.worktreeId, contentHash: digest(packet(restored.data)), contexts: restored.data.packet.contexts.length, skills: restored.data.skillPlan?.skills.length ?? 0 }
      report.checks.push('archived-handoff')
    }
    if (mode === 'full') {
      report.stage = 'smoke'
      progress('checking the isolated CLI task lifecycle')
      report.smoke = { status: 'pending' }
      try { await smoke() } catch (error) { report.smoke.status = 'failed'; throw error }
      report.checks.push('isolated-task-lifecycle')
    }
    report.ok = true
    report.stage = 'complete'
  } catch (error) {
    report.error = { code: error.code ?? 'VERIFICATION_FAILED', message: error.message, details: error.details ?? {} }
  }
  report.elapsedMs = Date.now() - started
  if (options.report) {
    const file = path.resolve(options.report), temporary = file + '.' + randomUUID() + '.tmp'
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(temporary, JSON.stringify(report, null, 2) + '\n', 'utf8')
    await rename(temporary, file)
  }
  return report
}

if (import.meta.main) {
  try {
    const options = {}, names = { '--data-dir': 'dataDir', '--expected-commit': 'expectedCommit', '--handoff-before': 'handoffBefore', '--report': 'report', '--timeout-ms': 'timeoutMs', '--mode': 'mode' }
    for (let i = 2; i < process.argv.length; i += 2) {
      const key = names[process.argv[i]], value = process.argv[i + 1]
      if (!key || !value || Object.hasOwn(options, key)) throw failure('INVALID_ARGUMENT', 'Use --data-dir, --expected-commit, --handoff-before, --report, --timeout-ms or --mode with one value each')
      options[key] = key === 'timeoutMs' ? Number(value) : value
    }
    const report = await verifyInstallation(options)
    process.stdout.write(JSON.stringify(report) + '\n')
    if (!report.ok) process.exitCode = 1
  } catch (error) { process.stdout.write(JSON.stringify({ schemaVersion: 1, ok: false, stage: 'arguments-or-report', error: { code: error.code ?? 'VERIFICATION_FAILED', message: error.message } }) + '\n'); process.exitCode = 1 }
}
