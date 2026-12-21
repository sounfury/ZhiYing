/** 分析任务与导出领域编排：整书分析启停、失败重试、单章重跑、SSE 自动恢复、整书缓存失效与 JSON/PNG 导出。 */
import { useCallback, useEffect, type RefObject } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { downloadExport, type BookMeta } from '../../api/book'
import { useAnalysis } from '../../hooks/useAnalysis'
import { shortTitle } from '../../labels'
import { toChapterFocusParam, type LogLine } from '../../types'
import type { AppStateValue } from '../appStateContext'
import { queryKeys } from '../queryClient'
import { useAppStore, useAppStoreApi } from '../store'

type AnalysisDomainDeps = {
  bookId: string
  bookDetail: BookMeta | undefined
  selectedBook: BookMeta | undefined
  publicOnly: boolean
  isAdmin: boolean
  chapterLabel: (id: number | undefined) => string
  refreshBooks: () => Promise<BookMeta[]>
  invalidateLedgersRef: RefObject<() => void>
}

export function useAnalysisDomain(deps: AnalysisDomainDeps) {
  const {
    bookId,
    bookDetail,
    selectedBook,
    publicOnly,
    isAdmin,
    chapterLabel,
    refreshBooks,
    invalidateLedgersRef,
  } = deps
  const store = useAppStoreApi()
  const queryClient = useQueryClient()
  const rerunRequestId = useAppStore((s) => s.rerunRequestId)

  const {
    analysis,
    start: startAnalysis,
    stop: stopAnalysis,
    resume: resumeAnalysis,
    dismiss: dismissAnalysis,
    disconnect: disconnectAnalysis,
    isRunning,
    pushLog,
    rerun: rerunAnalysis,
  } = useAnalysis({
    chapterLabel,
    onAnalysisDone: async () => {
      const currentBookId = store.getState().bookId
      invalidateLedgersRef.current()
      await refreshBooks()
      if (currentBookId) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.bookScope(currentBookId) })
      }
    },
    onBanner: (err, m) => {
      store.getState().setBanner(err, m)
    },
  })

  // 重读中的章以任务快照为准（刷新页面、失败重试也能显示）；快照尚未返回时用本地请求的章
  const rerunningChapterId =
    rerunRequestId ??
    (analysis.running && analysis.task?.kind === 'rerun' ? (analysis.task.chapters[0]?.chapter_id ?? null) : null)

  const serverRunning = selectedBook?.status === 'analyzing' || selectedBook?.status === 'reconciling'
  const effectiveRunning = (!selectedBook?.example_slug || isAdmin) && (isRunning || serverRunning)

  // 运行中则接上进度；最近一次失败则展示失败章与原因（PRD §5.9）
  useEffect(() => {
    if (!bookId || !bookDetail || (bookDetail.example_slug && !isAdmin)) return
    if (['analyzing', 'reconciling', 'failed'].includes(bookDetail.status)) {
      void resumeAnalysis(bookId)
    }
  }, [bookId, bookDetail, isAdmin, resumeAnalysis])

  const onAnalyze = useCallback(
    async (opts?: { force?: boolean }) => {
      if (!bookId || publicOnly || (selectedBook?.example_slug && !isAdmin)) return
      await startAnalysis(bookId, store.getState().toChapter, opts?.force ?? false)
    },
    [bookId, publicOnly, selectedBook, isAdmin, startAnalysis, store],
  )

  const onStop = useCallback(async () => {
    if (!bookId || publicOnly || (selectedBook?.example_slug && !isAdmin)) return
    await stopAnalysis(bookId)
  }, [bookId, publicOnly, selectedBook, isAdmin, stopAnalysis])

  /** 失败后的补救：整书分析 = 再次启动（不 force，只补读失败章）；单章重跑 = 再重跑那一章 */
  const onRetryFailed = useCallback(async () => {
    if (!bookId || publicOnly || (selectedBook?.example_slug && !isAdmin)) return
    const task = analysis.task
    if (task?.kind === 'rerun' && task.chapters[0]) {
      await rerunAnalysis(bookId, task.chapters[0].chapter_id)
      return
    }
    await startAnalysis(bookId, store.getState().toChapter, false)
  }, [bookId, publicOnly, selectedBook, isAdmin, analysis.task, rerunAnalysis, startAnalysis, store])

  /** 单章重跑：进度与提示走分析任务（useAnalysis），完成后由 onAnalysisDone 统一失效书籍查询缓存 */
  const onRerunChapter = useCallback(
    async (chapterId: number) => {
      if (!bookId || publicOnly || (selectedBook?.example_slug && !isAdmin) || rerunningChapterId != null) return
      store.getState().setRerunRequestId(chapterId)
      try {
        await rerunAnalysis(bookId, chapterId)
      } finally {
        store.getState().setRerunRequestId(null)
      }
    },
    [bookId, publicOnly, selectedBook, isAdmin, rerunningChapterId, rerunAnalysis, store],
  )

  return {
    analysis,
    effectiveRunning,
    rerunningChapterId,
    disconnectAnalysis,
    pushLog,
    onAnalyze,
    onStop,
    onRetryFailed,
    onDismissAnalysis: dismissAnalysis,
    onRerunChapter,
  }
}

type ExportActionsDeps = {
  bookId: string
  selectedBook: BookMeta | undefined
  scopeLabel: string
  pushLog: (kind: LogLine['kind'], text: string) => void
}

export function useExportActions({ bookId, selectedBook, scopeLabel, pushLog }: ExportActionsDeps) {
  const store = useAppStoreApi()

  const onExport = useCallback(async () => {
    if (!bookId) return
    const state = store.getState()
    state.setExporting(true)
    state.setError('')
    try {
      const filename = await downloadExport(bookId, toChapterFocusParam(state.chapterFocus) ?? null)
      store.getState().setMsg(`已导出 ${filename}（范围：${scopeLabel}）`)
      pushLog('ok', `导出 ${filename}（范围：${scopeLabel}）`)
    } catch (e) {
      store.getState().setError(e instanceof Error ? e.message : String(e))
    } finally {
      store.getState().setExporting(false)
    }
  }, [bookId, scopeLabel, pushLog, store])

  const onExportPng = useCallback<AppStateValue['onExportPng']>(
    async (render) => {
      if (!selectedBook) return
      const state = store.getState()
      state.setExportingPng(true)
      state.setError('')
      // 服务端筛选不在场景里，写进图片的范围说明，免得别人看图以为是全部关系
      const notes: string[] = []
      if (state.categoryFilter.length || state.typeFilter.length) notes.push('已按关系类型筛选')
      if (state.minAppearance !== 2) notes.push(`只含出场 ≥ ${state.minAppearance} 章的人物`)
      try {
        const res = await render({ bookTitle: shortTitle(selectedBook.title), notes })
        const blurry = res.scale < 2 ? '；图较大，已降低清晰度，可筛选势力或进入中心视图后再导出' : ''
        store.getState().setMsg(`已导出 ${res.filename}（${res.width}×${res.height}${blurry}）`)
        pushLog('ok', `导出图片 ${res.filename}（${res.width}×${res.height}）`)
      } catch (e) {
        store.getState().setError(e instanceof Error ? e.message : String(e))
      } finally {
        store.getState().setExportingPng(false)
      }
    },
    [selectedBook, pushLog, store],
  )

  return { onExport, onExportPng }
}
