/** 图谱视图与交互状态切片：布局模式、势力筛选、节点/边选中、中心视图、族谱专视、侧栏与聚焦计数。 */
import type { StateCreator } from 'zustand/vanilla'
import type { GraphData, GraphEdge, GraphNode } from '../../api/graph'
import type { FocusRequest, GenealogySelection, LayoutMode } from '../../components/GraphView'
import type { SideTab } from '../../types'

export type ViewSlice = {
  layoutMode: LayoutMode
  selectedFactions: string[]
  selectedEdge: GraphEdge | null
  selectedNode: GraphNode | null
  egoPersonId: string | null
  genealogyFamilyId: GenealogySelection | null
  genealogyShowNonKin: boolean
  dismissedPromptBooks: string[]
  focusRequest: FocusRequest | null
  sideTab: SideTab
  refitToken: number

  setLayoutMode: (mode: LayoutMode) => void
  setSelectedFactions: (ids: string[]) => void
  setSelectedEdge: (edge: GraphEdge | null) => void
  setSelectedNode: (node: GraphNode | null) => void
  setEgoPersonId: (id: string | null) => void
  setEgoPersonIdRaw: (id: string | null) => void
  setGenealogyFamilyId: (id: GenealogySelection | null) => void
  setGenealogyShowNonKin: (show: boolean) => void
  dismissGenealogyPromptForBook: (bookId: string) => void
  setFocusRequest: (req: FocusRequest | null) => void
  bumpFocusRequest: (personId: string, nonce?: number) => void
  openSide: (tab: SideTab) => void
  requestRefit: () => void
  resetViewForBookChange: (opts?: { resetFactions?: boolean; resetSideTab?: boolean }) => void
  syncViewWithGraph: (graph: GraphData | null) => void
}

export const createViewSlice: StateCreator<ViewSlice, [], [], ViewSlice> = (set, get) => ({
  layoutMode: 'faction',
  selectedFactions: [],
  selectedEdge: null,
  selectedNode: null,
  egoPersonId: null,
  genealogyFamilyId: null,
  genealogyShowNonKin: false,
  dismissedPromptBooks: [],
  focusRequest: null,
  sideTab: 'detail',
  refitToken: 0,

  setLayoutMode: (mode) => {
    if (get().genealogyFamilyId) return
    set({ layoutMode: mode })
  },
  setSelectedFactions: (selectedFactions) => set({ selectedFactions }),
  setSelectedEdge: (selectedEdge) => set({ selectedEdge }),
  setSelectedNode: (selectedNode) => set({ selectedNode }),
  setEgoPersonId: (id) =>
    set((s) => ({
      egoPersonId: id,
      genealogyFamilyId: id ? null : s.genealogyFamilyId,
    })),
  setEgoPersonIdRaw: (egoPersonId) => set({ egoPersonId }),
  setGenealogyFamilyId: (genealogyFamilyId) => set({ genealogyFamilyId }),
  setGenealogyShowNonKin: (genealogyShowNonKin) => set({ genealogyShowNonKin }),
  dismissGenealogyPromptForBook: (bookId) => {
    if (!bookId) return
    try {
      localStorage.setItem(`zhiying.genealogy.${bookId}`, 'dismissed')
    } catch {
      /* 禁止本地存储时仍在本次会话内生效。 */
    }
    set((s) =>
      s.dismissedPromptBooks.includes(bookId)
        ? s
        : { dismissedPromptBooks: [...s.dismissedPromptBooks, bookId] },
    )
  },
  setFocusRequest: (focusRequest) => set({ focusRequest }),
  bumpFocusRequest: (personId, nonce) =>
    set((s) => ({
      focusRequest: { personId, nonce: nonce ?? (s.focusRequest?.nonce ?? 0) + 1 },
    })),
  openSide: (sideTab) => set({ sideTab }),
  requestRefit: () => set((s) => ({ refitToken: s.refitToken + 1 })),
  resetViewForBookChange: ({ resetFactions = true, resetSideTab = false } = {}) =>
    set((s) => ({
      egoPersonId: null,
      genealogyFamilyId: null,
      genealogyShowNonKin: false,
      selectedNode: null,
      selectedEdge: null,
      selectedFactions: resetFactions ? [] : s.selectedFactions,
      sideTab: resetSideTab ? 'detail' : s.sideTab,
    })),
  syncViewWithGraph: (graph) =>
    set((s) => {
      const nodes = graph?.nodes ?? []
      const edges = graph?.edges ?? []
      const nextNode = s.selectedNode
        ? (nodes.find((n) => n.person_id === s.selectedNode!.person_id) ?? null)
        : null
      const nextEdge = s.selectedEdge
        ? (edges.find((e) => e.person_a === s.selectedEdge!.person_a && e.person_b === s.selectedEdge!.person_b) ?? null)
        : null
      let nextFactions = s.selectedFactions
      if (s.selectedFactions.length) {
        const alive = new Set((graph?.factions ?? []).map((f) => f.faction_id))
        const filtered = s.selectedFactions.filter((id) => alive.has(id))
        if (filtered.length !== s.selectedFactions.length) nextFactions = filtered
      }
      if (nextNode === s.selectedNode && nextEdge === s.selectedEdge && nextFactions === s.selectedFactions) {
        return s
      }
      return { selectedNode: nextNode, selectedEdge: nextEdge, selectedFactions: nextFactions }
    }),
})
