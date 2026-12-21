/** 书籍与章节业务接口：书架、书籍详情、章节列表、上传/删除/清空、TXT 分章方案、配额与整书 JSON 导出。 */
import { chapterFocusParams, type ChapterFocusParam } from '../chapterQuery'
import { apiFetch, getApiSessionVersion, readError, request, send } from './client'

export type TokenUsage = {
  input_tokens: number
  output_tokens: number
  total_tokens: number
  llm_requests: number
}

export type BookMeta = {
  book_id: string
  /** 固定公开链接名称；有值的书只提供浏览操作。 */
  example_slug?: string | null
  title: string
  author: string
  total_chapters: number
  status: string
  analysis_progress?: {
    chapters_done: number[]
    chapters_failed?: number[]
    chapters_partial?: number[]
    chapters_pending?: number[]
    reconcile_done: boolean
  }
  /** 全书字数（含导读等非正文） */
  total_words?: number
  /** 参与分析的正文章数 */
  analysis_chapter_count?: number
  /** 本书累计模型用量（整书分析与单章重跑合计） */
  token_usage?: TokenUsage
  /** TXT 的分章方案 id（length 为按长度分段）；EPUB 为 null */
  split_rule?: string | null
}

export type PersonalUsage = {
  books: { used: number; limit: number }
  chars: { used: number; limit: number }
}

export type ChapterBrief = {
  chapter_id: number
  title: string
  order: number
  word_count: number
  include_in_analysis: boolean
  volume?: string | null
}

/** 一种 TXT 分章方案的试切结果 */
export type SplitPreview = {
  id: string
  name: string
  example: string
  chapter_count: number
  beginning: string[]
  middle: string[]
  end: string[]
  current: boolean
}

export function listBooks(): Promise<{ books: BookMeta[]; public_only: boolean }> {
  return request('/api/books')
}

export function getUsage(): Promise<PersonalUsage> {
  return request('/api/me/usage')
}

export function getBook(bookId: string): Promise<BookMeta> {
  return request<BookMeta>(`/api/books/${bookId}`)
}

/** Chapters with real book content intended for analysis (导读/年表等会标 false). */
export async function listChapters(bookId: string): Promise<ChapterBrief[]> {
  const data = await request<{ chapters: ChapterBrief[] }>(`/api/books/${bookId}/chapters`)
  return data.chapters ?? []
}

export function analysisChapters(chapters: ChapterBrief[]): ChapterBrief[] {
  return chapters
    .filter((c) => c.include_in_analysis)
    .sort((a, b) => a.order - b.order)
}

export async function uploadBook(
  file: File,
): Promise<{ book_id: string; title: string; existing: boolean; reused: boolean }> {
  const form = new FormData()
  form.append('file', file)
  return request('/api/books/upload', { method: 'POST', body: form })
}

/** 删除书及其全部数据（PRD §5.10）；分析中会被拒绝（409）。 */
export function deleteBook(bookId: string): Promise<void> {
  return send(`/api/books/${bookId}`, { method: 'DELETE' })
}

/** 清空书的分析结果，书与章节保留、回到未分析（PRD §5.10）；分析中会被拒绝（409）。 */
export function clearAnalysis(bookId: string): Promise<void> {
  return send(`/api/books/${bookId}/analysis`, { method: 'DELETE' })
}

export async function getSplitPreview(bookId: string): Promise<SplitPreview[]> {
  return (await request<{ rules: SplitPreview[] }>(`/api/books/${bookId}/split-preview`)).rules
}

/** 改选 TXT 分章方案：重新切章并清空分析；分析中会被拒绝（409）。 */
export function splitBook(bookId: string, rule: string): Promise<void> {
  return send(`/api/books/${bookId}/split`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rule }),
  })
}

/**
 * GET /export → JSON bundle (meta / cast / factions / overrides / graph / ledgers).
 * Triggers a browser download using Content-Disposition when present.
 */
export async function downloadExport(bookId: string, focus?: ChapterFocusParam | null): Promise<string> {
  const qs = focus ? `?${new URLSearchParams(chapterFocusParams(focus))}` : ''
  const version = getApiSessionVersion()
  const res = await apiFetch(`/api/books/${bookId}/export${qs}`)
  if (!res.ok) throw new Error(await readError(res))
  const blob = await res.blob()
  if (version !== getApiSessionVersion()) throw new Error('账号已变化，请重新操作')
  const cd = res.headers.get('Content-Disposition') ?? ''
  const match = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(cd)
  const filename = decodeURIComponent(match?.[1]?.replace(/"/g, '') ?? `zhiying-${bookId}.json`)
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
  return filename
}
