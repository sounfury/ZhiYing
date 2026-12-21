/** 图谱与只读数据领域编排：章节聚焦约束、TanStack Query 图谱缓存、关系类型、人名册与账本。 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { BookMeta, ChapterBrief } from '../../api/book'
import { chapterShortName, chapterVolumes, findVolume } from '../../chapterNames'
import { useCast } from '../../hooks/useCast'
import { GraphAnalyzingError, useGraphData } from '../../hooks/useGraphData'
import { useChapterLedgers, useLedger } from '../../hooks/useLedger'
import { useRelationTypes } from '../../hooks/useRelationTypes'
import { ALL_BOOK_FOCUS, type ChapterFocusState, type GraphFilters } from '../../types'
import { REUSE_MESSAGE } from '../slices/bookSlice'
import { useAppStore, useAppStoreApi } from '../store'

type GraphDomainDeps = {
  readableBookId: string
  bookDetail: BookMeta | undefined
  effectiveRunning: boolean
  contentChapters: ChapterBrief[]
  chapterLabel: (id: number | undefined) => string
}

export function useGraphDomain({
  readableBookId,
  bookDetail,
  effectiveRunning,
  contentChapters,
  chapterLabel,
}: GraphDomainDeps) {
  const store = useAppStoreApi()
  const chapterFocus = useAppStore((s) => s.chapterFocus)
  const minAppearance = useAppStore((s) => s.minAppearance)
  const categoryFilter = useAppStore((s) => s.categoryFilter)
  const typeFilter = useAppStore((s) => s.typeFilter)
  const genealogyFamilyId = useAppStore((s) => s.genealogyFamilyId)

  const filters: GraphFilters = {
    chapterFocus,
    minAppearance,
    typeFilter,
    categoryFilter,
  }

  // 等待最新书详情落定且当前未在分析中再允许查图，避免刷新页面时触发瞬态 409。
  const canQueryGraph = Boolean(readableBookId && bookDetail && !effectiveRunning)
  const {
    graph: filteredGraph,
    familyGraph,
    graphLoading,
    graphError,
    graphUpdatedAt,
    isPlaceholderData,
  } = useGraphData(readableBookId, filters, canQueryGraph)

  const graph = genealogyFamilyId && familyGraph ? familyGraph : filteredGraph
  const relationTypes = useRelationTypes(readableBookId, graph)

  // 主动修改筛选条件时退出中心视图（跳过首次挂载，避免覆盖 URL ?focus= 深链）
  const filterSignature = JSON.stringify([chapterFocus, minAppearance, categoryFilter, typeFilter])
  const prevFilterSig = useRef(filterSignature)
  useEffect(() => {
    if (prevFilterSig.current !== filterSignature) {
      prevFilterSig.current = filterSignature
      store.getState().setEgoPersonIdRaw(null)
    }
  }, [filterSignature, store])

  // 将当前图谱查询结果（含缓存命中）同步到页面状态提示条
  const bannerKey = `${readableBookId}|${filterSignature}|${graphUpdatedAt}|${graphError ? String(graphError) : ''}`
  const lastBannerKey = useRef('')
  useEffect(() => {
    if (!canQueryGraph || graphLoading || isPlaceholderData) return
    if (bannerKey === lastBannerKey.current) return
    lastBannerKey.current = bannerKey
    const state = store.getState()
    if (graphError) {
      if (graphError instanceof GraphAnalyzingError) {
        state.setBanner('', graphError.message)
      } else {
        state.setBanner(graphError instanceof Error ? graphError.message : String(graphError), '')
      }
      return
    }
    if (!filteredGraph) return
    state.setError('')
    if (state.consumeResetNotice()) {
      state.setMsg('已重置关系筛选以显示完整族谱')
      return
    }
    let rangeLabel = ' · 无章数据'
    if (filteredGraph.chapter_focus) {
      const { from, to, mode } = filteredGraph.chapter_focus
      rangeLabel =
        mode === 'single'
          ? ` · 仅「${chapterLabel(to)}」`
          : ` · 「${chapterLabel(from)}」至「${chapterLabel(to)}」`
    } else if (filteredGraph.chapter_range?.length >= 2) {
      rangeLabel = ' · 全书'
    }
    const msg =
      `图：${filteredGraph.nodes.length} 人 · ${filteredGraph.edges.length} 边` +
      rangeLabel +
      (filteredGraph.filtered_count ? ` · 隐藏路人 ${filteredGraph.filtered_count}` : '')
    state.setMsg((previous) => (previous === REUSE_MESSAGE ? previous : msg))
  }, [canQueryGraph, graphLoading, isPlaceholderData, bannerKey, graphError, filteredGraph, chapterLabel, store])

  /** 切换章节聚焦：单章不在可选范围时回落第一章；区间两端收到最近的正文章节，从「全书」切来时缺省为整本 */
  const setChapterFocus = useCallback(
    (next: ChapterFocusState) => {
      const { setChapterFocusRaw } = store.getState()
      if (next.mode === 'all') {
        setChapterFocusRaw(ALL_BOOK_FOCUS)
        return
      }
      const ids = contentChapters.map((c) => c.chapter_id)
      if (!ids.length) return
      if (next.mode === 'single') {
        const chapter = ids.includes(next.to) ? next.to : ids[0]
        setChapterFocusRaw({ mode: 'single', from: chapter, to: chapter })
        return
      }
      const from = ids.find((id) => id >= next.from) ?? ids[0]
      const to = next.to ? (ids.findLast((id) => id <= next.to) ?? from) : ids[ids.length - 1]
      setChapterFocusRaw({ mode: next.mode === 'volume' ? 'volume' : 'range', from, to: Math.max(from, to) })
    },
    [contentChapters, store],
  )

  useEffect(() => {
    if (!contentChapters.length || chapterFocus.mode === 'all') return
    const ids = contentChapters.map((c) => c.chapter_id)
    const ok =
      chapterFocus.mode === 'single'
        ? ids.includes(chapterFocus.to)
        : ids.some((id) => id >= chapterFocus.from && id <= chapterFocus.to)
    if (!ok) {
      store.getState().setChapterFocusRaw(ALL_BOOK_FOCUS)
      store.getState().setMsg('链接中的章节不存在，已打开全书关系图')
    }
  }, [contentChapters, chapterFocus, store])

  /** 当前范围说明（图例 / 导出提示用），以后端返回的 chapter_focus 为准 */
  const scopeLabel = useMemo(() => {
    const f = graph?.chapter_focus
    if (!f) return '全书'
    // from / to 是章节 id，不是正文序号；显示用正文里的序号与短名
    if (f.mode === 'single') return chapterShortName(contentChapters, f.to)
    const vol = findVolume(chapterVolumes(contentChapters), f.from, f.to)
    if (vol) return vol.title
    const i = contentChapters.findIndex((c) => c.chapter_id >= f.from)
    const j = contentChapters.findLastIndex((c) => c.chapter_id <= f.to)
    if (i < 0 || j < 0) return `「${chapterLabel(f.from)}」至「${chapterLabel(f.to)}」`
    return i === 0 ? `前 ${j + 1} 章` : `第 ${i + 1}–${j + 1} 章`
  }, [graph, chapterLabel, contentChapters])

  // 单章聚焦时取该章结果，详情里显示本章摘要（与章节页签共享 TanStack Query 单章缓存）
  const { ledger: focusLedger, loading: focusLedgerLoading } = useLedger(
    readableBookId,
    chapterFocus.mode === 'single' ? chapterFocus.to : '',
  )

  const { cast, loading: castLoading } = useCast(readableBookId)

  const {
    entries: chapterLedgers,
    request: requestChapterLedger,
    invalidate: invalidateChapterLedgers,
  } = useChapterLedgers(readableBookId)

  const personName = useCallback(
    (personId: string) =>
      graph?.nodes.find((n) => n.person_id === personId)?.name ??
      cast?.persons.find((p) => p.person_id === personId)?.name ??
      personId,
    [graph, cast],
  )

  return {
    chapterFocus,
    setChapterFocus,
    scopeLabel,
    minAppearance,
    categoryFilter,
    typeFilter,
    relationTypes,
    graph,
    familyGraph,
    graphLoading,
    focusLedger,
    focusLedgerLoading,
    cast,
    castLoading,
    chapterLedgers,
    requestChapterLedger,
    invalidateChapterLedgers,
    personName,
  }
}
