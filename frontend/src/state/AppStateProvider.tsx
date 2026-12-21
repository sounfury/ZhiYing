/**
 * 全局应用状态装配层：为每次会话挂载创建独立的 Zustand Store 与 TanStack Query Client，
 * 组合 book / analysis / graph / view 四个领域编排 hook 并向组件树暴露状态与动作。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { useAuth } from '../useAuth'
import { ActiveGraphContext, AppStateContext, type AppStateValue } from './appStateContext'
import { useBookActions, useBookDomain } from './domains/useBookDomain'
import { useGraphDomain } from './domains/useGraphDomain'
import { useAnalysisDomain, useExportActions } from './domains/useTaskDomain'
import { useViewDomain } from './domains/useViewDomain'
import { createAppQueryClient } from './queryClient'
import { AppStoreContext, createAppStore, useAppStore, useAppStoreApi } from './store'

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createAppStore)
  const [queryClient] = useState(createAppQueryClient)

  useEffect(() => () => {
    queryClient.clear()
  }, [queryClient])

  return (
    <QueryClientProvider client={queryClient}>
      <AppStoreContext.Provider value={store}>
        <AppStateRuntime>{children}</AppStateRuntime>
      </AppStoreContext.Provider>
    </QueryClientProvider>
  )
}

function AppStateRuntime({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const isAdmin = user?.role === 'ADMIN'
  const store = useAppStoreApi()
  const invalidateLedgersRef = useRef<() => void>(() => {})

  const book = useBookDomain()
  const task = useAnalysisDomain({
    bookId: book.bookId,
    bookDetail: book.bookDetail,
    selectedBook: book.selectedBook,
    publicOnly: book.publicOnly,
    isAdmin,
    chapterLabel: book.chapterLabel,
    refreshBooks: book.refreshBooks,
    invalidateLedgersRef,
  })
  const graphDom = useGraphDomain({
    readableBookId: book.readableBookId,
    bookDetail: book.bookDetail,
    effectiveRunning: task.effectiveRunning,
    contentChapters: book.contentChapters,
    chapterLabel: book.chapterLabel,
  })
  invalidateLedgersRef.current = graphDom.invalidateChapterLedgers

  const exports = useExportActions({
    bookId: book.bookId,
    selectedBook: book.selectedBook,
    scopeLabel: graphDom.scopeLabel,
    pushLog: task.pushLog,
  })
  const bookActions = useBookActions({
    books: book.books,
    publicOnly: book.publicOnly,
    bookId: book.bookId,
    refreshBooks: book.refreshBooks,
    disconnectAnalysis: task.disconnectAnalysis,
    pushLog: task.pushLog,
    invalidateChapterLedgers: graphDom.invalidateChapterLedgers,
  })
  const view = useViewDomain({
    bookId: book.bookId,
    selectedBook: book.selectedBook,
    graph: graphDom.graph,
    familyGraph: graphDom.familyGraph,
    graphLoading: graphDom.graphLoading,
    cast: graphDom.cast,
  })

  const toChapter = useAppStore((s) => s.toChapter)
  const layoutMode = useAppStore((s) => s.layoutMode)
  const selectedFactions = useAppStore((s) => s.selectedFactions)
  const selectedEdge = useAppStore((s) => s.selectedEdge)
  const selectedNode = useAppStore((s) => s.selectedNode)
  const egoPersonId = useAppStore((s) => s.egoPersonId)
  const genealogyFamilyId = useAppStore((s) => s.genealogyFamilyId)
  const genealogyShowNonKin = useAppStore((s) => s.genealogyShowNonKin)
  const focusRequest = useAppStore((s) => s.focusRequest)
  const sideTab = useAppStore((s) => s.sideTab)
  const refitToken = useAppStore((s) => s.refitToken)
  const error = useAppStore((s) => s.error)
  const msg = useAppStore((s) => s.msg)
  const exporting = useAppStore((s) => s.exporting)
  const exportingPng = useAppStore((s) => s.exportingPng)

  // Zustand action 引用稳定，按单次 store 创建取出避免进入依赖数组
  const actions = useMemo(() => {
    const s = store.getState()
    return {
      setToChapter: s.setToChapter,
      setMinAppearance: s.setMinAppearance,
      setTypeFilter: s.setTypeFilter,
      setCategoryFilter: s.setCategoryFilter,
      setLayoutMode: s.setLayoutMode,
      setSelectedFactions: s.setSelectedFactions,
      setSelectedEdge: s.setSelectedEdge,
      setSelectedNode: s.setSelectedNode,
      setEgoPersonId: s.setEgoPersonId,
      setGenealogyShowNonKin: s.setGenealogyShowNonKin,
      openSide: s.openSide,
      requestRefit: s.requestRefit,
      clearBanner: s.clearBanner,
    }
  }, [store])

  const activeGraph = useMemo(
    () => ({ selectedBook: book.selectedBook, graph: graphDom.graph }),
    [book.selectedBook, graphDom.graph],
  )

  const value = useMemo<AppStateValue>(
    () => ({
      books: book.books,
      publicOnly: book.publicOnly,
      onShare: view.onShare,
      bookId: book.bookId,
      selectedBook: book.selectedBook,
      handleBookChange: bookActions.handleBookChange,
      contentChapters: book.contentChapters,
      chapterLabel: book.chapterLabel,
      toChapter,
      setToChapter: actions.setToChapter,
      chapterFocus: graphDom.chapterFocus,
      setChapterFocus: graphDom.setChapterFocus,
      scopeLabel: graphDom.scopeLabel,
      focusLedger: graphDom.focusLedger,
      focusLedgerLoading: graphDom.focusLedgerLoading,
      minAppearance: graphDom.minAppearance,
      setMinAppearance: actions.setMinAppearance,
      typeFilter: graphDom.typeFilter,
      categoryFilter: graphDom.categoryFilter,
      setTypeFilter: actions.setTypeFilter,
      setCategoryFilter: actions.setCategoryFilter,
      relationTypes: graphDom.relationTypes,
      graph: graphDom.graph,
      graphLoading: graphDom.graphLoading,
      layoutMode,
      setLayoutMode: actions.setLayoutMode,
      selectedFactions,
      setSelectedFactions: actions.setSelectedFactions,
      selectedEdge,
      setSelectedEdge: actions.setSelectedEdge,
      selectedNode,
      setSelectedNode: actions.setSelectedNode,
      egoPersonId,
      setEgoPersonId: actions.setEgoPersonId,
      genealogyFamilies: view.genealogyFamilies,
      genealogyFamilyId,
      genealogyShowNonKin,
      setGenealogyShowNonKin: actions.setGenealogyShowNonKin,
      openGenealogy: view.openGenealogy,
      toggleGenealogy: view.toggleGenealogy,
      showGenealogyPrompt: view.showGenealogyPrompt,
      dismissGenealogyPrompt: view.dismissGenealogyPrompt,
      focusRequest,
      sideTab,
      refitToken,
      requestRefit: actions.requestRefit,
      openSide: actions.openSide,
      error: error || book.booksError,
      msg,
      clearBanner: actions.clearBanner,
      analysis: task.analysis,
      isRunning: task.effectiveRunning,
      onUpload: bookActions.onUpload,
      onDeleteBook: bookActions.onDeleteBook,
      onClearAnalysis: bookActions.onClearAnalysis,
      onAnalyze: task.onAnalyze,
      onStop: task.onStop,
      onRetryFailed: task.onRetryFailed,
      onDismissAnalysis: task.onDismissAnalysis,
      onPickPerson: view.onPickPerson,
      onExport: exports.onExport,
      exporting,
      onExportPng: exports.onExportPng,
      exportingPng,
      cast: graphDom.cast,
      castLoading: graphDom.castLoading,
      onFocusCastPerson: view.onFocusCastPerson,
      chapterLedgers: graphDom.chapterLedgers,
      requestChapterLedger: graphDom.requestChapterLedger,
      rerunningChapterId: task.rerunningChapterId,
      onRerunChapter: task.onRerunChapter,
      personName: graphDom.personName,
    }),
    [
      actions,
      book,
      bookActions,
      egoPersonId,
      error,
      exporting,
      exportingPng,
      exports,
      focusRequest,
      genealogyFamilyId,
      genealogyShowNonKin,
      graphDom,
      layoutMode,
      msg,
      refitToken,
      selectedEdge,
      selectedFactions,
      selectedNode,
      sideTab,
      task,
      toChapter,
      view,
    ],
  )

  return (
    <ActiveGraphContext.Provider value={activeGraph}>
      <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>
    </ActiveGraphContext.Provider>
  )
}
