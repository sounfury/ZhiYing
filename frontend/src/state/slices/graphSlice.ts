/** 图谱筛选条件状态切片（纯客户端态）：章节聚焦、路人阈值与关系过滤；图数据由 TanStack Query 缓存。 */
import type { StateCreator } from 'zustand/vanilla'
import { readBookLink } from '../../bookLinks'
import { ALL_BOOK_FOCUS, type ChapterFocusState } from '../../types'

export type GraphSlice = {
  chapterFocus: ChapterFocusState
  minAppearance: number
  categoryFilter: string[]
  typeFilter: string[]

  setChapterFocusRaw: (focus: ChapterFocusState) => void
  setMinAppearance: (v: number) => void
  setCategoryFilter: (categories: string[]) => void
  setTypeFilter: (types: string[]) => void
  resetFiltersForBookChange: () => void
}

export const createGraphSlice: StateCreator<GraphSlice, [], [], GraphSlice> = (set) => {
  const link = readBookLink(window.location.search)
  return {
    chapterFocus: link.chapterFocus,
    // 人物宣传链接可直接定位到默认被路人过滤隐藏的人物。
    minAppearance: link.person ? 0 : 2,
    categoryFilter: [],
    typeFilter: [],

    setChapterFocusRaw: (chapterFocus) => set({ chapterFocus }),
    setMinAppearance: (minAppearance) => set({ minAppearance }),
    setCategoryFilter: (categoryFilter) => set({ categoryFilter }),
    setTypeFilter: (typeFilter) => set({ typeFilter }),
    resetFiltersForBookChange: () =>
      set({
        chapterFocus: ALL_BOOK_FOCUS,
        categoryFilter: [],
        typeFilter: [],
      }),
  }
}
