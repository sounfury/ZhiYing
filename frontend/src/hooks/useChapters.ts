/** 章节列表与标题查找（由 TanStack Query 按 bookId 缓存）；TXT 重切分章后通过 invalidateQueries 自动重拉。 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { analysisChapters, listChapters, type ChapterBrief } from '../api/book'
import { chapterShortName } from '../chapterNames'
import { queryKeys } from '../state/queryClient'

const EMPTY_CHAPTERS: ChapterBrief[] = []

/**
 * 章节列表 + 章节标题查找。
 *
 * - bookId 变化时自动加载或命中缓存
 * - onLoaded 在章节列表更新后回调（用于重置越界的截止章选择）
 * - chapterLabel 稳定引用，供其他 hook / 组件使用；正文章用与章节条相同的短名，其余章用原标题
 */
export function useChapters(bookId: string, onLoaded?: (chapters: ChapterBrief[]) => void) {
  const query = useQuery({
    queryKey: queryKeys.chapters(bookId),
    queryFn: () => listChapters(bookId),
    enabled: Boolean(bookId),
  })

  const chapters = bookId ? (query.data ?? EMPTY_CHAPTERS) : EMPTY_CHAPTERS
  const chaptersRef = useRef<ChapterBrief[]>(chapters)
  chaptersRef.current = chapters

  // 用 ref 持有 onLoaded 避免其变化触发重复回调
  const onLoadedRef = useRef(onLoaded)
  onLoadedRef.current = onLoaded

  useEffect(() => {
    if (bookId && query.data) onLoadedRef.current?.(query.data)
  }, [bookId, query.data])

  const chapterLabel = useCallback((chapterId: number | undefined) => {
    if (chapterId == null) return '?'
    const hit = chaptersRef.current.find((c) => c.chapter_id === chapterId)
    if (hit?.include_in_analysis) return chapterShortName(analysisChapters(chaptersRef.current), chapterId)
    if (hit?.title) return hit.title
    return `第 ${chapterId} 段`
  }, [])

  const contentChapters = useMemo(() => analysisChapters(chapters), [chapters])

  return { chapters, contentChapters, chapterLabel }
}
