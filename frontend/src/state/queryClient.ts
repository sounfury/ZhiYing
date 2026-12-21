/** TanStack Query 客户端工厂与统一 Query Key 规范：按会话挂载隔离实例，关闭非幂等自动重试。 */
import { QueryClient } from '@tanstack/react-query'
import type { ChapterFocusParam } from '../chapterQuery'

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // 保留后端 401/404/409 的即时语义，不做静默自动重试
        retry: false,
        refetchOnWindowFocus: false,
        staleTime: 60_000,
        gcTime: 10 * 60_000,
      },
    },
  })
}

export type GraphQueryKeyParams = {
  focus: ChapterFocusParam | undefined
  minAppearance: number
  categoryFilter: string
  typeFilter: string
}

export type UnfilteredGraphKeyParams = {
  focus: ChapterFocusParam | undefined
  minAppearance: number
  revisionId: string | null
}

/** 分层 Query Key：invalidateQueries(queryKeys.bookScope(bookId)) 可一次性失效整本书的所有派生查询。 */
export const queryKeys = {
  books: () => ['books'] as const,
  bookScope: (bookId: string) => ['book', bookId] as const,
  bookDetail: (bookId: string) => ['book', bookId, 'detail'] as const,
  chapters: (bookId: string) => ['book', bookId, 'chapters'] as const,
  graph: (bookId: string, params: GraphQueryKeyParams) => ['book', bookId, 'graph', params] as const,
  unfilteredGraph: (bookId: string, params: UnfilteredGraphKeyParams) =>
    ['book', bookId, 'graph-unfiltered', params] as const,
  relationTypes: (bookId: string, revisionId: string | null) =>
    ['book', bookId, 'relation-types', revisionId] as const,
  cast: (bookId: string) => ['book', bookId, 'cast'] as const,
  ledgersScope: (bookId: string) => ['book', bookId, 'ledger'] as const,
  ledger: (bookId: string, chapterId: number) => ['book', bookId, 'ledger', chapterId] as const,
}
