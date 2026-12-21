/** 加载并缓存当前图谱（TanStack Query）：同书翻章/切筛选秒命中缓存，保留未按关系裁剪的图供族谱识别。 */
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getBook } from '../api/book'
import { getGraph, type GraphData } from '../api/graph'
import { queryKeys } from '../state/queryClient'
import { toChapterFocusParam, type GraphFilters } from '../types'

/** 后端返回 409 且最新书态处于分析/发布中时抛出，不进入缓存，由上层展示温和提示。 */
export class GraphAnalyzingError extends Error {
  constructor() {
    super('分析进行中，完成后会自动更新关系图')
    this.name = 'GraphAnalyzingError'
  }
}

export type GraphQueryResult = {
  graph: GraphData
  familyGraph: GraphData | null
}

/**
 * 图谱数据查询。
 * - enabled 由上层按 `bookId && bookDetail && !effectiveRunning` 控制，避免分析中触发瞬态 409
 * - 同书切章节/过滤通过 placeholderData 保留上一张图平滑转场；切到另一本书立即清空
 */
export function useGraphData(bookId: string, filters: GraphFilters, enabled: boolean) {
  const queryClient = useQueryClient()
  const focus = toChapterFocusParam(filters.chapterFocus)
  const categoryFilter = filters.categoryFilter.length ? filters.categoryFilter.join(',') : ''
  const typeFilter = filters.typeFilter.length ? filters.typeFilter.join(',') : ''
  const active = Boolean(bookId) && enabled

  const query = useQuery<GraphQueryResult>({
    queryKey: queryKeys.graph(bookId, {
      focus,
      minAppearance: filters.minAppearance,
      categoryFilter,
      typeFilter,
    }),
    enabled: active,
    placeholderData: (prev) => (prev && prev.graph.book_id === bookId ? prev : undefined),
    queryFn: async () => {
      const scope = { focus, min_appearance: filters.minAppearance }
      let data: GraphData
      try {
        data = await getGraph(bookId, {
          ...scope,
          category_filter: categoryFilter || undefined,
          predicate_filter: typeFilter || undefined,
        })
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        if (message.startsWith('409:')) {
          try {
            const fresh = await getBook(bookId)
            queryClient.setQueryData(queryKeys.bookDetail(bookId), fresh)
            if (fresh.status === 'analyzing' || fresh.status === 'reconciling') {
              throw new GraphAnalyzingError()
            }
          } catch (inner) {
            if (inner instanceof GraphAnalyzingError) throw inner
            // 查书详情失败则回落原始 409 错误
          }
        }
        throw e
      }

      // 关系筛选在后端先于路人过滤执行，无法从筛选后的图还原家族。
      const unfilteredKey = queryKeys.unfilteredGraph(bookId, {
        focus,
        minAppearance: filters.minAppearance,
        revisionId: data.revision_id,
      })
      let full: GraphData | null = data
      if (categoryFilter || typeFilter) {
        full = await queryClient
          .fetchQuery({
            queryKey: unfilteredKey,
            queryFn: () => getGraph(bookId, scope),
            staleTime: 5 * 60_000,
          })
          .catch(() => null)
      } else {
        queryClient.setQueryData(unfilteredKey, data)
      }

      return {
        graph: data,
        familyGraph: full && full.revision_id === data.revision_id ? full : null,
      }
    },
  })

  const current = bookId && query.data?.graph.book_id === bookId ? query.data : undefined
  return {
    graph: current?.graph ?? null,
    familyGraph: current?.familyGraph ?? null,
    graphLoading: active && query.isFetching,
    graphError: active ? query.error : null,
    graphUpdatedAt: query.dataUpdatedAt,
    isPlaceholderData: query.isPlaceholderData,
  }
}
