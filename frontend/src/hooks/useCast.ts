/** 人名册（只读，由 TanStack Query 缓存）：随 bookId 加载，分析完成或重跑后随书籍域失效自动刷新（PRD §5.8）。 */
import { useCallback } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getCast } from '../api/graph'
import { queryKeys } from '../state/queryClient'

export function useCast(bookId: string) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.cast(bookId),
    queryFn: () => getCast(bookId),
    enabled: Boolean(bookId),
  })

  const refresh = useCallback(async () => {
    if (!bookId) return
    await queryClient.invalidateQueries({ queryKey: queryKeys.cast(bookId) })
  }, [bookId, queryClient])

  return {
    cast: bookId ? (query.data ?? null) : null,
    loading: Boolean(bookId) && query.isFetching,
    refresh,
  }
}
