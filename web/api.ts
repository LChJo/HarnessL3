import type { Envelope } from '../core/types'
import type { Rpc, ViewData } from './types'

export class ApiError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>
  constructor(code: string, message: string, details: Record<string, unknown> = {}) { super(`${code}: ${message}`); this.code = code; this.details = details }
}
async function json(response: Response): Promise<unknown> {
  if (response.status === 401) {
    const value = await response.json().catch(() => null)
    const error = value && typeof value.error === 'object' ? value.error : null
    throw new ApiError('AUTH_REQUIRED', typeof error?.message === 'string' ? error.message : '当前浏览器尚未登录或会话已失效，请让当前 agent 重新生成访问链接。', error?.details && typeof error.details === 'object' ? error.details : {})
  }
  let value: unknown
  try { value = await response.json() } catch { throw new ApiError('CONNECTION_ERROR', `本机服务返回无效数据（HTTP ${response.status}）`) }
  if (!response.ok) {
    const record = value as { error?: { code?: string; message?: string; details?: Record<string, unknown> } | string; code?: string; message?: string }
    const error = typeof record.error === 'object' ? record.error : record
    throw new ApiError(error.code ?? 'CONNECTION_ERROR', error.message ?? `本机服务不可用（HTTP ${response.status}）`, 'details' in error ? error.details as Record<string, unknown> : {})
  }
  return value
}
type AccessTarget = { worktree?: string; task?: string; batch?: string }

async function authenticate(input: AccessTarget & { code?: string; s?: string } = {}): Promise<{ authenticated: boolean; target?: AccessTarget }> {
  try {
    const result = await json(await fetch('/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Harness-Web': '1' }, body: JSON.stringify(input) })) as { authenticated: boolean; target?: AccessTarget } | null
    if (result?.authenticated !== true) throw new Error('Invalid sign-in response')
    if (input.s !== undefined && (!result.target || typeof result.target !== 'object' || Array.isArray(result.target) ||
      Object.entries(result.target).some(([name, value]) => !['worktree', 'task', 'batch'].includes(name) || typeof value !== 'string'))) throw new Error('Invalid short-link target')
    return result
  } catch (error) {
    if (error instanceof ApiError && error.code === 'AUTH_REQUIRED') throw error
    throw new ApiError('SIGN_IN_RETRY', '暂时无法完成登录，请重试。')
  }
}
export async function session(): Promise<AccessTarget> {
  const url = new URL(location.href)
  const hash = new URLSearchParams(url.hash.slice(1))
  const code = hash.get('code')
  const short = hash.get('s')
  const target: AccessTarget = {}
  for (const name of ['worktree', 'task', 'batch'] as const) {
    const signed = hash.get(name)
    if (signed) url.searchParams.set(name, signed)
    const value = url.searchParams.get(name)
    if (value) target[name] = value
  }
  const clearCode = () => { url.hash = ''; history.replaceState(null, '', url.pathname + url.search) }
  try {
    const authorization = await authenticate(short !== null ? { s: short, ...(code !== null ? { code } : {}), ...target } : code !== null ? { code, ...target } : {})
    if (short !== null) {
      Object.assign(target, authorization.target)
      for (const name of ['worktree', 'task', 'batch'] as const) {
        if (target[name]) url.searchParams.set(name, target[name]!)
      }
    }
    if (code !== null || short !== null) {
      try { await authenticate() }
      catch (error) {
        if (error instanceof ApiError && error.code === 'AUTH_REQUIRED') throw new ApiError('AUTH_REQUIRED', '登录会话未能保存，请允许此站点使用 Cookie 后重试。', { reason: 'cookie-not-retained' })
        throw error
      }
    }
  } catch (error) {
    if (error instanceof ApiError && error.code === 'AUTH_REQUIRED' && error.details.reason !== 'cookie-not-retained') clearCode()
    throw error
  }
  clearCode()
  return target
}
export const rpc: Rpc = async (operation, options = {}) => {
  const supplied = options.input && typeof options.input === 'object' ? (options.input as { requestId?: string }).requestId : undefined
  const requestId = options.requestId ?? supplied ?? crypto.randomUUID()
  const flags = { ...(options.worktree ? { worktree: options.worktree } : {}), ...options.flags }
  if (options.input !== undefined && !('file' in flags)) Object.assign(flags, { file: '-' })
  const request = { operation, positionals: options.id ? [options.id] : [], flags, requestId, ...(options.input !== undefined ? { input: options.input } : {}) }
  const result = await json(await fetch('/rpc', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Harness-Web': '1' }, body: JSON.stringify(request) })) as Envelope
  if (!result.ok) throw new ApiError(result.error.code, result.error.message, result.error.details)
  return result.data as never
}
export async function view(worktree: string, task?: string, batch?: string, signal?: AbortSignal): Promise<ViewData> {
  const query = new URLSearchParams({ worktree })
  if (task) query.set('task', task)
  if (batch) query.set('batch', batch)
  return await json(await fetch('/view?' + query, { credentials: 'same-origin', signal })) as ViewData
}
