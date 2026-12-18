/** 加载当前图谱，并保留同一版本和章节范围内未按关系裁剪的图供族谱识别。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getGraph, type GraphData } from '../api'
import { toChapterFocusParam, type GraphFilters } from '../types'

/**
 * 图谱数据加载。
 *
 * - loadGraph 只管数据 state（graph / graphLoading）
 * - 返回 { error, msg } 供 App.tsx 设置 banner
 * - 不自动触发；由 App.tsx 用 useEffect 串联 bookId / filter 变化
 */
export function useGraphData(
  bookId: string,
  filters: GraphFilters,
  chapterLabel: (id: number | undefined) => string,
) {
  const [graph, setGraph] = useState<GraphData | null>(null)
  const [graphLoading, setGraphLoading] = useState(false)
  const [familyGraph, setFamilyGraph] = useState<GraphData | null>(null)
  const unfiltered = useRef<{ key: string; data: GraphData } | null>(null)
  const requestSeq = useRef(0)

  useEffect(() => {
    requestSeq.current += 1
    setGraph(null)
    setFamilyGraph(null)
    unfiltered.current = null
    setGraphLoading(false)
  }, [bookId])

  const { mode: focusMode, from: focusFrom, to: focusTo } = filters.chapterFocus
  const loadGraph = useCallback(
    async (): Promise<{ error: string; msg: string }> => {
      if (!bookId) return { error: '', msg: '' }
      const seq = ++requestSeq.current
      setGraphLoading(true)

      try {
        const scope = {
          focus: toChapterFocusParam({ mode: focusMode, from: focusFrom, to: focusTo }),
          min_appearance: filters.minAppearance,
        }
        const data = await getGraph(bookId, {
          ...scope,
          category_filter: filters.categoryFilter.length ? filters.categoryFilter.join(',') : undefined,
          predicate_filter: filters.typeFilter.length
            ? filters.typeFilter.join(',')
            : undefined,
        })
        if (seq !== requestSeq.current) return { error: '', msg: '' }
        // 关系筛选在后端先于路人过滤执行，无法从筛选后的图还原家族。
        const key = JSON.stringify([bookId, scope, data.revision_id])
        const filtered = filters.typeFilter.length || filters.categoryFilter.length
        let full: GraphData | null = data
        if (filtered) {
          const cached = unfiltered.current
          full = cached?.key === key ? cached.data : await getGraph(bookId, scope).catch(() => null)
          if (seq !== requestSeq.current) return { error: '', msg: '' }
        }
        if (full && full.revision_id === data.revision_id) {
          unfiltered.current = { key, data: full }
          setFamilyGraph(full)
        } else {
          setFamilyGraph(null)
        }
        setGraph(data)

        let rangeLabel = ' · 无章数据'
        if (data.chapter_focus) {
          const { from, to, mode } = data.chapter_focus
          rangeLabel =
            mode === 'single'
              ? ` · 仅「${chapterLabel(to)}」`
              : ` · 「${chapterLabel(from)}」至「${chapterLabel(to)}」`
        } else if (data.chapter_range?.length >= 2) {
          rangeLabel = ' · 全书'
        }

        const msg =
          `图：${data.nodes.length} 人 · ${data.edges.length} 边` +
          rangeLabel +
          (data.filtered_count ? ` · 隐藏路人 ${data.filtered_count}` : '')

        return { error: '', msg }
      } catch (e) {
        if (seq !== requestSeq.current) return { error: '', msg: '' }
        setGraph(null)
        setFamilyGraph(null)
        return { error: e instanceof Error ? e.message : String(e), msg: '' }
      } finally {
        if (seq === requestSeq.current) setGraphLoading(false)
      }
    },
    [
      bookId,
      focusMode,
      focusFrom,
      focusTo,
      filters.minAppearance,
      filters.typeFilter,
      filters.categoryFilter,
      chapterLabel,
    ],
  )

  return { graph, familyGraph, graphLoading, loadGraph }
}
