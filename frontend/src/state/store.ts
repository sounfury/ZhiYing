/** 全局客户端 Zustand Store 工厂与按 Provider 生命周期隔离的订阅钩子；服务端数据改由 TanStack Query 管理。 */
import { createContext, useContext } from 'react'
import { useStore } from 'zustand'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { createBookSlice, type BookSlice } from './slices/bookSlice'
import { createGraphSlice, type GraphSlice } from './slices/graphSlice'
import { createTaskSlice, type TaskSlice } from './slices/taskSlice'
import { createViewSlice, type ViewSlice } from './slices/viewSlice'

export type AppStoreState = BookSlice & GraphSlice & ViewSlice & TaskSlice
export type AppStoreApi = StoreApi<AppStoreState>

/** 每次挂载 AppStateProvider 创建独立实例，保证账号切换重挂载时完整重建图谱状态。 */
export function createAppStore(): AppStoreApi {
  return createStore<AppStoreState>()((...a) => ({
    ...createBookSlice(...a),
    ...createGraphSlice(...a),
    ...createViewSlice(...a),
    ...createTaskSlice(...a),
  }))
}

export const AppStoreContext = createContext<AppStoreApi | null>(null)

export function useAppStoreApi(): AppStoreApi {
  const store = useContext(AppStoreContext)
  if (!store) throw new Error('useAppStore 必须在 AppStateProvider 内使用')
  return store
}

export function useAppStore<T>(selector: (state: AppStoreState) => T): T {
  const store = useAppStoreApi()
  return useStore(store, selector)
}
