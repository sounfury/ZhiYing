/** 分析任务与进度业务接口：整书分析启动/停止、任务快照、单章重跑与 SSE 进度订阅。 */
import { apiUrl, getApiSessionVersion, request } from './client'

export type AnalyzeStartResult = {
  status: string
  mode?: string
  total_chapters: number
  task_id?: string
}

/** 任务中的一章；chapter_id 为阅读序号（与 ChapterBrief.chapter_id 一致） */
export type AnalysisTaskChapter = {
  chapter_id: number
  title: string
  /** pending / running / done / partial（完成但有警告）/ failed / cancelled */
  status: string
  /** 沿用了已存的有效抽取，没有重新调用模型 */
  reused: boolean
  /** 长章分段：已读完段数 / 总段数（同章各段串行） */
  units_done: number
  units_total: number
  last_error: string
  warnings: string[]
}

/** 分析阶段：读章 → 后处理 → 团体归纳 → 发布（finished 为已结束；idle 为从未分析） */
export type AnalysisPhase =
  | 'idle'
  | 'preparing'
  | 'reading'
  | 'post_processing'
  | 'inducing_affiliations'
  | 'publishing'
  | 'finished'

/** GET /analysis/task：运行中为实时快照，否则为最近一次任务；从未分析过只有 active / status=idle / phase / chapters */
export type AnalysisTaskSnapshot = {
  task_id?: string
  /** full 整书分析 / rerun 单章重跑 */
  kind?: 'full' | 'rerun'
  active: boolean
  /** running / completed（已发布）/ failed（未发布）/ cancelled（未发布）/ idle */
  status: string
  phase: AnalysisPhase | string
  total_chapters?: number
  started_at?: string
  finished_at?: string | null
  revision_id?: string | null
  /** 终态说明，如「已发布：人物 81，关系记录 109」或失败原因与建议 */
  message?: string
  chapters: AnalysisTaskChapter[]
  success_count?: number
  failure_count?: number
  running_count?: number
  queued_count?: number
  llm_requests?: number
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
}

/** SSE progress：章级变化带该章字段，阶段切换只有 phase、计数与累计用量 */
export type ProgressEvent = {
  chapter_id?: number
  status?: string
  error?: string
  units_done?: number
  units_total?: number
  done?: number
  total?: number
  phase?: string
  success_count?: number
  failure_count?: number
  running_count?: number
  queued_count?: number
  llm_requests?: number
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  /** 本章新登场人物名（仅章读完的实时事件，至多 5 个） */
  new_persons?: string[]
}

/** SSE done：任务终态（status 为 analyzed / failed / cancelled / idle）；published 表示本次是否发布了新结果 */
export type DoneEvent = {
  task_id?: string
  status: string
  phase?: string
  stopped?: boolean
  published?: boolean
  revision_id?: string | null
  message?: string
  chapters_done: number
  chapters_failed: number
  chapters_done_ids?: number[]
  chapters_failed_ids?: number[]
  chapters_partial_ids?: number[]
  errors?: { chapter_id: number; error: string }[]
  total?: number
  llm_requests?: number
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
}

/**
 * 启动整书分析。默认沿用仍有效的章节结果（对失败的分析再次启动即「只补读失败章」）；
 * force=true 时忽略已存结果、全部重读。
 */
export function startAnalysis(
  bookId: string,
  toChapter?: number,
  force = false,
): Promise<AnalyzeStartResult> {
  const params = new URLSearchParams()
  if (toChapter != null) params.set('to_chapter', String(toChapter))
  if (force) params.set('force', 'true')
  const qs = params.toString()
  return request<AnalyzeStartResult>(`/api/books/${bookId}/analyze${qs ? `?${qs}` : ''}`, {
    method: 'POST',
  })
}

export function getAnalysisTask(bookId: string): Promise<AnalysisTaskSnapshot> {
  return request<AnalysisTaskSnapshot>(`/api/books/${bookId}/analysis/task`)
}

export async function stopAnalysis(bookId: string): Promise<{ status: string }> {
  return request(`/api/books/${bookId}/analyze/stop`, { method: 'POST' })
}

/** 单章重跑（异步，返回 202 与任务 ID）；进度与终态走同一条 SSE，由 useAnalysis 订阅。 */
export function startRerun(bookId: string, chapterId: number): Promise<AnalyzeStartResult> {
  return request<AnalyzeStartResult>(`/api/books/${bookId}/chapters/${chapterId}/rerun`, { method: 'POST' })
}

/**
 * 订阅分析进度 SSE，返回关闭函数。服务端先回放本任务的历史事件再转实时；
 * 断线时 EventSource 自动重连并带 Last-Event-ID，只补发更新的事件；收到 done 后自动关闭。
 */
export function subscribeAnalysisProgress(
  bookId: string,
  handlers: {
    onProgress?: (data: ProgressEvent) => void
    onDone?: (data: DoneEvent) => void
    /** fatal=true 表示连接已彻底断开、不会再重连，需提示用户刷新页面 */
    onError?: (message: string, fatal?: boolean) => void
  },
): () => void {
  const es = new EventSource(apiUrl(`/api/books/${bookId}/progress`))
  const version = getApiSessionVersion()
  let closed = false

  const close = () => {
    if (closed) return
    closed = true
    es.close()
    window.removeEventListener('zhiying:session-changed', close)
  }
  window.addEventListener('zhiying:session-changed', close)

  es.addEventListener('progress', (ev) => {
    try {
      const data = JSON.parse((ev as MessageEvent).data) as ProgressEvent
      handlers.onProgress?.(data)
    } catch (e) {
      handlers.onError?.(e instanceof Error ? e.message : String(e))
    }
  })

  es.addEventListener('done', (ev) => {
    try {
      const data = JSON.parse((ev as MessageEvent).data) as DoneEvent
      handlers.onDone?.(data)
    } catch (e) {
      handlers.onError?.(e instanceof Error ? e.message : String(e))
    } finally {
      close()
    }
  })

  let warned = false
  es.onerror = () => {
    if (closed) return
    // EventSource 不提供 HTTP 状态，断线后核对 cookie 会话。
    void request<{ user: unknown | null }>('/api/auth/me')
      .then(({ user }) => {
        if (version === getApiSessionVersion() && !user) {
          window.dispatchEvent(new Event('zhiying:session-expired'))
        }
      })
      .catch(() => {})
    if (es.readyState === EventSource.CLOSED) {
      // 服务端拒绝（如 404）时浏览器不再重连
      close()
      handlers.onError?.('进度连接已断开，请刷新页面恢复进度显示', true)
      return
    }
    // 其余情况浏览器会自动重连，只提示一次
    if (!warned) handlers.onError?.('进度连接中断，正在重连…')
    warned = true
  }

  return close
}
