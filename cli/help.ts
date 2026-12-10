import { readFileSync } from 'node:fs'
import path from 'node:path'
import { commands, globals, booleanFlags } from './args.js'
import { PACKAGE_ROOT, PACKAGE_VERSION, PACKAGE_BUILD, SCHEMA_ROOT } from '../core/package.js'
import { HarnessError } from '../core/errors.js'

const descriptions: Record<string, string> = {
  init: 'Create missing context files and register this directory or Git worktree; the current agent authors/reviews its project model and reports progress.',
  'project register': 'Register shared project context and local Git associations without changing project files; no init needed for an existing configuration.',
  'project list': 'List registered projects from any directory.',
  'project show': 'Show a registered project by its stable ID.',
  'project unregister': 'Deactivate registration; retain source, skills and archives.',
  'worktree register': 'Register existing context without changing project files; associate matching Git repositories locally and preserve worktree/history IDs.',
  'worktree list': 'List registered worktrees, optionally filtered by project.',
  'worktree show': 'Show the exact worktree path and availability.',
  'worktree unregister': 'Deactivate this worktree registration while retaining its files and history.',
  'task start': 'Capture the model and skill directory without scanning source (default snapshot mode). Use --mode verified when a complete current source binding is required.',
  'task prompt': 'Refresh routing material for a task whose joint selection has not been recorded.',
  'task select': 'Select context and skills. Task-owned binding/defaults are resolved automatically. --stage appends a new skill plan while preserving earlier batches.',
  'task read': 'Read selected archived files; --skill resolves SKILL.md and its hash from the recorded plan. Never execute files.',
  'task show': 'Restore recorded task state, optionally through one historical batch.',
  'task handoff': 'Return cumulative context and archived skill file references; do not read their bodies.',
  'task close': 'Close context organization; retain unresolved sync state and archived content.',
  'task list': 'List tasks in this target and its 60-day context activity window.',
  'receipt show': 'Recover the exact cached CLI receipt by request ID and hash, or page a field without repeating the operation.',
  'request status': 'Look up a running request or its original durable receipt in the resolved target; never repeat the operation. Missing evidence remains unknown.',
  'archive audit': 'Explicitly verify the selected worktree journal, all archived references and historical records. Does not scan current source or modify history. Cancelling or disconnecting the caller stops this read-only audit; restart with a new request ID to verify again.',
  'runtime diagnostics': 'Report bounded process/runtime resource counters and data-root capacity without scanning project source.',
  'context query': 'Batch-expand brief directories or read exact context entities for this task.',
  'history list': 'Search the 60-day window by query/date with bounded pagination.',
  'history show': 'Restore an identified historical task or batch without extending retention.',
  'skills list': 'List the actual skill directory and diagnostics; no selection or execution.',
  'skills refresh': 'Rescan skill files; preserve existing selections and archived bytes.',
  'agent bind': 'Bind a known Codex or Claude Code session log for read-only observation; no Hooks.',
  'agent unbind': 'Stop the specified read-only log binding without deleting logs or history.',
  'agent status': 'Show observation bindings and known coverage gaps.',
  'sync status': 'Return current source/model versions, epoch, pending scope and referenced evidence diagnostics.',
  'sync verify': 'Check a scoped stage declaration against current versions; not automatic semantic review.',
  'serve start': 'Start/reuse the correct loopback-only service; foreground mode stays attached.',
  'serve status': 'Inspect this data root service without selecting a worktree.',
  'serve stop': 'Stop this data root service; retain committed work.',
  'web open': 'Return a Web sign-in URL for the resident service; open the browser unless --no-open is supplied. --embed-origin with --no-open grants embedding to one exact local HTTP origin.',
  'model validate': 'Validate the current LikeC4 model without editing or marking source as synchronized.',
  'model maintain': 'Prepare current-agent guidance to supplement, revise or rebuild the model and views; inspect model/view coverage without scanning source or editing project files. Default mode: supplement.',
  gc: 'Preview rebuildable derived-data cleanup by default; never purge history or user skills.',
  'migrate prototype': 'Preview legacy archive copying by default; apply preserves the original source.',
}
const options: Record<string, [string, string]> = {
  json: ['', 'Emit one JSON envelope to stdout; diagnostics go to stderr. Help/version stay text.'],
  full: ['', 'Explicitly return the complete unbounded CLI receipt. Redirect to a UTF-8 file if large. Does not change the operation or request identity.'],
  hash: ['SHA256', 'Exact original receipt hash from projection.sha256.'],
  field: ['JSON-pointer', 'Page an exact original array/string field; use the returned nextOffset.'],
  compact: ['', 'Return new selection bodies and a packetRef instead of repeating the accumulated packet. Full archived receipts are unchanged; restore with task handoff <taskId> --batch <throughBatchId> on the same target.'],
  project: ['UUID', 'Explicit registered project; ambiguous worktrees require --worktree.'],
  worktree: ['UUID', 'Exact registered worktree; a conflicting registered cwd is rejected.'],
  'data-dir': ['absolute-path', 'Machine data root outside all registered worktree trees.'],
  'request-id': ['UUID', 'Save a request ID for reliable retries; match the JSON requestId when both are supplied.'],
  'timeout-ms': ['1..3600000', 'Total CLI wait budget in milliseconds; default 120000. A timeout does not cancel accepted server work; query the original request ID.'],
  'quiet-progress': ['', 'Suppress stderr progress; stdout remains one result envelope in JSON mode.'],
  help: ['', 'Show static top-level, command-group or command help; no service startup.'],
  version: ['', 'Show the installed package version; no service startup.'],
  name: ['name', 'Project display name; init defaults to the worktree directory name.'],
  'repair-project-id': ['UUID', 'Restore this Git common directory\'s registered project ID in the current configuration, preserving a byte backup. Requires --expected-config-hash; independent repositories cannot be merged.'],
  'expected-config-hash': ['SHA256', 'Exact configuration hash from the identity conflict recovery details; reject changed bytes before repair.'],
  title: ['purpose', 'Non-empty purpose for this context task.'],
  mode: ['snapshot|verified', 'Default snapshot reads the captured model with source status unknown. verified requires a complete current source fingerprint. Old bindings without mode stay verified.'],
  read: ['UUID,...', 'Exact context entity IDs; comma-separated. Use --file for complex requests.'],
  expand: ['UUID,...', 'Direct-child directory IDs; comma-separated.'],
  skill: ['group/name,...', 'Skill IDs from this task catalog or recorded plan; comma-separated.'],
  reason: ['text', 'Caller rationale for all skills named with --skill; use --file for separate reasons.'],
  path: ['relative-path', 'Selected archived skill file; default SKILL.md.'],
  stage: ['', 'Append an intentional skill stage on the same task; preserve historical plans, packets and bytes.'],
  session: ['session-id', 'Known session identifier; task start only declares it, not log observation.'],
  file: ['path|-', 'UTF-8 JSON file or UTF-8 stdin (-); prefer a file in PowerShell. Keep request files outside scanned source.'],
  batch: ['UUID', 'Fixed historical batch boundary; otherwise use the latest recorded batch at call start.'],
  task: ['UUID', 'Explicit task in this command target.'],
  binding: ['UUID', 'Filter by the known observation binding ID.'],
  limit: ['1..200', 'Page size; task list defaults to 50 and history list to 20.'],
  offset: ['number', 'Non-negative page offset; default 0.'],
  query: ['text', 'Match purpose, task/session identity or model version.'],
  from: ['YYYY-MM-DD', 'Inclusive UTC lower date bound.'],
  to: ['YYYY-MM-DD', 'Inclusive UTC upper date bound.'],
  agent: ['codex|claude-code', 'Read-only adapter for a known existing session log.'],
  'log-file': ['absolute-path', 'Explicit existing log; do not discover unrelated sessions.'],
  port: ['0..65535', 'Loopback port; default 0 selects an available dynamic port.'],
  foreground: ['', 'Stay attached after service readiness; JSON readiness is emitted once.'],
  'no-open': ['', 'Return a clickable authenticated Web URL without launching a browser; first use may have no target.'],
  'dry-run': ['', 'Preview only; default for gc and migrate prototype. Mutually exclusive with --apply.'],
  apply: ['', 'Apply the named conservative operation; mutually exclusive with --dry-run.'],
}
const contracts: Record<string, string> = {
  'task select': 'selection', 'context query': 'query', 'task read': 'file-read', 'sync verify': 'sync-proof',
}
const resultKinds: Record<string, string> = {
  init: 'command-result: registration and initialization stage, model counts and agent guidance. scaffold-ready is mechanical setup; semanticStatus is not-assessed. The current agent reads sources, writes the model and reports progress.',
  'serve status': 'command-result: state (running/stopped/draining/unavailable/conflict), diagnostic when needed, shared service identity, startedAt, scope:user-data-root and lifetime:until-stopped; no idle expiry. Ordinary RPC and stop have no separate health gate. Transient connection failures are retried; lost write responses require checking the original requestId before retrying.',
  'web open': 'command-result: url, cardMarkdown, opened, service and login metadata; --no-open returns opened:false. Each link is reusable for 24 hours from issuance. The browser authorization from that link has the same deadline. The service runs until stopped. After context and required skill contents return, follow the runtime skill to show one progress output card before continuing; do not repeat it in the final answer.',
  'task start': 'task-entry: taskId, binding, routingPrompt, directory and catalog.',
  'request status': 'command-result: state, phase and receipt when available. unknown does not mean not-executed. --task disambiguates IDs reused across tasks.',
  'archive audit': 'command-result: full archive verification scope, workspace integrity, committed sequence and checked record counts. Does not attest current source.',
  'runtime diagnostics': 'command-result: free space, active resource/queue counters, logical archive payload I/O, recent latency and process memory.',
  'task prompt': 'task-entry: refreshed routing material and binding for the pending selection.',
  'task select': 'selection: context packet, archived skill plan and exact file references.',
  'context query': 'context-batch: exact requested briefs/bodies and per-item errors.',
  'task handoff': 'handoff: cumulative exact context and selected archived file references.',
  'task read': 'skill-files: archived file content and per-item errors; no execution.',
  'sync status': 'command-result: current source/model versions, sourceEpoch, pending paths and evidence/Git diagnostics.',
  'model maintain': 'command-result: versioned agentPrompt, modelRevision/state, topology, view coverage hints, diagnostics and last-observed source state. stage:guidance-ready and semanticStatus:not-assessed do not mean the model has been updated. The current agent uses file tools; rebuild preserves continuing IDs and history.',
  'sync verify': 'command-result: scoped verification outcome and remaining sync state.',
  'task close': 'command-result: taskId, closedAt and syncStatus; not proof of task success.',
}

function referencedSchemas(file: string, seen = new Set<string>()): string[] {
  seen.add(file)
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (key === '$ref' && typeof child === 'string') {
        const reference = child.split('#')[0]
        if (reference && !reference.includes(':')) {
          const target = path.resolve(path.dirname(file), reference)
          if (!seen.has(target)) referencedSchemas(target, seen)
        }
      } else visit(child)
    }
  }
  visit(JSON.parse(readFileSync(file, 'utf8')))
  return [...seen].filter(target => target !== file)
}

function flagUsage(operation: string, name: string): string {
  const value = operation === 'model maintain' && name === 'mode' ? 'supplement|revise|rebuild' : operation === 'migrate prototype' && name === 'from' ? 'directory' : options[name]?.[0] ?? 'value'
  return '--' + name + (booleanFlags.has(name) ? '' : ` <${value}>`)
}
function usage(operation: string): string {
  const definition = commands[operation]
  const positional = !definition.count ? '' : operation === 'task select' ? ' [<task-id>]' : ['request status', 'receipt show'].includes(operation) ? ' <request-id>' : operation.endsWith(' register') ? ' <path>' : operation.startsWith('project ') ? ' <project-id>' : operation.startsWith('worktree ') ? ' <worktree-id>' : operation === 'agent unbind' ? ' <binding-id>' : ' <task-id>'
  const required = definition.required ?? []
  const optional = (definition.flags ?? []).filter(name => !required.includes(name))
  return 'harnessl3 ' + operation + positional + required.map(name => ' ' + flagUsage(operation, name)).join('') + optional.map(name => ' [' + flagUsage(operation, name) + ']').join('')
}
function flags(operation: string, names: string[], required: string[] = []): string[] {
  return names.map(name => '  ' + flagUsage(operation, name) + (required.includes(name) ? ' (required)' : '') + '\n    ' + (operation === 'model maintain' && name === 'mode' ? 'supplement fills gaps; revise corrects existing structure; rebuild reassesses the scope while preserving continuing IDs/history. The current agent performs file edits.' : operation === 'migrate prototype' && name === 'from' ? 'Absolute legacy source directory; copy without deleting it.' : options[name]?.[1] ?? 'See the installed usage guide.'))
}

/** Static discovery uses the parser's command/flag registry and this installed package's contracts. */
export function renderHelp(words: string[]): string {
  const operation = [words.slice(0, 2).join(' '), words[0]].find(name => name && Object.hasOwn(commands, name))
  const topic = words.join(' ')
  const matches = Object.keys(commands).filter(name => !topic || name.startsWith(topic + ' '))
  if (topic && !operation && !matches.length) throw new HarnessError('INVALID_ARGUMENT', 'Unknown help topic; use harnessl3 --help', { topic })
  const lines = [`HarnessL3 ${PACKAGE_VERSION}`, `Build source: ${PACKAGE_BUILD.sourceCommit ?? 'unknown'}${PACKAGE_BUILD.sourceDirty ? ' (modified source)' : ''}`]
  if (operation) {
    lines.push('Usage: ' + usage(operation) + ' [global options]', '', descriptions[operation], '')
    const definition = commands[operation]
    const names = [...new Set([...(definition.flags ?? []), ...(definition.required ?? [])])]
    if (names.length) lines.push('Command options:', ...flags(operation, names, definition.required), '')
    const contract = contracts[operation]
    if (contract) {
      const schemaPath = path.join(SCHEMA_ROOT, contract + '.schema.json')
      const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as { required: string[] }
      lines.push('Request schema: ' + schemaPath, 'Request example: ' + path.join(SCHEMA_ROOT, 'examples', contract + '.json'), 'Normalized required fields: ' + schema.required.join(', '), 'The schema applies after requestId normalization. Raw JSON may omit requestId; save an explicit ID for reliable retries.', 'Read the schema and its local references for nested fields; use real IDs, bindings and hashes returned by this task.', '')
      lines.push(...referencedSchemas(schemaPath).map(file => 'Referenced schema: ' + file), '')
      if (contract === 'selection' || contract === 'query') lines.push('Accepted input schema: ' + path.join(SCHEMA_ROOT, contract + '-input.schema.json'), 'Raw input may omit the task-owned binding/model revision and empty collections. Explicit supplied versions are still checked. known defaults to {}; no cached body claim is invented.', '')
      if (contract === 'selection' || contract === 'query') {
        const common = JSON.parse(readFileSync(path.join(SCHEMA_ROOT, 'common.schema.json'), 'utf8')) as { $defs: { known: { description: string } } }
        lines.push((contract === 'selection' ? 'context.known: ' : 'known: ') + common.$defs.known.description, '')
      }
    }
    if (operation === 'init' || operation === 'model validate') lines.push('Model authoring: metadata evidence is one scalar: unique UUIDs separated by a single space, not commas; use none for no evidence.', 'Relationship kinds: declare relationship calls in specification and use source -[calls]-> target. A bare -> has no kind.', 'Read the model authoring example in the Usage guide below before editing. Preserve existing harness_id and evidence IDs during repairs.', '')
    if (operation === 'model maintain') lines.push('Result schema: ' + path.join(SCHEMA_ROOT, 'model-maintenance.schema.json'), 'No source scan is requested. Observed source state may be unknown or stale; sync status/verify retain complete checks.', '')
    if (operation === 'sync status') lines.push('A bounded complete recapture absorbs short notification bursts. scanPending:true or SOURCE_CHANGING means files are still changing; wait for current edits/builds to finish, then refresh before preparing a declaration.', 'Every status recaptures the complete source scope. pendingPaths lists paths whose bytes differ from the last complete capture; unattested:true means a coverage gap could not be attributed to paths, so a new declaration is required before the workspace can be verified. sourceScope reports the effective include/exclude patterns.', '')
    if (operation === 'sync verify') lines.push('SYNC_RACE keeps synchronization pending. recovery.cause, reviewScope and current explain the conflict; refresh and review that scope, then use a new requestId. The original requestId replays its historical receipt. Never change only sourceEpoch or automatically rebase an old declaration.', '')
    if (['sync status','sync verify','task close','model validate','model maintain','request status'].includes(operation)) lines.push('Oversized default receipts use an 8 KiB projection; previews are not complete fields. Recover the exact original with projection.recovery.command or --full when explicitly needed.', '')
    lines.push('Returns: ' + (resultKinds[operation] ?? 'command-result: ' + descriptions[operation]), '')
  } else {
    lines.push(`Usage: harnessl3 ${topic ? topic + ' <command>' : '<command>'} [arguments] [--json]`, '', 'Commands:')
    for (const name of matches) lines.push('  ' + usage(name) + '\n    ' + descriptions[name])
    lines.push('', 'Use harnessl3 <command> --help for its options, request schema/example paths and return meaning.', '')
  }
  lines.push('Global options:', ...flags(operation ?? '', globals), '', 'Response schema: ' + path.join(SCHEMA_ROOT, 'response.schema.json'), 'Usage guide: ' + path.join(PACKAGE_ROOT, 'docs', 'USAGE.md'), 'Contracts guide: ' + path.join(SCHEMA_ROOT, 'README.md'), '', 'JSON results: ok:true/data or ok:false/error. Check ok before reading data; preserve error.code/details on failure. A successful envelope can still have data.status:"partial".', 'Keep stdout and stderr separate and save the CLI exit code before parsing or piping output; head/parser success is not CLI success.', 'Exit codes: 0 complete; 2 invalid input; 3 conflict; 4 partial; 130 cancelled; 1 other failure.', 'The current agent calls HarnessL3. It does not start agents, run skills, or install Hooks.', '')
  return lines.join('\n')
}
