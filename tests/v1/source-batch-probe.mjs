import cp from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { syncBuiltinESMExports } from 'node:module'

// Fault injection stays in this child process and in the caller's isolated fixture.
const request = JSON.parse(await fs.readFile(process.argv[2], 'utf8'))
const commands = [], originalExec = cp.execFile, originalOpen = fs.open, originalReaddir = fs.readdir
let mutations = 0, openedTreeFiles = 0, pipeFailure = false, queriedLinkedDescendant = false
const target = path.join(request.worktree.root, 'README.md')
const same = (left, right) => path.resolve(left) === path.resolve(right)
const replaceTree = async () => {
  mutations++
  await fs.rename(path.join(request.worktree.root, 'tree'), request.savedTree)
  await fs.symlink(request.outside, path.join(request.worktree.root, 'tree'), process.platform === 'win32' ? 'junction' : 'dir')
}
fs.readdir = async (...args) => {
  const result = await originalReaddir(...args)
  if (request.mode === 'pending-ancestor-link' && !mutations && same(String(args[0]), path.join(request.worktree.root, 'z-sibling'))) await replaceTree()
  return result
}
fs.open = async (...args) => {
  const handle = await originalOpen(...args)
  if (String(args[0]).startsWith(path.join(request.worktree.root, 'tree') + path.sep)) openedTreeFiles++
  if (same(String(args[0]), target) && ['partial-read', 'unexpected-eof'].includes(request.mode)) {
    const read = handle.read.bind(handle)
    handle.read = async (buffer, offset, length, position) => {
      mutations++
      if (request.mode === 'unexpected-eof') return { buffer, bytesRead: 0 }
      return read(buffer, offset, Math.min(2, length), position)
    }
  }
  if (same(String(args[0]), target) && ['write-once', 'write-always'].includes(request.mode)) {
    const read = handle.read.bind(handle)
    handle.read = async (...options) => {
      const bytes = await read(...options)
      if (!mutations || request.mode === 'write-always') {
        mutations++
        await fs.writeFile(target, 'Mutation ' + mutations + '\n')
      }
      return bytes
    }
  }
  return handle
}
function tracked(...args) {
  const callback = args.pop(), executable = args[0], argv = args[1]
  const command = executable === 'git' ? argv[argv.indexOf('-C') + 2] : null
  const event = { command, inputBytes: 0, scope: argv.includes('--') ? argv.slice(argv.indexOf('--') + 1) : [] }
  commands.push(event)
  const child = originalExec(...args, callback)
  if (child.stdin) {
    const end = child.stdin.end.bind(child.stdin)
    child.stdin.end = (input, ...rest) => {
      event.inputBytes = input ? Buffer.byteLength(input) : 0
      return end(input, ...rest)
    }
  }
  return child
}
tracked[promisify.custom] = (...args) => new Promise((resolve, reject) => tracked(...args, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })))
cp.execFile = tracked
const originalSpawn = cp.spawn
cp.spawn = (...args) => {
  const child = originalSpawn(...args)
  const event = { command: args[1][args[1].indexOf('-C') + 2], inputBytes: 0 }
  commands.push(event)
  if (event.command !== 'check-ignore') return child
  const write = child.stdin.write.bind(child.stdin)
  child.stdin.write = (input, ...rest) => {
    event.inputBytes = Math.max(event.inputBytes, Buffer.byteLength(input))
    if (mutations && request.mode === 'pending-ancestor-link' && input.includes('tree/keep.txt')) queriedLinkedDescendant = true
    if (request.mode === 'pipe-error' && !pipeFailure) {
      pipeFailure = true
      queueMicrotask(() => child.stdin.emit('error', Object.assign(new Error('Injected source pipe failure'), { code: 'EPIPE' })))
    }
    return write(input, ...rest)
  }
  const reader = child.stdout[Symbol.asyncIterator].bind(child.stdout)
  child.stdout[Symbol.asyncIterator] = async function* () {
    const stream = reader()
    for (;;) {
      const item = await stream.next()
      if (item.done) return
      if (!mutations && request.mode === 'ignore-change') {
        mutations++
        await fs.writeFile(path.join(request.worktree.root, '.gitignore'), '')
      }
      if (!mutations && request.mode === 'ancestor-link') await replaceTree()
      if (request.mode === 'bad-output') yield Buffer.from('a\0b\0c\0wrong-path\0')
      else yield item.value
    }
  }
  return child
}
syncBuiltinESMExports()
const { scanSource } = await import('../../build/core/source.js')
const metrics = {
  gitCommandMs: {}, gitProcesses: 0, gitActiveMs: 0, gitOutputBytes: 0,
  enumerationMs: 0, firstPassMs: 0, secondPassMs: 0, ioWaitMs: 0,
  fileOpenMs: 0, fileReadMs: 0, fileStatMs: 0, fileCloseMs: 0, fileHashMs: 0, fileReads: 0, bytesRead: 0,
}
const control = request.mode === 'record' ? { check() {}, metrics, onRace() { throw Error('Unexpected race') } } : undefined
const scan = await scanSource(request.worktree, request.config, request.skillsRoot, control)
process.stdout.write(JSON.stringify({ scan, metrics, commands, mutations, pipeFailure, openedTreeFiles, queriedLinkedDescendant }) + '\n')
