import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readdir, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fixture, execFile, binary, projectRoot } from './helpers.mjs'

const verifier = path.join(projectRoot, 'scripts', 'verify-install.mjs')

async function setup(t, wrong = false) {
  const f = await fixture(t, 'harnessl3-install-verifier-', { legacy: false })
  const shim = path.join(f.directory, 'path-bin')
  await mkdir(shim)
  // Fixed local fixture shim, not a substitute for a real installed npm shim;
  // package-smoke separately covers the actual distributed package.
  const quote = s => "'" + s.replaceAll("'", "'\"'\"'") + "'"
  const version = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')).version
  const wrongVersion = wrong === 'same-version' ? version : 'wrong-version'
  if (process.platform === 'win32') {
    await writeFile(path.join(shim, 'harnessl3.cmd'), wrong ? `@echo ${wrongVersion}\r\n` : `@"${process.execPath}" "${binary}" %*\r\n`)
  } else {
    await writeFile(path.join(shim, 'harnessl3'), wrong ? `#!/bin/sh\necho ${wrongVersion}\n` : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(binary)} "$@"\n`, { mode: 0o755 })
  }
  const env = { ...process.env, PATH: shim + path.delimiter + process.env.PATH, HARNESSL3_HOME: '', HARNESS_SKILLS_ROOT: '' }
  const run = async (overrides = {}) => {
    const childEnv = { ...env, ...overrides }
    try {
      const { stdout } = await execFile(process.execPath, [verifier, '--mode', 'full', '--data-dir', f.dataRoot], { cwd: f.directory, env: childEnv, windowsHide: true })
      return { code: 0, body: JSON.parse(stdout) }
    } catch (e) {
      return { code: e.code, body: JSON.parse(e.stdout) }
    }
  }
  return { ...f, run }
}

test('TC26 complete verification checks PATH, resident RPC and isolated task lifecycle without registering a real project', async t => {
  const f = await setup(t)
  const result = await f.run()
  assert.equal(result.code, 0, JSON.stringify(result.body))
  assert.equal(result.body.ok, true)
  assert.equal(result.body.mode, 'full')
  assert.equal(result.body.pathCheck, 'passed')
  assert.equal(result.body.smoke.status, 'passed')
  assert.equal(result.body.smoke.cleanup, 'removed')
  for (const check of ['path-command', 'path-rpc', 'isolated-task-lifecycle']) assert.ok(result.body.checks.includes(check))
  assert.equal(result.body.historyCheck, 'not-requested')
  const listed = await f.cli(['project', 'list'])
  assert.equal(listed.code, 0, listed.stdout)
  assert.equal(listed.body.data.result.items.length, 0, 'The smoke must not register anything in the resident data root')
  assert.ok(!(await readdir(f.directory)).includes('.harness'))
})

test('TC26 wrong PATH command cannot pass full verification even when package build is valid', async t => {
  const f = await setup(t, true)
  const result = await f.run()
  assert.notEqual(result.code, 0)
  assert.equal(result.body.ok, false)
  assert.equal(result.body.stage, 'path')
  assert.equal(result.body.error.code, 'PATH_COMMAND_MISMATCH')
  assert.ok(!result.body.checks.includes('path-command'))
  assert.ok(!result.body.checks.includes('isolated-task-lifecycle'))
})

test('TC26 same-version but different PATH help cannot pass full verification', async t => {
  const f = await setup(t, 'same-version')
  const result = await f.run()
  assert.notEqual(result.code, 0)
  assert.equal(result.body.stage, 'path')
  assert.equal(result.body.error.code, 'PATH_COMMAND_MISMATCH')
})

test('TC26 refuses to create a smoke fixture inside an existing project boundary', async t => {
  const f = await setup(t)
  const fakeProject = path.join(f.directory, 'protected'), temp = path.join(fakeProject, 'tmp')
  await mkdir(path.join(fakeProject, '.harness'), { recursive: true })
  await writeFile(path.join(fakeProject, '.harness', 'project.json'), '{}\n')
  await mkdir(temp)
  const result = await f.run({ TMP: temp, TEMP: temp, TMPDIR: temp })
  assert.notEqual(result.code, 0)
  assert.equal(result.body.stage, 'smoke')
  assert.equal(result.body.error.code, 'SMOKE_TARGET_CONFLICT')
  assert.equal(result.body.smoke.status, 'failed')
  assert.deepEqual(await readdir(temp), [])
  assert.equal(await readFile(path.join(fakeProject, '.harness', 'project.json'), 'utf8'), '{}\n')
})
