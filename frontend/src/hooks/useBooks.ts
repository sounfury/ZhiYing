/** 书架加载与公开模式读取（由 TanStack Query 缓存）；加载失败时保持只读。 */
import { useCallback } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { listBooks, type BookMeta } from '../api/book'
import { queryKeys } from '../state/queryClient'

const EMPTY_BOOKS: BookMeta[] = []

/**
 * 书籍列表管理。
 * 挂载时自动加载；refreshBooks 供手动刷新（分析完成、上传、删除后调用）。
 * booksLoaded 表示至少成功加载过一次，用来区分「还没加载」和「书架确实为空」。
 */
export function useBooks() {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.books(),
    queryFn: listBooks,
  })

  const refreshBooks = useCallback(async (): Promise<BookMeta[]> => {
    const data = await queryClient.fetchQuery({
      queryKey: queryKeys.books(),
      queryFn: listBooks,
      staleTime: 0,
    })
    return data.books ?? []
  }, [queryClient])

  const books = query.data?.books ?? EMPTY_BOOKS
  const booksLoaded = query.isSuccess
  const publicOnly = query.data?.public_only ?? true
  const booksError = query.error
    ? query.error instanceof Error
      ? query.error.message
      : String(query.error)
    : ''

  return { books, booksLoaded, publicOnly, booksError, refreshBooks }
}
