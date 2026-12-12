import { execFile as callbackExecFile, spawn } from 'node:child_process';
import { reportProgress } from './progress.js';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import ignore from 'ignore';
import { canonicalJson, digest, parseJsonStrict, sha256, validUnicode } from './json.js';
import { canonicalPath, isWithin, samePath, safeRelative } from './paths.js';
import { isErrno, mapBounded } from './io.js';
import { HarnessError, permissionError } from './errors.js';
import type { Diagnostic, ProjectConfig, SourceVersion, WorktreeRecord } from './types.js';

const execFile = promisify(callbackExecFile);
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const absent = (error: unknown): boolean => isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR');
// Byte passes read whole files. Bounded concurrency keeps the per-pass wall time low without
// letting peak memory grow with the largest files in the workspace.
const SCAN_CONCURRENCY = 8;
const LARGE_FILE_BYTES = 16 * 1024 * 1024;
// One whole-worktree `git status` replaces per-batch pathspec invocations above this candidate
// count; each extra git process costs far more than the stat cache it would save.
const STATUS_SINGLE_CALL_CANDIDATES = 1000;

/** Phase times are elapsed. File operation times sum overlapping workers and include I/O queueing. */
export interface ScanMetrics {
  gitProcesses: number; gitOutputBytes: number; gitActiveMs: number; gitCommandMs: Record<string, number>;
  fileStatMs: number; fileCloseMs: number; ioWaitMs: number;
  enumerationMs: number; firstPassMs: number; secondPassMs: number;
  fileOpenMs: number; fileReadMs: number; fileHashMs: number; fileReads: number; bytesRead: number;
}

export interface SourceEntry { path: string; entryKind: 'file' | 'symlink' | 'deleted'; contentHash: string | null }
function sameEntry(a: SourceEntry, b: SourceEntry): boolean {
  return a.path === b.path && a.entryKind === b.entryKind && a.contentHash === b.contentHash;
}

export interface SourceManifest { schemaVersion: 1; kind: 'source-manifest'; content: { entries: SourceEntry[] } }
export interface IgnoreSource { origin: 'global' | 'info' | 'worktree'; path: string | null; hash: string | null }
export interface IgnoreRules { schemaVersion: 1; kind: 'git-ignore-rules'; content: { ignoreCase: boolean; sources: IgnoreSource[] } }
export interface IgnoreRuleFile { origin: IgnoreSource['origin']; path: string | null; bytesBase64: string }
export interface SourcePolicy {
  schemaVersion: 1;
  kind: 'source-scan-policy';
  content: {
    scannerVersion: 'source-scanner/1' | 'directory-scanner/1'; candidateSet: 'head-index-and-untracked' | 'filesystem'; pathOrder: 'utf16-code-unit';
    ruleDialect: 'posix-glob-v1'; caseSensitive: true; includePatterns: string[]; fixedExcludePrefixes: ['.git', '.harness'];
    projectExcludePatterns: string[]; gitIgnoreMode: 'untracked-only' | 'directory-files'; gitIgnoreRevision: string;
    skillRootExcludePrefixes: string[]; linkHandling: 'record-readlink-utf8-no-follow'; unsupportedEntryHandling: 'unknown';
  };
}
export interface SourceScan {
  sourceVersion: SourceVersion;
  sourceScanRevision: string | null;
  manifest: SourceManifest | null;
  policy: SourcePolicy | null;
  diagnostics: Diagnostic[];
  ignoreRules: IgnoreRules | null;
  ignoreRuleFiles: IgnoreRuleFile[];
  /** Derived native-ignore directory coverage for watchers; never a fingerprint input. */
  ignoredDirectoryPrefixes?: string[];
}

export interface SourceObservation {
  checkedAt: string; sourceEpoch: number; paths: string[]; entries: SourceEntry[];
  requiresFullScan: boolean; diagnostics: Diagnostic[];
}

/** Targeted observation only: never a complete source version or a task binding. */
export async function observeSourcePaths(worktree: WorktreeRecord, paths: string[], sourceEpoch: number): Promise<SourceObservation> {
  const result: SourceObservation = { checkedAt: new Date().toISOString(), sourceEpoch, paths: [...new Set(paths)].sort(compare), entries: [], requiresFullScan: false, diagnostics: [] };
  for (const relative of result.paths) {
    try {
      validatePath(relative);
      const root = await canonicalPath(worktree.root);
      if (!samePath(root, worktree.root) || (await lstat(worktree.root)).isSymbolicLink()) throw new ScanFailure('SOURCE_TARGET_CHANGED', 'The observed worktree root changed identity.', relative);
      const candidate: Candidate = { path: relative, tracked: true, modes: new Set(), stages: new Set([0]), directory: false };
      const first = await sourceEntry(worktree.root, candidate);
      const second = await sourceEntry(worktree.root, candidate);
      if (!sameEntry(first, second)) throw new ScanFailure('SOURCE_SCAN_RACE', 'Observed source bytes changed during capture.', relative, true);
      result.entries.push(first);
    } catch (error) {
      result.requiresFullScan = true;
      result.diagnostics.push(error instanceof ScanFailure ? error.diagnostic() : { code: 'SOURCE_OBSERVATION_UNAVAILABLE', severity: 'error', file: relative, message: 'The changed path requires complete source reconciliation.' });
    }
  }
  return result;
}

class ScanFailure extends Error {
  constructor(readonly code: string, message: string, readonly file?: string, readonly race = false) { super(message); }
  diagnostic(): Diagnostic { return { code: this.code, message: this.message, severity: 'error', ...(this.file === undefined ? {} : { file: this.file }) }; }
}

function decode(bytes: Buffer, code = 'SOURCE_PATH_ENCODING'): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new ScanFailure(code, 'Git paths or configuration cannot be represented as valid UTF-8.'); }
}

function records(bytes: Buffer): string[] {
  if (!bytes.length) return [];
  if (bytes.at(-1) !== 0) throw new ScanFailure('SOURCE_GIT_OUTPUT', 'Git returned a non-terminated machine record.');
  return decode(bytes.subarray(0, -1)).split('\0');
}

function validatePath(relative: string): string {
  try { return safeRelative(relative); } catch { throw new ScanFailure('SOURCE_PATH_INVALID', 'A source candidate has an unsupported relative path.'); }
}

// Compiled patterns are reused across candidates; the cache is bounded by the number of distinct configured patterns.
const compiledPatterns = new Map<string, RegExp>();
function exclusion(pattern: string): RegExp {
  const cached = compiledPatterns.get(pattern);
  if (cached) return cached;
  try { safeRelative(pattern); } catch { throw new ScanFailure('SOURCE_PATTERN_INVALID', 'Source scope patterns must use safe root-relative posix-glob-v1 patterns.'); }
  if (/[!\[\]{}]/.test(pattern)) throw new ScanFailure('SOURCE_PATTERN_INVALID', 'Source scope patterns do not support negation, character classes or brace expansion.');
  let body = '';
  for (let i = 0; i < pattern.length; i++) {
    const character = pattern[i]!;
    if (character === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') { i++; body += '(?:[^/]+/)*'; }
        else body += '[\\s\\S]*';
      } else body += '[^/]*';
    } else if (character === '?') body += '[^/]';
    else body += character.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  const compiled = new RegExp(`^(?:${body})$`, 'u');
  if (compiledPatterns.size < 512) compiledPatterns.set(pattern, compiled);
  return compiled;
}

type ExclusionInput = Pick<ProjectConfig, 'source'> | SourcePolicy | SourcePolicy['content'];
function settings(input: ExclusionInput, skills: string[] = []): { patterns: string[]; includes: string[]; prefixes: string[] } {
  if ('source' in input) return { patterns: input.source.excludePatterns, includes: input.source.includePatterns ?? ['**'], prefixes: ['.git', '.harness', ...skills] };
  const content = 'content' in input ? input.content : input;
  return { patterns: content.projectExcludePatterns, includes: content.includePatterns ?? ['**'], prefixes: [...content.fixedExcludePrefixes, ...content.skillRootExcludePrefixes] };
}

/**
 * Pure filtering for reconciliation/watchers; it does not establish a read.
 * A path belongs to the scope when it or one of its ancestors matches a configured include pattern
 * and no fixed prefix or exclude pattern removes it.
 */
export function isSourcePathIncluded(relative: string, input: ExclusionInput, skillRootExcludePrefixes: string[] = []): boolean {
  validatePath(relative);
  const { patterns, includes, prefixes } = settings(input, skillRootExcludePrefixes);
  if (prefixes.some(prefix => relative === prefix || relative.startsWith(prefix + '/'))) return false;
  if (!patterns.length && includes.length === 1 && includes[0] === '**') return true;
  const ancestors = relative.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/'));
  if (!includes.some(pattern => ancestors.some(ancestor => exclusion(pattern).test(ancestor)))) return false;
  return !patterns.some(pattern => ancestors.some(ancestor => exclusion(pattern).test(ancestor)));
}

/** Directories can lead to a match without belonging to the manifest themselves. */
export function mayContainSource(relative: string, input: ExclusionInput, skills: string[] = []): boolean {
  if (isSourcePathIncluded(relative, input, skills)) return true;
  const { patterns, includes, prefixes } = settings(input, skills);
  if (prefixes.some(prefix => relative === prefix || relative.startsWith(prefix + '/'))) return false;
  const parts = relative.split('/');
  if (patterns.some(pattern => parts.some((_, i) => exclusion(pattern).test(parts.slice(0, i + 1).join('/'))))) return false;
  return includes.some(pattern => {
    const segments = pattern.split('/');
    for (const [index, part] of parts.entries()) {
      const segment = segments[index];
      if (!segment) return false;
      // Globstars may consume several directories or none. Never prune a possible match.
      if (segment.includes('**')) return true;
      if (!exclusion(segment).test(part)) return false;
    }
    return parts.length < segments.length;
  });
}

interface Candidate {
  path: string; tracked: boolean; modes: Set<string>; stages: Set<number>; directory: boolean;
  head?: { mode: string; oid: string }; index?: { mode: string; oid: string };
}
interface GitState { head: string | null; candidates: Candidate[]; token: string; dirty: boolean; commonDir: string; directories: string[]; ignoredDirectoryPrefixes: string[] }
interface GitRun {
  (...args: string[]): Promise<Buffer>;
  input(args: string[], input: Buffer): Promise<Buffer>;
  openIgnore(): ReturnType<typeof openIgnore>;
}

// Each pass owns one Git process. At most one bounded batch is in flight, so reading
// and writing can overlap without accumulating unbounded output or crossing a pass.
function openIgnore(args: string[], environment: NodeJS.ProcessEnv, measure: (name: string) => (bytes: number) => void) {
  const child = spawn('git', [...args, 'check-ignore', '--no-index', '-z', '--stdin', '-v', '-n'], {
    env: { ...environment, GIT_FLUSH: '1' }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let failure: unknown;
  const fail = (error: unknown) => {
    if (failure) return;
    failure = error;
    if (child.pid) child.kill();
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  const output = child.stdout[Symbol.asyncIterator]();
  const invalid = () => new ScanFailure('SOURCE_GIT_ERROR', 'Git ignore classification ended unexpectedly.');
  const timeout = () => setTimeout(() => fail(invalid()), 30_000);
  return {
    async query(paths: string[]): Promise<Set<string>> {
      const finish = measure('check-ignore');
      const timer = timeout();
      let size = 0;
      try {
        if (failure) throw failure;
        child.stdin.write(paths.join('\0') + '\0');
        // With -v -n -z every input has exactly four fields, including non-matches.
        const chunks: Buffer[] = [];
        let fields = 0;
        while (fields < 4 * paths.length) {
          const next = await output.next();
          if (next.done) throw failure ?? invalid();
          const chunk: Buffer = next.value;
          size += chunk.length;
          if (size > 128 * 1024 * 1024) throw invalid();
          chunks.push(chunk);
          for (let i = chunk.indexOf(0); i !== -1; i = chunk.indexOf(0, i + 1)) fields++;
        }
        const result = records(Buffer.concat(chunks, size));
        if (result.length !== 4 * paths.length) throw invalid();
        const ignored = new Set<string>();
        for (let i = 0; i < paths.length; i++) {
          const pattern = result[4 * i + 2]!;
          if (result[4 * i + 3] !== paths[i]) throw invalid();
          if (pattern && !pattern.startsWith('!')) ignored.add(paths[i]!);
        }
        return ignored;
      } catch (error) {
        throw permissionError(error) ?? (error instanceof ScanFailure ? error : invalid());
      } finally { clearTimeout(timer); finish(size); }
    },
    async close(): Promise<void> {
      const timer = timeout();
      try {
        child.stdin.end();
        if (!(await output.next()).done) fail(invalid());
        const code = await closed;
        if (failure || (code !== 0 && code !== 1)) throw permissionError(failure) ?? invalid();
      } finally { clearTimeout(timer); }
    },
    async abort(): Promise<void> {
      child.kill();
      child.stdout.resume();
      await closed;
    },
  };
}

function gitRunner(root: string, metrics?: ScanMetrics): GitRun {
  const base = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', root];
  // Count overlapping Git requests only once per scan. A parked stdin reader isn't active work.
  let active = 0, since = 0;
  const measure = (name: string) => {
    const start = performance.now();
    if (!active++) since = start;
    return (bytes: number) => {
      const end = performance.now();
      active--;
      if (!metrics) return;
      metrics.gitOutputBytes += bytes;
      metrics.gitCommandMs[name] = (metrics.gitCommandMs[name] ?? 0) + end - start;
      if (!active) metrics.gitActiveMs += end - since;
    };
  };
  const environment: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS', 'GIT_ATTR_SOURCE']) delete environment[key];
  const invoke = async (args: string[], input?: Buffer): Promise<Buffer> => {
    if (metrics) metrics.gitProcesses++;
    const finish = measure(args[0]!);
    let output: Buffer | undefined;
    try {
      const arguments_ = [...base, ...args];
      const options = {
        windowsHide: true, env: environment, encoding: 'buffer', maxBuffer: 128 * 1024 * 1024,
      } as const;
      output = input === undefined ? (await execFile('git', arguments_, options)).stdout : await new Promise<Buffer>((resolve, reject) => {
        const child = callbackExecFile('git', arguments_, options, (error, stdout) => error ? reject(error) : resolve(stdout));
        child.stdin?.on('error', reject);
        child.stdin?.end(input);
      });
      return output;
    } catch (error) {
      const permission = permissionError(error);
      if (permission) throw permission;
      if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number') throw error;
      throw new ScanFailure('SOURCE_GIT_ERROR', 'Git source discovery could not be completed.');
    } finally { finish(output?.length ?? 0); }
  };
  const run = ((...args: string[]) => invoke(args)) as GitRun;
  run.input = invoke;
  run.openIgnore = () => {
    if (metrics) metrics.gitProcesses++;
    return openIgnore(base, environment, measure);
  };
  return run;
}

const line = (bytes: Buffer): string => decode(bytes, 'SOURCE_CONFIG_ENCODING').replace(/\r?\n$/, '');
const gitCode = (error: unknown, expected: number): boolean => !!error && typeof error === 'object' && 'code' in error && error.code === expected;

// Use only literal, unambiguous directory prefixes. Git pathspecs are a superset filter;
// the scanner still applies its own glob rules and checks all traversed ancestors.
function listingScope(config: ProjectConfig): string[] {
  const paths = new Set<string>();
  for (const pattern of config.source.includePatterns ?? []) {
    const parts = pattern.split('/');
    const wildcard = parts.findIndex(part => /[*?]/.test(part));
    const fixed = wildcard < 0 ? pattern : parts.slice(0, wildcard).join('/');
    if (!fixed || fixed.length > 8000 || !/^[a-zA-Z0-9_./-]+$/.test(fixed)) return [];
    paths.add(fixed);
  }
  const selected = [...paths];
  return selected.length && argumentChunks(selected).length === 1 ? ['--', ...selected] : [];
}

async function gitState(run: GitRun, worktree: WorktreeRecord, config: ProjectConfig, prefixes: string[], check: () => void): Promise<GitState> {
  const [locationBytes, head] = await Promise.all([
    run('rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir'),
    run('rev-parse', '--verify', '--quiet', 'HEAD').then(line).catch(error => {
      if (!gitCode(error, 1)) throw error;
      return null;
    }),
  ]);
  const locations = line(locationBytes).split(/\r?\n/);
  // A POSIX root can contain a newline. Resolve ambiguous output with separate queries.
  const [top, common] = locations.length === 2 ? locations : await Promise.all([
    run('rev-parse', '--show-toplevel').then(line), run('rev-parse', '--path-format=absolute', '--git-common-dir').then(line),
  ]);
  const [root, commonDir] = await Promise.all([canonicalPath(top!), canonicalPath(common!)]);
  if (!samePath(root, worktree.root) || worktree.gitCommonDir === null || !samePath(commonDir, worktree.gitCommonDir) || config.projectId !== (worktree.configProjectId ?? worktree.projectId)) throw new ScanFailure('SOURCE_TARGET_CHANGED', 'The current Git/project identity does not match the registered target.');
  if (head !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new ScanFailure('SOURCE_GIT_OUTPUT', 'Git returned an invalid commit identifier.');
  const scope = listingScope(config);
  const listing = async (...args: string[]) => {
    try { return await run(...args, ...scope); }
    catch (error) {
      if (!scope.length || !gitCode(error, 128)) throw error;
      return run(...args);
    }
  };
  const [headBytes, indexBytes] = await Promise.all([
    head ? listing('ls-tree', '-r', '-z', '--full-tree', head) : Promise.resolve(Buffer.alloc(0)),
    listing('ls-files', '--stage', '-z', '--full-name'),
  ]);
  const candidates = new Map<string, Candidate>();
  const spellings = new Map<string, string>();
  const included = (candidate: string) => isSourcePathIncluded(candidate, config, prefixes);
  const add = (raw: string, tracked: boolean, mode?: string, stage?: number, oid?: string, fromHead = false): boolean => {
    const directory = raw.endsWith('/');
    const relative = validatePath(directory ? raw.slice(0, -1) : raw);
    if (!included(relative)) return false;
    const spelling = process.platform === 'win32' ? relative.toLowerCase() : relative;
    if (spellings.has(spelling) && spellings.get(spelling) !== relative) throw new ScanFailure('SOURCE_PATH_CONFLICT', 'Distinct Git paths refer to the same filesystem path.', relative);
    spellings.set(spelling, relative);
    let item = candidates.get(relative);
    if (!item) { item = { path: relative, tracked: false, modes: new Set(), stages: new Set(), directory: false }; candidates.set(relative, item); }
    item.tracked ||= tracked;
    item.directory ||= directory;
    if (mode !== undefined) item.modes.add(mode);
    if (stage !== undefined) item.stages.add(stage);
    if (mode !== undefined && oid !== undefined) {
      if (fromHead) item.head = { mode, oid };
      else if (stage === 0) item.index = { mode, oid };
    }
    return true;
  };
  for (const record of records(headBytes)) {
    const match = /^([0-7]{6}) (?:blob|commit|tree) ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
    if (!match) throw new ScanFailure('SOURCE_GIT_OUTPUT', 'Git returned an invalid tree record.');
    add(match[3]!, true, match[1]!, undefined, match[2]!, true);
  }
  const indexTokens: string[] = [];
  for (const record of records(indexBytes)) {
    const match = /^([0-7]{6}) ([0-9a-f]+) ([0-3])\t([\s\S]+)$/.exec(record);
    if (!match) throw new ScanFailure('SOURCE_GIT_OUTPUT', 'Git returned an invalid index record.');
    if (add(match[4]!, true, match[1]!, Number(match[3]), match[2]!)) indexTokens.push(record);
  }
  const ordered = [...candidates.values()];
  const parents = new AncestorGuard(root);
  await mapBounded(ordered, SCAN_CONCURRENCY, async candidate => {
    if ([...candidate.stages].some(stage => stage !== 0)) throw new ScanFailure('SOURCE_INDEX_CONFLICT', 'Unresolved index stages prevent a complete source snapshot.', candidate.path);
    if ([...candidate.modes].some(mode => !['100644', '100755', '120000'].includes(mode))) throw new ScanFailure('SOURCE_UNSUPPORTED_ENTRY', 'Gitlinks and unsupported Git entry kinds cannot be scanned.', candidate.path);
    await parents.check(candidate.path);
  });
  // Walk only ordinary directories and ask native Git to classify ignore rules.
  // Native Git for Windows may traverse junctions while listing untracked files;
  // avoiding that listing keeps junction targets outside the scanner entirely.
  let session: ReturnType<typeof openIgnore> | undefined;
  const classify = (paths: string[]) => (session ??= run.openIgnore()).query(paths);
  let discovered;
  try {
    discovered = await untrackedEntries(classify, root, candidates, config, prefixes, check);
    await session?.close();
  } catch (error) {
    await session?.abort();
    throw error;
  }
  for (const candidate of discovered.entries) add(candidate.path + (candidate.directory ? '/' : ''), false);
  const untrackedTokens = [...candidates.values()].filter(candidate => !candidate.tracked).map(candidate => candidate.path).sort(compare);
  const statusTokens: string[] = [];
  const regularTracked: string[] = [];
  const filterable: string[] = [];
  // Classify tracked leaves concurrently; the collected lists are merged in candidate order so the
  // status token, pathspec batches and filter checks stay identical to a serial classification.
  const tracked = ordered.filter(candidate => candidate.tracked);
  const classified = await mapBounded<Candidate, { regular: boolean; filterable: boolean; status?: string }>(tracked, SCAN_CONCURRENCY, async candidate => {
    let metadata;
    try { metadata = await lstat(path.join(root, ...candidate.path.split('/'))); } catch (error) { if (!absent(error)) throw error; }
    if (!metadata?.isSymbolicLink()) return { regular: true, filterable: metadata?.isFile() === true };
    const target = await readlink(path.join(root, ...candidate.path.split('/')), { encoding: 'buffer' });
    decode(target, 'SOURCE_LINK_ENCODING');
    // Git for Windows and Node expose different textual spellings of native
    // link targets. Git compares its own tracked-link representation; with
    // untracked traversal disabled this does not enumerate target contents.
    if (candidate.index?.mode === '120000') return { regular: true, filterable: false };
    return { regular: false, filterable: false, status: 'link-type-change ' + candidate.path + ' ' + sha256(target) };
  });
  classified.forEach((item, index) => {
    if (item.status) statusTokens.push(item.status);
    if (item.regular) regularTracked.push(tracked[index]!.path);
    if (item.filterable) filterable.push(tracked[index]!.path);
  });
  await rejectExternalFilters(run, filterable);
  // Only selected tracked leaves reach status; directory links without a Git
  // symlink mode never reach it. No untracked directory traversal takes place.
  // A whole-worktree status reports excluded paths too; they are filtered out here, and a record
  // whose path cannot be represented is necessarily outside the already validated candidate set.
  const wholeWorktree = regularTracked.length > STATUS_SINGLE_CALL_CANDIDATES;
  for (const chunk of wholeWorktree ? [null] : argumentChunks(regularTracked)) {
    const bytes = await run('status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=all', ...(chunk ? ['--', ...chunk.map(relative => ':(top,literal)' + relative)] : []));
    for (const record of records(bytes)) {
      if (!/^[ MARCUD?!]{2} /.test(record)) throw new ScanFailure('SOURCE_GIT_OUTPUT', 'Git returned an unsupported status record.');
      let relative: string;
      try { relative = validatePath(record.slice(3)); } catch (error) { if (wholeWorktree) continue; throw error; }
      if (included(relative)) statusTokens.push(record);
    }
  }
  await parents.verify();
  return {
    head, commonDir, candidates: [...candidates.values()].sort((a, b) => compare(a.path, b.path)), dirty: statusTokens.length > 0 || untrackedTokens.length > 0, directories: discovered.directories, ignoredDirectoryPrefixes: discovered.ignoredDirectoryPrefixes,
    token: canonicalJson({ head, index: indexTokens.sort(compare), untracked: untrackedTokens.sort(compare), status: statusTokens.sort(compare) }),
  };
}

async function rejectExternalFilters(run: GitRun, selected: string[]): Promise<void> {
  const drivers = new Map<string, boolean>();
  const commandConfigured = async (key: string): Promise<boolean> => {
    try { return line(await run('config', '--get', key)).trim().length > 0; }
    catch (error) { if (gitCode(error, 1)) return false; throw error; }
  };
  await mapBounded([...stdinChunks(selected)], SCAN_CONCURRENCY, async chunk => {
    const attributes = records(await run.input(['check-attr', '-z', '--stdin', 'filter'], Buffer.from(chunk.join('\0') + '\0')));
    if (attributes.length % 3 !== 0) throw new ScanFailure('SOURCE_GIT_OUTPUT', 'Git returned an invalid filter-attribute record.');
    for (let index = 0; index < attributes.length; index += 3) {
      const relative = validatePath(attributes[index]!);
      if (attributes[index + 1] !== 'filter') throw new ScanFailure('SOURCE_GIT_OUTPUT', 'Git returned an unexpected source attribute.');
      const driver = attributes[index + 2]!;
      if (!driver || ['unspecified', 'unset', 'set'].includes(driver)) continue;
      let external = drivers.get(driver);
      if (external === undefined) {
        const configured = await Promise.all([commandConfigured(`filter.${driver}.clean`), commandConfigured(`filter.${driver}.process`)]);
        external = configured.some(Boolean); drivers.set(driver, external);
      }
      if (external) throw new ScanFailure('SOURCE_FILTER_UNSUPPORTED', 'The selected tracked source requires an external Git clean/process filter. Read-only scanning does not execute that driver; explicitly exclude this scope to proceed.', relative);
    }
  });
}

function argumentChunks(values: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let length = 0;
  for (const value of values) {
    if (current.length && (current.length >= 100 || length + value.length > 8000)) { chunks.push(current); current = []; length = 0; }
    current.push(value); length += value.length + 32;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

// stdin bypasses argv limits; bound its UTF-8 payload independently instead.
const STDIN_BATCH_BYTES = 64 * 1024;
// Directory count per ignore query. Every waited child is re-checked right before classification,
// so a larger batch trades classification latency for fewer pipe round trips.
const IGNORE_BATCH_DIRECTORIES = 512;
function* stdinChunks(values: Iterable<string>): Generator<string[]> {
  let current: string[] = [];
  let bytes = 0;
  for (const value of values) {
    const size = Buffer.byteLength(value, 'utf8') + 1;
    if (current.length && bytes + size > STDIN_BATCH_BYTES) { yield current; current = []; bytes = 0; }
    current.push(value); bytes += size;
  }
  if (current.length) yield current;
}

// Untracked discovery never trusts a cached ancestor: a directory that became a link while its
// children waited in a batch must still be caught before Git classifies or the walk descends.
async function untrackedEntries(classify: (paths: string[]) => Promise<Set<string>>, root: string, tracked: Map<string, Candidate>, config: ProjectConfig, prefixes: string[], check: () => void): Promise<{ entries: { path: string; directory: boolean }[]; directories: string[]; ignoredDirectoryPrefixes: string[] }> {
  let frontier = [''];
  const directories: string[] = [];
  const entries: { path: string; directory: boolean }[] = [];
  const ignoredDirectoryPrefixes: string[] = [];
  while (frontier.length) {
    const next: string[] = [];
    const selected: { path: string; isDirectory: boolean }[] = [];
    let bytes = 0, visited = 0;
    const flush = async (): Promise<void> => {
      visited = 0;
      if (!selected.length) return;
      const batch = selected.splice(0);
      bytes = 0;
      // Siblings may have waited in the batch. Never ask Git to classify a
      // descendant whose directory has since become a link.
      check();
      // One fresh check per distinct parent chain within this Git input batch only.
      const parents = new Map<string, string>();
      for (const child of batch) parents.set(path.posix.dirname(child.path), child.path);
      await mapBounded([...parents.values()], SCAN_CONCURRENCY, async relative => {
        if (!await checkParents(root, relative)) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source directory disappeared during classification.', relative, true);
      });
      check();
      const ignored = await classify(batch.map(child => child.path));
      const nested = await mapBounded(batch.filter(child => child.isDirectory && !ignored.has(child.path)), SCAN_CONCURRENCY, async child => {
        check();
        if (!await checkParents(root, child.path + '/.probe')) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source directory disappeared during discovery.', child.path, true);
        let nestedGit = false;
        try { await lstat(path.join(root, ...child.path.split('/'), '.git')); nestedGit = true; } catch (error) { if (!absent(error)) throw error; }
        if (await nestedProject(root, child.path)) throw new ScanFailure('SOURCE_NESTED_PROJECT', 'A nested HarnessL3 project is an independent source boundary. Review and explicitly exclude its relative path in source.excludePatterns.', child.path);
        return nestedGit;
      });
      let directoryIndex = 0;
      for (const child of batch) {
        if (ignored.has(child.path)) { if (child.isDirectory) ignoredDirectoryPrefixes.push(child.path); continue; }
        if (!child.isDirectory) { entries.push({ path: child.path, directory: false }); continue; }
        if (nested[directoryIndex++]) {
          if (!isSourcePathIncluded(child.path, config, prefixes)) throw new ScanFailure('SOURCE_NESTED_REPOSITORY', 'A nested repository blocks the selected source path.', child.path);
          entries.push({ path: child.path, directory: true });
        }
        else next.push(child.path);
      }
    };
    for (const relativeDirectory of frontier) {
      check();
      if (relativeDirectory && !await checkParents(root, relativeDirectory + '/.probe')) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source directory disappeared during discovery.', relativeDirectory, true);
      directories.push(relativeDirectory);
      const children = await readdir(path.join(root, ...relativeDirectory.split('/').filter(Boolean)), { withFileTypes: true, encoding: 'buffer' });
      for (const child of children) {
        const name = decode(child.name);
        const relative = validatePath(relativeDirectory ? relativeDirectory + '/' + name : name);
        if (!(child.isDirectory() ? mayContainSource(relative, config, prefixes) : isSourcePathIncluded(relative, config, prefixes))) continue;
        if (tracked.has(relative) && !child.isDirectory()) continue;
        const size = Buffer.byteLength(relative, 'utf8') + 1;
        if (selected.length && bytes + size > STDIN_BATCH_BYTES) await flush();
        selected.push({ path: relative, isDirectory: child.isDirectory() && !child.isSymbolicLink() });
        bytes += size;
      }
      if (++visited >= IGNORE_BATCH_DIRECTORIES) await flush();
    }
    await flush();
    frontier = next;
  }
  return { entries, directories, ignoredDirectoryPrefixes: ignoredDirectoryPrefixes.sort(compare) };
}

async function checkParents(root: string, relative: string): Promise<boolean> {
  let current = root;
  for (const part of relative.split('/').slice(0, -1)) {
    current = path.join(current, part);
    try {
      const entry = await lstat(current);
      if (entry.isSymbolicLink()) throw new ScanFailure('SOURCE_ANCESTOR_LINK', 'A source path is hidden by a linked ancestor; its target was not read.', relative);
      if (!entry.isDirectory()) return false;
    } catch (error) { if (absent(error)) return false; throw error; }
  }
  return true;
}

type ParentCheck = (relative: string) => Promise<boolean>;
type AncestorState = { kind: 'directory'; id: string } | { kind: 'missing' } | { kind: 'link' };

/**
 * Ancestor verification for one pass. Every directory is read once while the pass runs instead of
 * once per candidate, and `verify` re-reads the same directories after the pass: a directory that
 * became a link or was replaced while the pass read through it fails the pass with a scan race.
 */
class AncestorGuard {
  private readonly seen = new Map<string, Promise<AncestorState>>();
  constructor(private readonly root: string) {}
  private inspect(directory: string): Promise<AncestorState> {
    let pending = this.seen.get(directory);
    if (!pending) {
      pending = (async (): Promise<AncestorState> => {
        try {
          const entry = await lstat(path.join(this.root, ...directory.split('/')));
          if (entry.isSymbolicLink()) return { kind: 'link' };
          if (!entry.isDirectory()) return { kind: 'missing' };
          return { kind: 'directory', id: entry.dev + ':' + entry.ino };
        } catch (error) { if (absent(error)) return { kind: 'missing' }; throw error; }
      })();
      this.seen.set(directory, pending);
    }
    return pending;
  }
  readonly check: ParentCheck = async relative => {
    const parts = relative.split('/');
    for (let index = 1; index < parts.length; index++) {
      const state = await this.inspect(parts.slice(0, index).join('/'));
      if (state.kind === 'link') throw new ScanFailure('SOURCE_ANCESTOR_LINK', 'A source path is hidden by a linked ancestor; its target was not read.', relative);
      if (state.kind === 'missing') return false;
    }
    return true;
  };
  async verify(): Promise<void> {
    await mapBounded([...this.seen], SCAN_CONCURRENCY, async ([directory, pending]) => {
      const state = await pending;
      if (state.kind === 'link') return;
      let current;
      try { current = await lstat(path.join(this.root, ...directory.split('/'))); } catch (error) { if (!absent(error)) throw error; current = null; }
      if (state.kind === 'missing') {
        if (current?.isSymbolicLink()) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source ancestor became a link during scanning.', directory, true);
        return;
      }
      if (!current || current.isSymbolicLink() || !current.isDirectory() || current.dev + ':' + current.ino !== state.id) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source directory changed during scanning.', directory, true);
    });
  }
}

type Metadata = Awaited<ReturnType<typeof stat>>;
function sameIdentity(a: Metadata, b: Metadata): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function identity(metadata: Metadata): string {
  return [metadata.dev, metadata.ino, metadata.mode, metadata.size, metadata.mtimeMs, metadata.ctimeMs].join(':');
}

/** At most one file above LARGE_FILE_BYTES is held in memory at a time, across passes and worktrees. */
let largeFileReads: Promise<unknown> = Promise.resolve();
function readLargeFile<T>(operation: () => Promise<T>): Promise<T> {
  const result = largeFileReads.then(operation, operation);
  largeFileReads = result.then(() => undefined, () => undefined);
  return result;
}

/**
 * Read an ordinary file and prove it did not change while it was read.
 * `resolve` adds real-path comparison for callers whose token identifies the resolved location;
 * source entries do not need it because their ancestors are verified around the read, either per
 * call or once per pass with a re-read after the pass.
 */
async function ordinaryBytes(file: string, label: string, noFollow = true, resolve = true, initial?: Awaited<ReturnType<typeof lstat>>, metrics?: ScanMetrics): Promise<{ bytes: Buffer; token: string }> {
  const before = initial ?? (noFollow ? await lstat(file) : await stat(file));
  if (!before.isFile()) throw new ScanFailure('SOURCE_UNSUPPORTED_ENTRY', 'The source entry is not an ordinary file.', label);
  const capture = async (): Promise<{ bytes: Buffer; token: string }> => {
    const actualBefore = resolve ? await realpath(file) : file;
    const opening = metrics ? performance.now() : 0;
    const handle = await open(file, constants.O_RDONLY | (noFollow ? (constants.O_NOFOLLOW ?? 0) : 0) | (constants.O_NONBLOCK ?? 0));
    if (metrics) metrics.fileOpenMs += performance.now() - opening;
    let bytes: Buffer;
    try {
      const checking = metrics ? performance.now() : 0;
      const opened = await handle.stat();
      if (metrics) metrics.fileStatMs += performance.now() - checking;
      if (!opened.isFile() || !sameIdentity(opened, before)) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source changed while it was being captured.', label, true);
      const reading = metrics ? performance.now() : 0;
      // The open handle has just been stat'ed. A bounded read avoids readFile's
      // second size query. A short read may be legitimate, so fill it before hashing.
      if (!resolve && opened.size > 0 && opened.size <= 64 * 1024) {
        bytes = Buffer.allocUnsafe(opened.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
          if (!bytesRead) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source shrank while being read.', label, true);
          offset += bytesRead;
        }
      } else bytes = await handle.readFile();
      if (metrics) {
        metrics.fileReadMs += performance.now() - reading;
        metrics.fileReads++;
        metrics.bytesRead += bytes.length;
      }
      const checkingAfter = metrics ? performance.now() : 0;
      if (!sameIdentity(await handle.stat(), before)) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source changed while it was being captured.', label, true);
      if (metrics) metrics.fileStatMs += performance.now() - checkingAfter;
    } finally {
      const closing = metrics ? performance.now() : 0;
      await handle.close();
      if (metrics) metrics.fileCloseMs += performance.now() - closing;
    }
    const finalStat = metrics ? performance.now() : 0;
    const after = noFollow ? await lstat(file) : await stat(file);
    if (metrics) metrics.fileStatMs += performance.now() - finalStat;
    const actualAfter = resolve ? await realpath(file) : file;
    if (!sameIdentity(before, after) || (resolve && !samePath(actualBefore, actualAfter))) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source changed while it was being captured.', label, true);
    return { bytes, token: resolve ? actualBefore + '\0' + identity(before) : '' };
  };
  return before.size > LARGE_FILE_BYTES ? readLargeFile(capture) : capture();
}

async function sourceEntry(root: string, candidate: Candidate, parents: ParentCheck = relative => checkParents(root, relative), metrics?: ScanMetrics): Promise<SourceEntry> {
  if ([...candidate.stages].some(stage => stage !== 0)) throw new ScanFailure('SOURCE_INDEX_CONFLICT', 'Unresolved index stages prevent a complete source snapshot.', candidate.path);
  if ([...candidate.modes].some(mode => !['100644', '100755', '120000'].includes(mode))) throw new ScanFailure('SOURCE_UNSUPPORTED_ENTRY', 'Gitlinks and unsupported Git entry kinds cannot be scanned.', candidate.path);
  if (candidate.directory) throw new ScanFailure('SOURCE_NESTED_REPOSITORY', 'A nested repository is a separate source boundary and was not traversed. Review this scope; to exclude it explicitly, add its worktree-relative path to source.excludePatterns in .harness/project.json. Do not remove its .git directory.', candidate.path);
  const presentParents = await parents(candidate.path);
  const file = path.join(root, ...candidate.path.split('/'));
  let entry;
  const initialStat = metrics ? performance.now() : 0;
  try { entry = presentParents ? await lstat(file) : null; } catch (error) { if (!absent(error)) throw error; entry = null; }
  if (metrics) metrics.fileStatMs += performance.now() - initialStat;
  if (!entry) {
    if (!candidate.tracked) throw new ScanFailure('SOURCE_SCAN_RACE', 'An untracked source disappeared during scanning.', candidate.path, true);
    return { path: candidate.path, entryKind: 'deleted', contentHash: null };
  }
  if (entry.isSymbolicLink()) {
    const bytes = await readlink(file, { encoding: 'buffer' });
    const value = decode(bytes, 'SOURCE_LINK_ENCODING');
    if (!validUnicode(value)) throw new ScanFailure('SOURCE_LINK_ENCODING', 'A link target is not valid Unicode.', candidate.path);
    if (!sameIdentity(await lstat(file), entry) || !await parents(candidate.path)) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source link changed during scanning.', candidate.path, true);
    return { path: candidate.path, entryKind: 'symlink', contentHash: sha256(Buffer.from(value, 'utf8')) };
  }
  if (!entry.isFile() || candidate.directory) throw new ScanFailure('SOURCE_UNSUPPORTED_ENTRY', 'Directory/gitlink or special-file source entries are unsupported.', candidate.path);
  const captured = await ordinaryBytes(file, candidate.path, true, false, entry, metrics);
  if (!await parents(candidate.path)) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source ancestor changed during scanning.', candidate.path, true);
  const hashing = metrics ? performance.now() : 0;
  const contentHash = sha256(captured.bytes);
  if (metrics) metrics.fileHashMs += performance.now() - hashing;
  return { path: candidate.path, entryKind: 'file', contentHash };
}

/** Capture every candidate with bounded concurrency, keeping candidate order. */
async function captureEntries(root: string, candidates: Candidate[], phase: 'scanning-source' | 'verifying-source', completedBefore: number, total: number, check: () => void, metrics?: ScanMetrics): Promise<SourceEntry[]> {
  const started = performance.now();
  const parents = new AncestorGuard(root);
  let completed = 0;
  // Large Windows scans can fill the existing shared FIFO when the host has enough I/O threads.
  const concurrency = process.platform === 'win32' && candidates.length >= 1000 && Number(process.env.UV_THREADPOOL_SIZE) >= 8
    ? 16 : SCAN_CONCURRENCY;
  const entries = await mapBounded(candidates, concurrency, async candidate => {
    check();
    const entry = await sourceEntry(root, candidate, parents.check, metrics);
    if (++completed % 64 === 0) reportProgress({ phase, completed: completedBefore + completed, total });
    return entry;
  }, metrics);
  await parents.verify();
  if (metrics) metrics[phase === 'scanning-source' ? 'firstPassMs' : 'secondPassMs'] += performance.now() - started;
  return entries;
}

interface CapturedRules { rules: IgnoreRules; files: IgnoreRuleFile[]; token: string }

async function nestedProject(root: string, relative: string): Promise<boolean> {
  const metadata = path.join(root, ...relative.split('/'), '.harness');
  try {
    const directory = await lstat(metadata);
    if (!directory.isDirectory() || directory.isSymbolicLink()) return false;
    await lstat(path.join(metadata, 'project.json'));
    return true;
  } catch (error) { if (absent(error)) return false; throw error; }
}

interface DirectoryRule { base: string; matcher: ReturnType<typeof ignore> }
function directoryRule(relative: string, bytes: Buffer): DirectoryRule {
  const slash = relative.lastIndexOf('/');
  return { base: slash < 0 ? '' : relative.slice(0, slash + 1), matcher: ignore({ ignorecase: false }).add(decode(bytes, 'SOURCE_IGNORE_ENCODING')) };
}

/** Apply each ancestor's rules in order, without resurrecting excluded parents. */
function directoryIgnored(relative: string, directory: boolean, rules: DirectoryRule[]): boolean {
  const parts = relative.split('/');
  for (let index = 1; index <= parts.length; index++) {
    const target = parts.slice(0, index).join('/') + (index < parts.length || directory ? '/' : '');
    let ignored = false;
    for (const rule of rules) {
      if (!target.startsWith(rule.base) || target === rule.base) continue;
      const result = rule.matcher.test(target.slice(rule.base.length));
      if (result.ignored) ignored = true;
      else if (result.unignored) ignored = false;
    }
    if (ignored) return true;
  }
  return false;
}

async function captureDirectoryRule(root: string, relative: string): Promise<{ rule: DirectoryRule; source: IgnoreSource; file: IgnoreRuleFile; token: string } | null> {
  if (!await checkParents(root, relative)) throw new ScanFailure('SOURCE_SCAN_RACE', 'An ignore-rule ancestor disappeared.', relative, true);
  try {
    const file = path.join(root, ...relative.split('/'));
    const metadata = await lstat(file);
    if (metadata.isSymbolicLink()) return null;
    const captured = await ordinaryBytes(file, relative);
    const hash = sha256(captured.bytes);
    return { rule: directoryRule(relative, captured.bytes), source: { origin: 'worktree', path: relative, hash }, file: { origin: 'worktree', path: relative, bytesBase64: captured.bytes.toString('base64') }, token: relative + ':' + captured.token + ':' + hash };
  } catch (error) { if (absent(error)) return null; throw error; }
}

/** Watcher classification reads only the applicable rule chain, using the scan's matcher. */
export async function isDirectoryPathIgnored(root: string, relative: string, directory: boolean): Promise<boolean> {
  validatePath(relative);
  const rules: DirectoryRule[] = [];
  const parts = relative.split('/');
  for (let index = 0; index < parts.length; index++) {
    const base = parts.slice(0, index).join('/');
    if (base && directoryIgnored(base, true, rules)) return true;
    const captured = await captureDirectoryRule(root, (base ? base + '/' : '') + '.gitignore');
    if (captured) rules.push(captured.rule);
  }
  return directoryIgnored(relative, directory, rules);
}

async function directoryState(root: string, config: ProjectConfig, prefixes: string[], check: () => void): Promise<{ candidates: Candidate[]; rules: CapturedRules; token: string; ignoredDirectoryPrefixes: string[]; verify: () => Promise<void> }> {
  try { await lstat(path.join(root, '.git')); throw new ScanFailure('SOURCE_TARGET_CHANGED', 'Git metadata appeared; resolve the workspace again before scanning.'); }
  catch (error) { if (!absent(error)) throw error; }
  const candidates: Candidate[] = [], sources: IgnoreSource[] = [], files: IgnoreRuleFile[] = [], tokens: string[] = [], directories: string[] = [], ignored: string[] = [];
  const directoryTokens = new Map<string, string>();
  const visit = async (relative: string, inherited: DirectoryRule[]): Promise<void> => {
    check();
    if (relative && !await checkParents(root, relative + '/.probe')) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source directory disappeared.', relative, true);
    directories.push(relative);
    directoryTokens.set(relative, identity(await lstat(path.join(root, ...relative.split('/').filter(Boolean)))));
    const captured = await captureDirectoryRule(root, (relative ? relative + '/' : '') + '.gitignore');
    const rules = captured ? [...inherited, captured.rule] : inherited;
    if (captured) { sources.push(captured.source); files.push(captured.file); tokens.push(captured.token); }
    const children = await readdir(path.join(root, ...relative.split('/').filter(Boolean)), { withFileTypes: true, encoding: 'buffer' });
    for (const child of children) {
      const name = decode(child.name);
      const candidate = validatePath(relative ? relative + '/' + name : name);
      const directory = child.isDirectory() && !child.isSymbolicLink();
      if (!(directory ? mayContainSource(candidate, config, prefixes) : isSourcePathIncluded(candidate, config, prefixes))) continue;
      if (directoryIgnored(candidate, directory, rules)) { if (directory) ignored.push(candidate); continue; }
      if (directory) {
        if (!await checkParents(root, candidate + '/.probe')) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source directory disappeared.', candidate, true);
        // A .git link is also a boundary; never traverse its target.
        try { await lstat(path.join(root, ...candidate.split('/'), '.git')); throw new ScanFailure('SOURCE_NESTED_REPOSITORY', 'A nested repository is an independent source boundary. Review and explicitly exclude its relative path in source.excludePatterns to proceed.', candidate); }
        catch (error) { if (!absent(error)) throw error; }
        if (await nestedProject(root, candidate)) throw new ScanFailure('SOURCE_NESTED_PROJECT', 'A nested project is an independent source boundary. Review and explicitly exclude its relative path in source.excludePatterns to proceed.', candidate);
        await visit(candidate, rules);
      } else candidates.push({ path: candidate, tracked: false, modes: new Set(), stages: new Set([0]), directory: false });
    }
  };
  await visit('', []);
  candidates.sort((a, b) => compare(a.path, b.path));
  sources.sort((a, b) => compare(a.path!, b.path!)); files.sort((a, b) => compare(a.path!, b.path!));
  const rules: CapturedRules = { rules: { schemaVersion: 1, kind: 'git-ignore-rules', content: { ignoreCase: false, sources } }, files, token: canonicalJson(tokens.sort(compare)) };
  const verify = async (): Promise<void> => {
    // These tokens only detect late enumeration races; both complete byte passes remain mandatory.
    const currentRules: string[] = [];
    await mapBounded(directories, SCAN_CONCURRENCY, async relative => {
      check();
      if (relative && !await checkParents(root, relative + '/.probe')) throw new ScanFailure('SOURCE_SCAN_RACE', 'A source directory disappeared during verification.', relative, true);
      const directory = await lstat(path.join(root, ...relative.split('/').filter(Boolean)));
      if (directory.isSymbolicLink() || !directory.isDirectory() || identity(directory) !== directoryTokens.get(relative)) throw new ScanFailure('SOURCE_SCAN_RACE', 'Directory entries changed during source capture.', relative || undefined, true);
      const captured = await captureDirectoryRule(root, (relative ? relative + '/' : '') + '.gitignore');
      if (captured) currentRules.push(captured.token);
    });
    if (canonicalJson(currentRules.sort(compare)) !== rules.token) throw new ScanFailure('SOURCE_SCAN_RACE', 'Ignore rules changed during byte verification.', undefined, true);
  };
  await verify();
  return { candidates, rules, ignoredDirectoryPrefixes: ignored.sort(compare), verify, token: canonicalJson({ candidates: candidates.map(item => item.path), directories: [...directoryTokens].sort((a, b) => compare(a[0], b[0])) }) };
}

async function ignoreRules(run: GitRun, root: string, state: GitState): Promise<CapturedRules> {
  const defaultGlobal = process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, 'git', 'ignore') : '~/.config/git/ignore';
  const [ignoreCaseValue, globalValue] = await Promise.all([
    run('config', '--bool', '--default', 'false', '--get', 'core.ignorecase').then(line),
    run('config', '--path', '--default', defaultGlobal, '--get', 'core.excludesfile').then(line),
  ]);
  if (ignoreCaseValue !== 'true' && ignoreCaseValue !== 'false') throw new ScanFailure('SOURCE_IGNORE_UNAVAILABLE', 'The effective Git ignore-case setting could not be read.');
  const sources: IgnoreSource[] = [];
  const files: IgnoreRuleFile[] = [];
  const privateTokens: string[] = [];
  const capture = async (origin: IgnoreSource['origin'], relative: string | null, file: string | null, worktreeRule = false): Promise<void> => {
    if (file === null) { sources.push({ origin, path: relative, hash: null }); privateTokens.push(origin + ':disabled'); return; }
    try {
      if (worktreeRule && !await checkParents(root, relative!)) return;
      const metadata = await lstat(file);
      // Native Git ignores linked .gitignore files in the worktree. They remain
      // ordinary source link leaves; no target is read as an ignore rule.
      if (worktreeRule && metadata.isSymbolicLink()) { privateTokens.push(relative! + ':link'); return; }
      const captured = await ordinaryBytes(file, relative ?? origin, worktreeRule);
      const hash = sha256(captured.bytes);
      sources.push({ origin, path: relative, hash });
      files.push({ origin, path: relative, bytesBase64: captured.bytes.toString('base64') });
      privateTokens.push(origin + ':' + relative + ':' + captured.token + ':' + hash);
    } catch (error) {
      if (absent(error)) {
        if (!worktreeRule) sources.push({ origin, path: null, hash: null });
        privateTokens.push(origin + ':' + relative + ':missing');
        return;
      }
      const permission = permissionError(error);
      if (permission) throw permission;
      if (error instanceof ScanFailure) throw error;
      throw new ScanFailure('SOURCE_IGNORE_UNAVAILABLE', 'The effective Git ignore rule bytes could not be captured.', relative ?? undefined);
    }
  };
  await capture('global', null, globalValue ? path.resolve(root, globalValue) : null);
  await capture('info', null, path.join(state.commonDir, 'info', 'exclude'));
  const applicable = new Set<string>(['.gitignore']);
  for (const directory of state.directories) if (directory) applicable.add(directory + '/.gitignore');
  for (const candidate of state.candidates) {
    const parts = candidate.path.split('/');
    for (let index = 1; index < parts.length; index++) applicable.add(parts.slice(0, index).join('/') + '/.gitignore');
  }
  await mapBounded([...applicable], SCAN_CONCURRENCY, relative => capture('worktree', relative, path.join(root, ...relative.split('/')), true));
  const order = (a: Pick<IgnoreSource, 'origin' | 'path'>, b: Pick<IgnoreSource, 'origin' | 'path'>) => compare(a.origin, b.origin) || compare(a.path ?? '', b.path ?? '');
  sources.sort(order);
  files.sort(order);
  privateTokens.sort(compare);
  return { rules: { schemaVersion: 1, kind: 'git-ignore-rules', content: { ignoreCase: ignoreCaseValue === 'true', sources } }, files, token: canonicalJson(privateTokens) };
}

function policy(config: ProjectConfig, prefixes: string[], rules: IgnoreRules): SourcePolicy {
  return { schemaVersion: 1, kind: 'source-scan-policy', content: {
    scannerVersion: 'source-scanner/1', candidateSet: 'head-index-and-untracked', pathOrder: 'utf16-code-unit', ruleDialect: 'posix-glob-v1', caseSensitive: true,
    includePatterns: [...new Set(config.source.includePatterns ?? ['**'])].sort(compare), fixedExcludePrefixes: ['.git', '.harness'], projectExcludePatterns: [...new Set(config.source.excludePatterns)].sort(compare),
    gitIgnoreMode: 'untracked-only', gitIgnoreRevision: digest('git-ignore-rules', rules.content), skillRootExcludePrefixes: [...new Set(prefixes)].sort(compare),
    linkHandling: 'record-readlink-utf8-no-follow', unsupportedEntryHandling: 'unknown',
  } };
}

async function currentConfig(root: string, config: ProjectConfig): Promise<string> {
  try {
    if (!await checkParents(root, '.harness/project.json')) throw new ScanFailure('SOURCE_CONFIG_UNAVAILABLE', 'The source configuration directory is missing.', '.harness/project.json');
    const bytes = await ordinaryBytes(path.join(root, '.harness', 'project.json'), '.harness/project.json');
    const current = parseJsonStrict(decode(bytes.bytes, 'SOURCE_CONFIG_ENCODING')) as ProjectConfig;
    const target = (value: ProjectConfig) => canonicalJson({ projectId: value.projectId, source: value.source, skills: value.skills ?? null });
    if (target(current) !== target(config)) throw new ScanFailure('SOURCE_CONFIG_CHANGED', 'The source configuration changed; retry with the current configuration.', '.harness/project.json', true);
    return target(current);
  } catch (error) {
    const permission = permissionError(error);
    if (permission) throw permission;
    if (error instanceof ScanFailure) throw error;
    throw new ScanFailure('SOURCE_CONFIG_UNAVAILABLE', 'The current source configuration could not be verified.', '.harness/project.json');
  }
}

export class ScanInterrupted extends Error {}
interface ScanControl { check: () => void; onRace: () => never; metrics?: ScanMetrics; beforeVerify?: () => Promise<void>; discovered?: () => void }

/** Capture a reproducible source scope, without interpreting file contents. */
export async function scanSource(worktree: WorktreeRecord, config: ProjectConfig, skillsRoot: string, control?: ScanControl): Promise<SourceScan> {
  const metrics = control?.metrics;
  const check = control?.check ?? (() => {});
  reportProgress({ phase: 'scanning-source' });
  const result: SourceScan = { sourceVersion: { head: null, treeHash: null, status: 'unknown' }, sourceScanRevision: null, manifest: null, policy: null, diagnostics: [], ignoreRules: null, ignoreRuleFiles: [] };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      check();
      for (const pattern of [...config.source.excludePatterns, ...(config.source.includePatterns ?? [])]) exclusion(pattern);
      const root = await canonicalPath(worktree.root);
      const actualSkills = await canonicalPath(skillsRoot);
      const prefixes = isWithin(root, actualSkills, false) ? [path.relative(root, actualSkills).split(path.sep).join('/')] : [];
      const configToken = await currentConfig(root, config);
      let enumerating = performance.now();
      if (worktree.kind === 'directory') {
        if (!samePath(root, worktree.root) || config.projectId !== worktree.projectId) throw new ScanFailure('SOURCE_TARGET_CHANGED', 'The directory/project identity changed.');
        const before = await directoryState(root, config, prefixes, check);
        result.ignoreRules = before.rules.rules; result.ignoreRuleFiles = before.rules.files;
        result.ignoredDirectoryPrefixes = before.ignoredDirectoryPrefixes;
        result.policy = policy(config, prefixes, before.rules.rules);
        Object.assign(result.policy.content, { scannerVersion: 'directory-scanner/1', candidateSet: 'filesystem', gitIgnoreMode: 'directory-files' });
        result.sourceScanRevision = digest('source-scan-policy', result.policy.content);
        if (metrics) metrics.enumerationMs += performance.now() - enumerating;
        control?.discovered?.();
        const entries = await captureEntries(root, before.candidates, 'scanning-source', 0, before.candidates.length * 2, check, metrics);
        await control?.beforeVerify?.();
        check();
        enumerating = performance.now();
        const after = await directoryState(root, config, prefixes, check);
        if (before.token !== after.token || before.rules.token !== after.rules.token || configToken !== await currentConfig(root, config)) throw new ScanFailure('SOURCE_SCAN_RACE', 'Directory entries or rules changed during scanning.', undefined, true);
        if (metrics) metrics.enumerationMs += performance.now() - enumerating;
        const verified = await captureEntries(root, after.candidates, 'verifying-source', entries.length, entries.length + after.candidates.length, check, metrics);
        if (entries.length !== verified.length || entries.some((entry, i) => !sameEntry(entry, verified[i]!))) throw new ScanFailure('SOURCE_SCAN_RACE', 'Source bytes changed during scanning.', undefined, true);
        await after.verify();
        if (configToken !== await currentConfig(root, config)) throw new ScanFailure('SOURCE_CONFIG_CHANGED', 'The source configuration changed during byte verification.', '.harness/project.json', true);
        result.manifest = { schemaVersion: 1, kind: 'source-manifest', content: { entries } };
        result.sourceVersion = { head: null, treeHash: digest('source-manifest', result.manifest.content), status: 'unversioned' };
        result.diagnostics = [];
        return result;
      }
      const run = gitRunner(root, metrics);
      const before = await gitState(run, worktree, config, prefixes, check);
      result.sourceVersion.head = before.head;
      result.ignoredDirectoryPrefixes = before.ignoredDirectoryPrefixes;
      const rules = await ignoreRules(run, root, before);
      result.ignoreRules = rules.rules;
      result.ignoreRuleFiles = rules.files;
      result.policy = policy(config, prefixes, rules.rules);
      result.sourceScanRevision = digest('source-scan-policy', result.policy.content);
      if (metrics) metrics.enumerationMs += performance.now() - enumerating;
      control?.discovered?.();
      const entries = await captureEntries(root, before.candidates, 'scanning-source', 0, before.candidates.length * 2, check, metrics);
      await control?.beforeVerify?.();
      check();
      enumerating = performance.now();
      const after = await gitState(run, worktree, config, prefixes, check);
      const afterRules = await ignoreRules(run, root, after);
      if (before.token !== after.token || rules.token !== afterRules.token || configToken !== await currentConfig(root, config)) throw new ScanFailure('SOURCE_SCAN_RACE', 'Git state or ignore policy changed during the source scan.', undefined, true);
      if (metrics) metrics.enumerationMs += performance.now() - enumerating;
      const verified = await captureEntries(root, after.candidates, 'verifying-source', entries.length, entries.length + after.candidates.length, check, metrics);
      if (entries.length !== verified.length || entries.some((entry, i) => !sameEntry(entry, verified[i]!))) throw new ScanFailure('SOURCE_SCAN_RACE', 'Source bytes changed during the source scan.', undefined, true);
      result.manifest = { schemaVersion: 1, kind: 'source-manifest', content: { entries } };
      result.sourceVersion = { head: before.head, treeHash: digest('source-manifest', result.manifest.content), status: before.dirty ? 'dirty' : 'clean' };
      result.diagnostics = [];
      return result;
    } catch (error) {
      const permission = permissionError(error);
      if (permission) throw permission;
      if (error instanceof ScanInterrupted) throw error;
      const failure = error instanceof ScanFailure ? error : new ScanFailure('SOURCE_SCAN_UNAVAILABLE', 'The complete source scope could not be scanned.');
      if (failure.race) control?.onRace();
      if (failure.race && attempt === 0) { result.policy = null; result.sourceScanRevision = null; result.ignoreRules = null; result.ignoreRuleFiles = []; continue; }
      result.sourceVersion = { head: result.sourceVersion.head, treeHash: null, status: 'unknown' };
      result.manifest = null;
      result.diagnostics = [failure.diagnostic()];
      return result;
    }
  }
  return result;
}

export function changedSourcePaths(previous: SourceScan, next: SourceScan): string[] {
  if (!previous.manifest || !next.manifest || previous.sourceVersion.status === 'unknown' || next.sourceVersion.status === 'unknown') throw new HarnessError('SYNC_UNRESOLVED', 'Unknown source scans cannot establish that paths are unchanged.');
  // Both scanners emit unique paths in UTF-16 order, including deleted leaves.
  const left = previous.manifest.content.entries, right = next.manifest.content.entries;
  const changed: string[] = [];
  let i = 0, j = 0;
  while (i < left.length || j < right.length) {
    const a = left[i], b = right[j];
    if (!b || (a && a.path < b.path)) { changed.push(a!.path); i++; }
    else if (!a || b.path < a.path) { changed.push(b.path); j++; }
    else {
      if (!sameEntry(a, b)) changed.push(a.path);
      i++; j++;
    }
  }
  return changed;
}
