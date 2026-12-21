/** 书籍与书架领域编排：以 TanStack Query 管理书架/书详情/章节缓存，处理示例书链接与书目增删改。 */
import { useCallback, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  analysisChapters,
  clearAnalysis,
  deleteBook,
  getBook,
  splitBook,
  uploadBook,
  type BookMeta,
} from '../../api/book'
import { bookLink } from '../../bookLinks'
import { useBooks } from '../../hooks/useBooks'
import { useChapters } from '../../hooks/useChapters'
import { ALL_BOOK_FOCUS, type LogLine } from '../../types'
import { useAuth } from '../../useAuth'
import { queryKeys } from '../queryClient'
import { BOOK_KEY, REUSE_MESSAGE } from '../slices/bookSlice'
import { useAppStore, useAppStoreApi } from '../store'

export function useBookDomain() {
  const store = useAppStoreApi()
  const { books, booksLoaded, publicOnly, booksError, refreshBooks } = useBooks()
  const bookId = useAppStore((s) => s.bookId)
  const initialLink = useAppStore((s) => s.initialLink)

  // 先按当前会话的书架确认归属，再加载记忆或链接中的书。
  const readableBookId = booksLoaded && books.some((book) => book.book_id === bookId) ? bookId : ''

  // 记住当前书，刷新后直接回到它
  useEffect(() => {
    try {
      if (bookId) localStorage.setItem(BOOK_KEY, bookId)
      else localStorage.removeItem(BOOK_KEY)
    } catch {
      /* 无法写 localStorage 时不记忆 */
    }
  }, [bookId])

  // 固定公开链接优先于本机记忆；无链接的新访客直接打开第一本已发布示例。
  useEffect(() => {
    if (!booksLoaded) return
    const { setBookId, setError, patchInitialLink } = store.getState()
    if (initialLink.example) {
      const example = books.find((b) => b.example_slug === initialLink.example)
      setBookId(example?.book_id ?? '')
      if (!example) setError('这本示例书尚未开放或链接已失效')
      patchInitialLink({ example: '', book: example?.book_id ?? initialLink.example })
    } else if (bookId && !books.some((b) => b.book_id === bookId)) {
      setBookId('')
      setError('这本书不存在或尚未开放')
    } else if (!bookId && !initialLink.book) {
      const example = books.find((b) => b.example_slug && b.status === 'analyzed')
      if (example) setBookId(example.book_id)
    }
  }, [bookId, books, booksLoaded, initialLink, store])

  const { contentChapters, chapterLabel } = useChapters(readableBookId, (list) => {
    const allowed = new Set(analysisChapters(list).map((c) => c.chapter_id))
    const prev = store.getState().toChapter
    if (prev !== '' && !allowed.has(prev)) store.getState().setToChapter('')
  })

  // 选中的书详情（含 analysis_progress），由 TanStack Query 按书缓存并在分析完成/清空时失效
  const detailQuery = useQuery({
    queryKey: queryKeys.bookDetail(readableBookId),
    queryFn: () => getBook(readableBookId),
    enabled: Boolean(readableBookId),
  })
  const bookDetail = readableBookId ? detailQuery.data : undefined
  const selectedBook = bookDetail ?? books.find((b) => b.book_id === bookId)

  useEffect(() => {
    document.title = selectedBook?.title ? `${selectedBook.title} · 织影` : '织影 · 人物关系图谱'
  }, [selectedBook])

  return {
    books,
    booksLoaded,
    publicOnly,
    booksError,
    refreshBooks,
    bookId,
    readableBookId,
    bookDetail,
    selectedBook,
    contentChapters,
    chapterLabel,
  }
}

type BookActionsDeps = {
  books: BookMeta[]
  publicOnly: boolean
  bookId: string
  refreshBooks: () => Promise<BookMeta[]>
  disconnectAnalysis: () => void
  pushLog: (kind: LogLine['kind'], text: string) => void
  invalidateChapterLedgers: () => void
}

export function useBookActions(deps: BookActionsDeps) {
  const { books, publicOnly, bookId, refreshBooks, disconnectAnalysis, pushLog, invalidateChapterLedgers } = deps
  const store = useAppStoreApi()
  const queryClient = useQueryClient()
  const { user, openAccount } = useAuth()

  const handleBookChange = useCallback(
    (newBookId: string) => {
      disconnectAnalysis()
      const state = store.getState()
      state.setMsg('')
      state.setInitialLink({
        example: '',
        book: newBookId,
        person: '',
        family: '',
        view: '',
        chapterFocus: ALL_BOOK_FOCUS,
      })
      const book = books.find((b) => b.book_id === newBookId)
      if (book) window.history.replaceState(null, '', bookLink(window.location.href, book, ALL_BOOK_FOCUS, null))
      state.setBookId(newBookId)
      state.resetFiltersForBookChange()
      state.resetViewForBookChange({ resetFactions: true, resetSideTab: true })
    },
    [disconnectAnalysis, books, store],
  )

  const onUpload = useCallback(
    async (file: File | null) => {
      if (!file) return
      if (!user || publicOnly) {
        openAccount('login')
        return
      }
      const state = store.getState()
      state.clearBanner()
      try {
        const res = await uploadBook(file)
        disconnectAnalysis()
        queryClient.removeQueries({ queryKey: queryKeys.bookScope(res.book_id) })
        const message = res.reused
          ? REUSE_MESSAGE
          : res.existing
            ? `已打开「${res.title}」`
            : `已上传「${res.title}」，可以启动分析`
        pushLog('ok', message)
        state.setMsg(message)
        const uploaded = (await refreshBooks()).find((b) => b.book_id === res.book_id)
        if (uploaded) {
          window.history.replaceState(null, '', bookLink(window.location.href, uploaded, ALL_BOOK_FOCUS, null))
        }
        state.setInitialLink({
          example: '',
          book: res.book_id,
          person: '',
          family: '',
          view: '',
          chapterFocus: ALL_BOOK_FOCUS,
        })
        state.setBookId(res.book_id)
        state.resetFiltersForBookChange()
        state.resetViewForBookChange({ resetFactions: false, resetSideTab: false })
      } catch (e) {
        store.getState().setError(e instanceof Error ? e.message : String(e))
      }
    },
    [user, publicOnly, openAccount, pushLog, refreshBooks, disconnectAnalysis, queryClient, store],
  )

  const onDeleteBook = useCallback(
    async (id: string) => {
      if (publicOnly || !books.some((b) => b.book_id === id && !b.example_slug)) return
      const title = books.find((b) => b.book_id === id)?.title ?? ''
      store.getState().clearBanner()
      try {
        await deleteBook(id)
        queryClient.removeQueries({ queryKey: queryKeys.bookScope(id) })
        if (id === bookId) handleBookChange('')
        await refreshBooks()
        store.getState().setMsg(`已删除「${title}」`)
      } catch (e) {
        store.getState().setError(e instanceof Error ? e.message : String(e))
      }
    },
    [publicOnly, books, bookId, handleBookChange, refreshBooks, queryClient, store],
  )

  const onClearAnalysis = useCallback(
    async (id: string, rule?: string) => {
      if (publicOnly || !books.some((b) => b.book_id === id && !b.example_slug)) return
      const title = books.find((b) => b.book_id === id)?.title ?? ''
      const state = store.getState()
      state.clearBanner()
      try {
        if (rule) await splitBook(id, rule)
        else await clearAnalysis(id)
        if (id === bookId) {
          // 进度卡、选中与人物聚焦都属于旧结果；整书查询重置后自动重载为空
          disconnectAnalysis()
          state.resetViewForBookChange({ resetFactions: true, resetSideTab: false })
          invalidateChapterLedgers()
        }
        await queryClient.resetQueries({ queryKey: queryKeys.bookScope(id) })
        await refreshBooks()
        state.setMsg(
          rule ? `已重新切分「${title}」的章节，可以重新分析` : `已清空「${title}」的分析结果，可以重新分析`,
        )
      } catch (e) {
        store.getState().setError(e instanceof Error ? e.message : String(e))
      }
    },
    [publicOnly, books, bookId, disconnectAnalysis, invalidateChapterLedgers, refreshBooks, queryClient, store],
  )

  return { handleBookChange, onUpload, onDeleteBook, onClearAnalysis }
}
