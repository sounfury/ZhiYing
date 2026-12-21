/**
 * 章节分析结果（账本）的读取（与 TanStack Query 共享单章缓存）：
 * - useLedger：单章（章节聚焦时人物卡用），chapterId 为空不请求；404 记为 missing。
 * - useChapterLedgers：章节页签的按需队列（最多两路并发，通过 queryClient.fetchQuery 复用单章缓存），书或结果变化时失效。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getChapterLedger, type ChapterLedger } from '../api/ledger'
import { queryKeys } from '../state/queryClient'

export function useLedger(bookId: string, chapterId: number | '') {
  const queryClient = useQueryClient()
  const enabled = Boolean(bookId && chapterId !== '')
  const numericChapter = chapterId === '' ? -1 : chapterId
  const query = useQuery({
    queryKey: queryKeys.ledger(bookId, numericChapter),
    queryFn: () => getChapterLedger(bookId, numericChapter),
    enabled,
    staleTime: 5 * 60_000,
  })

  const refresh = useCallback(async () => {
    if (!enabled) return
    await queryClient.invalidateQueries({ queryKey: queryKeys.ledger(bookId, numericChapter) })
  }, [bookId, enabled, numericChapter, queryClient])

  const errMsg = query.error ? (query.error instanceof Error ? query.error.message : String(query.error)) : ''
  const missing = enabled && errMsg.startsWith('404')
  const error = enabled && !missing ? errMsg : ''

  return {
    ledger: enabled ? (query.data ?? null) : null,
    loading: enabled && query.isFetching,
    missing,
    error,
    refresh,
  }
}

export type LedgerEntry =
  | { status: 'loading' }
  | { status: 'ok'; ledger: ChapterLedger }
  | { status: 'missing' }
  | { status: 'error'; error: string }

const MAX_CONCURRENT = 2

export function useChapterLedgers(bookId: string) {
  const queryClient = useQueryClient()
  const [entries, setEntries] = useState<Record<number, LedgerEntry>>({})
  // 已排队或已取过的章节；与 generation 一起保证失效后的旧请求不回写
  const known = useRef(new Set<number>())
  const queue = useRef<number[]>([])
  const active = useRef(0)
  const generation = useRef(0)
  const bookRef = useRef(bookId)

  const invalidate = useCallback(() => {
    generation.current += 1
    known.current = new Set()
    queue.current = []
    active.current = 0
    setEntries({})
    if (bookRef.current) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.ledgersScope(bookRef.current) })
    }
  }, [queryClient])

  useEffect(() => {
    bookRef.current = bookId
    generation.current += 1
    known.current = new Set()
    queue.current = []
    active.current = 0
    setEntries({})
    return () => {
      generation.current += 1
      bookRef.current = ''
      queue.current = []
    }
  }, [bookId])

  const pump = useCallback(() => {
    while (active.current < MAX_CONCURRENT && queue.current.length) {
      const chapterId = queue.current.shift()!
      const gen = generation.current
      const book = bookRef.current
      active.current += 1
      queryClient
        .fetchQuery({
          queryKey: queryKeys.ledger(book, chapterId),
          queryFn: () => getChapterLedger(book, chapterId),
          staleTime: 5 * 60_000,
        })
        .then((ledger): LedgerEntry => ({ status: 'ok', ledger }))
        .catch((e): LedgerEntry => {
          const message = e instanceof Error ? e.message : String(e)
          return message.startsWith('404') ? { status: 'missing' } : { status: 'error', error: message }
        })
        .then((entry) => {
          if (gen !== generation.current) return
          setEntries((prev) => ({ ...prev, [chapterId]: entry }))
          active.current -= 1
          pump()
        })
    }
  }, [queryClient])

  /** 请求某章结果；已取过或在排队的忽略 */
  const request = useCallback(
    (chapterId: number) => {
      if (!bookRef.current || known.current.has(chapterId)) return
      known.current.add(chapterId)
      queue.current.push(chapterId)
      setEntries((prev) => ({ ...prev, [chapterId]: { status: 'loading' } }))
      pump()
    },
    [pump],
  )

  return { entries, request, invalidate }
}
