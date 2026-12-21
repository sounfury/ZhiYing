/** 任务与界面反馈状态切片：错误与提示条、关系筛选重置标记、导出态与单章重跑请求态。 */
import type { StateCreator } from 'zustand/vanilla'

export type TaskSlice = {
  error: string
  msg: string
  resetNotice: boolean
  exporting: boolean
  exportingPng: boolean
  rerunRequestId: number | null

  setError: (error: string) => void
  setMsg: (msg: string | ((prev: string) => string)) => void
  setBanner: (error: string, msg: string) => void
  clearBanner: () => void
  setResetNotice: (resetNotice: boolean) => void
  consumeResetNotice: () => boolean
  setExporting: (exporting: boolean) => void
  setExportingPng: (exportingPng: boolean) => void
  setRerunRequestId: (chapterId: number | null) => void
}

export const createTaskSlice: StateCreator<TaskSlice, [], [], TaskSlice> = (set, get) => ({
  error: '',
  msg: '',
  resetNotice: false,
  exporting: false,
  exportingPng: false,
  rerunRequestId: null,

  setError: (error) => set({ error }),
  setMsg: (next) =>
    set((s) => ({
      msg: typeof next === 'function' ? next(s.msg) : next,
    })),
  setBanner: (error, msg) => set({ error, msg }),
  clearBanner: () => set({ error: '', msg: '' }),
  setResetNotice: (resetNotice) => set({ resetNotice }),
  consumeResetNotice: () => {
    const active = get().resetNotice
    if (active) set({ resetNotice: false })
    return active
  },
  setExporting: (exporting) => set({ exporting }),
  setExportingPng: (exportingPng) => set({ exportingPng }),
  setRerunRequestId: (rerunRequestId) => set({ rerunRequestId }),
})
