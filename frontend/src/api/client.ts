/** 后端 HTTP 请求基础设施：部署路径前缀、会话版本作废、CSRF 头、401 通知与错误消息解析。 */

/** 接口地址带上部署前缀（如 pi web 预览挂在 /preview/ 下）；前缀为 / 时原样返回 */
export function apiUrl(path: string): string {
  return import.meta.env.BASE_URL.replace(/\/$/, '') + path
}

let sessionVersion = 0

/** 读取当前会话版本（供 SSE 与导出下载校验会话是否已切换）。 */
export function getApiSessionVersion(): number {
  return sessionVersion
}

/** 身份变化时作废旧响应并立即关闭进度连接。 */
export function resetApiSession(): void {
  sessionVersion += 1
  window.dispatchEvent(new Event('zhiying:session-changed'))
}

export async function readError(res: Response): Promise<string> {
  let detail = res.statusText
  try {
    const body = await res.json()
    detail = body.message || body.detail || body.title || JSON.stringify(body)
    if (['QUOTA_EXCEEDED', 'DAILY_BUDGET_EXHAUSTED', 'FILE_TOO_LARGE'].includes(body.code)) return detail
  } catch {
    /* ignore */
  }
  return `${res.status}: ${detail}`
}

export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const version = sessionVersion
  const headers = new Headers(init?.headers)
  if (!['GET', 'HEAD', 'OPTIONS'].includes((init?.method ?? 'GET').toUpperCase())) {
    headers.set('X-Requested-With', 'XMLHttpRequest')
  }
  const res = await fetch(apiUrl(path), { ...init, headers })
  if (version !== sessionVersion) throw new Error('账号已变化，请重新操作')
  if (res.status === 401 && path !== '/api/auth/login' && path !== '/api/auth/register') {
    window.dispatchEvent(new Event('zhiying:session-expired'))
  }
  return res
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const version = sessionVersion
  const res = await apiFetch(path, init)
  if (!res.ok) throw new Error(await readError(res))
  if (res.status === 204) return undefined as T
  const data = (await res.json()) as T
  if (version !== sessionVersion) throw new Error('账号已变化，请重新操作')
  return data
}

/** 无响应体的请求（204）：只检查状态，失败抛出后端说明。 */
export async function send(path: string, init: RequestInit): Promise<void> {
  const res = await apiFetch(path, init)
  if (!res.ok) throw new Error(await readError(res))
}
