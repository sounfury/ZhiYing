/** 全局应用状态读取钩子：提供完整视图 useAppState、轻量图谱上下文 useActiveGraph 及 Zustand useAppStore。 */
import { useContext } from 'react'
import { ActiveGraphContext, AppStateContext, type ActiveGraphSummary, type AppStateValue } from './appStateContext'

export { useAppStore, useAppStoreApi, type AppStoreApi, type AppStoreState } from './store'

export function useAppState(): AppStateValue {
  const ctx = useContext(AppStateContext)
  if (!ctx) throw new Error('useAppState 必须在 AppStateProvider 内使用')
  return ctx
}

/** 仅订阅当前书与当前图谱对象（供 FeedbackButton 等轻量组件避免无关状态重渲染）。 */
export function useActiveGraph(): ActiveGraphSummary {
  return useContext(ActiveGraphContext)
}
