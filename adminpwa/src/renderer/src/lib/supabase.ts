import { createClient } from '@supabase/supabase-js'
import { authStorage, authStorageKey } from './auth-storage'
import { securityFetch } from './security-request'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string

// Capture the recovery intent before Supabase consumes the URL hash. The query
// flag survives page reloads; sessionStorage also keeps the state during HMR.
const recoveryStorageKey = 'an-khang-password-recovery'
const recoveryHashDetected =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.hash.replace(/^#/, '')).get('type') === 'recovery'
const recoveryQueryDetected =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('password-recovery') === '1'

if (recoveryHashDetected || recoveryQueryDetected) {
  window.sessionStorage.setItem(recoveryStorageKey, '1')
}

const openedFromPasswordRecoveryLink =
  typeof window !== 'undefined' &&
  (recoveryHashDetected ||
    recoveryQueryDetected ||
    window.sessionStorage.getItem(recoveryStorageKey) === '1')

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error('Thiếu biến môi trường Supabase.')
}

// ---------------------------------------------------------------------------
// Write step-up. Every management write is guarded server-side by
// security_management_access_allowed(true): a trusted-device session (or one
// whose Authenticator check is older than the recent window) must re-confirm
// the password within the last 5 minutes. Instead of each form handling this,
// every write that leaves the app passes through here: we ask the server
// whether the session may write, open the password dialog when it may not,
// and only then send the write. Writes the server still rejects with a step-up
// request are retried once after a confirmation, so no form ever surfaces the raw step-up error.
type PasswordStepUpHandler = (title: string) => Promise<void>
let passwordStepUpHandler: PasswordStepUpHandler | null = null
// The clearance belongs to one access token: signing out or switching account
// (a different Authorization header) never reuses another session's clearance.
let writeReadyUntil = 0
let writeReadyToken = ''
let writeReadiness: Promise<void> | null = null
const stepUpTitle = 'Xác nhận mật khẩu để lưu thay đổi'
const stepUpCancelled = 'Đã hủy xác nhận mật khẩu. Thay đổi chưa được lưu.'

/** Registered by the app shell; returns an unregister function. */
export function setPasswordStepUpHandler(handler: PasswordStepUpHandler): () => void {
  passwordStepUpHandler = handler
  return () => { if (passwordStepUpHandler === handler) passwordStepUpHandler = null }
}

const writeMethod = (method?: string) => !!method && !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())

/** Table writes and storage changes: checked before they are sent. */
const proactiveWrite = (url: string, method?: string): boolean => {
  if (!writeMethod(method)) return false
  if (url.includes('/rest/v1/')) return !url.includes('/rest/v1/rpc/')
  if (url.includes('/storage/v1/object/')) return !/\/storage\/v1\/object\/(sign|list|info|public|authenticated)\//.test(url)
  return false
}

/** RPCs may be reads, so they are only retried when the server asks for step-up. */
const reactiveWrite = (url: string, method?: string): boolean =>
  writeMethod(method) && url.includes('/rest/v1/rpc/') && !url.includes('/rpc/security_') && !url.includes('/rpc/resolve_login_email')

/** null when the check itself could not run (offline, timeout): the write then goes ahead and fails on its own. */
async function sessionMayWrite(headers: Headers, sensitive: boolean): Promise<boolean | null> {
  const probe = new Headers({ Accept: 'application/json' })
  for (const name of ['apikey', 'authorization']) { const value = headers.get(name); if (value) probe.set(name, value) }
  try {
    // Must be GET: the db-pre-request hook (security_management_pre_request)
    // treats every POST as a write and would reject this very check with the
    // step-up error, hiding the fact that a password would unlock the session.
    const response = await fetch(`${supabaseUrl}/rest/v1/rpc/security_management_access_allowed?p_sensitive=${sensitive}`, {
      method: 'GET', headers: probe, cache: 'no-store'
    })
    if (!response.ok) return false
    return (await response.json()) === true
  } catch {
    return null
  }
}

/** Rejects only when the user cancels the password dialog. */
function ensureWriteReady(headers: Headers, force = false): Promise<void> {
  const token = headers.get('authorization') ?? ''
  if (!force && token === writeReadyToken && Date.now() < writeReadyUntil) return Promise.resolve()
  if (writeReadiness) return writeReadiness
  const clear = (ms: number) => { writeReadyToken = token; writeReadyUntil = Date.now() + ms }
  writeReadiness = (async () => {
    try {
      if (!force) {
        const allowed = await sessionMayWrite(headers, true)
        if (allowed !== false) { if (allowed) clear(2_000); return }
      }
      // Not a valid management session at all: a password will not help, so let
      // the write fail with its own message.
      if ((await sessionMayWrite(headers, false)) !== true || !passwordStepUpHandler) return
      await passwordStepUpHandler(stepUpTitle)
      // Trust the confirmation only once the server agrees (it is bound to this
      // session's network and browser); the server accepts it for 5 minutes.
      if ((await sessionMayWrite(headers, true)) === true) clear(4 * 60_000)
    } finally {
      writeReadiness = null
    }
  })()
  return writeReadiness
}

/** 'mfa' when the server explicitly asked this session to step up. */
const stepUpDenied = async (response: Response): Promise<'mfa' | null> => {
  if (response.status !== 401 && response.status !== 403) return null
  const text = await response.clone().text().catch(() => '')
  return text.includes('Management MFA/session verification required') ? 'mfa' : null
}

const cancelledResponse = () => new Response(JSON.stringify({ code: '42501', message: stepUpCancelled, details: null, hint: null }), {
  status: 403, headers: { 'Content-Type': 'application/json' }
})

async function managementFetch(input: RequestInfo | URL, options?: RequestInit): Promise<Response> {
  const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  const method = options?.method ?? (input instanceof Request ? input.method : 'GET')
  const proactive = proactiveWrite(url, method)
  if (!proactive && !reactiveWrite(url, method)) return fetch(input, options)
  const headers = new Headers(options?.headers ?? (input instanceof Request ? input.headers : undefined))
  try {
    if (proactive) await ensureWriteReady(headers)
  } catch {
    return cancelledResponse()
  }
  const response = await fetch(input, options)
  // Table writes were cleared just before sending, so an RLS refusal there is a
  // real permission denial; only an explicit step-up request is retried.
  if ((await stepUpDenied(response)) !== 'mfa') return response
  try {
    writeReadyUntil = 0
    await ensureWriteReady(headers, true)
  } catch {
    return cancelledResponse()
  }
  return fetch(input, options)
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  db: { schema: import.meta.env.VITE_CONTRACT_DB_SCHEMA || 'public' },
  auth: { storage: authStorage, storageKey: authStorageKey, persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  global: {
    fetch: (input, options) => {
      const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const securityRequest = url.includes('/auth/v1/') || url.includes('/rpc/resolve_login_email') || url.includes('/rpc/security_mfa_readiness') || url.includes('/rpc/management_user_directory') || (url.includes('/rest/v1/users?') && (!options?.method || options.method === 'GET'))
      return securityRequest ? securityFetch(input, options) : managementFetch(input, options)
    }
  }
})

export const isPasswordRecoveryRedirect = (): boolean => openedFromPasswordRecoveryLink

export const clearPasswordRecoveryRedirect = (): void => {
  window.sessionStorage.removeItem(recoveryStorageKey)
}

const securityStepUpMessage = 'Phiên bảo mật cần xác nhận lại. Vui lòng thử thao tác và nhập mật khẩu hiện tại; nếu phiên đã hết hạn, hãy đăng nhập lại.'

/** True when the server rejected a write until the session re-confirms the password. */
export const isSecurityStepUpError = (error: unknown): boolean =>
  error instanceof Error && (error.message === securityStepUpMessage || error.message.includes('Management MFA/session verification required'))

/**
 * Run a management write; if the server asks for a fresh password confirmation,
 * open the confirmation dialog and retry the write once.
 */
export async function withPasswordStepUp<T>(requirePassword: (title: string) => Promise<void>, title: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!isSecurityStepUpError(error)) throw error
    await requirePassword(title)
    return run()
  }
}

export async function safeQuery<T>(
  queryFn: () => PromiseLike<{ data: T | null; error: any }>
): Promise<T> {
  try {
    const { data, error } = await queryFn()
    if (error) {
      const errorMessage = String(error.message || '')
      if (errorMessage.includes('Management MFA/session verification required')) {
        throw new Error(securityStepUpMessage)
      }
      const missingTableMatch = errorMessage.match(/Could not find the table '([^']+)'/i)
      const missingTable = missingTableMatch?.[1]

      if (error.code === 'PGRST205' || missingTable) {
        if (missingTable === 'public.users') {
          throw new Error(
            'Thiếu bảng public.users trên Supabase. Hãy chạy schema auth/profile trước khi dùng tab Tài khoản hoặc đăng nhập.'
          )
        }
        if (missingTable) {
          throw new Error(
            `Thiếu bảng ${missingTable} trên Supabase. Hãy tạo bảng này rồi tải lại ứng dụng.`
          )
        }
        throw new Error('Thiếu bảng dữ liệu trên Supabase. Hãy kiểm tra lại schema đã chạy đầy đủ chưa.')
      }

      throw new Error(errorMessage)
    }

    if (data === null) return [] as unknown as T
    return data
  } catch (err) {
    if (!navigator.onLine) {
      throw new Error('Mất kết nối internet. Kiểm tra mạng và thử lại.')
    }
    throw err
  }
}
