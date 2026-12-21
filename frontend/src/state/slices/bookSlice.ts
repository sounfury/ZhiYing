/** 书籍选择状态切片（纯客户端态）：当前书 ID、URL 深链初始参数与分析截止章；服务端书目由 TanStack Query 管理。 */
import type { StateCreator } from 'zustand/vanilla'
import { readBookLink } from '../../bookLinks'

export const BOOK_KEY = 'zhiying.bookId'
export const REUSE_MESSAGE = '这本书已有分析结果，已直接加载'

export type BookLinkState = ReturnType<typeof readBookLink>

/** 初始选中的书：URL ?book= 优先，其次上次打开的书 */
function initialBookId(link: BookLinkState): string {
  try {
    if (link.example) return ''
    if (link.book) return link.book
    return localStorage.getItem(BOOK_KEY) ?? ''
  } catch {
    return ''
  }
}

export type BookSlice = {
  initialLink: BookLinkState
  bookId: string
  toChapter: number | ''

  setInitialLink: (link: BookLinkState) => void
  patchInitialLink: (patch: Partial<BookLinkState>) => void
  setBookId: (bookId: string) => void
  setToChapter: (v: number | '') => void
}

export const createBookSlice: StateCreator<BookSlice, [], [], BookSlice> = (set) => {
  const link = readBookLink(window.location.search)
  return {
    initialLink: link,
    bookId: initialBookId(link),
    toChapter: '',

    setInitialLink: (initialLink) => set({ initialLink }),
    patchInitialLink: (patch) => set((s) => ({ initialLink: { ...s.initialLink, ...patch } })),
    setBookId: (bookId) => set({ bookId }),
    setToChapter: (toChapter) => set({ toChapter }),
  }
}
