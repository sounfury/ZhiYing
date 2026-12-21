/** 图谱交互与视图领域编排：选中/势力同步、族谱专视、搜索与人名册定位、深链消费与分享 URL 同步。 */
import { useCallback, useEffect, useMemo } from 'react'
import type { BookMeta } from '../../api/book'
import type { Cast, GraphData } from '../../api/graph'
import { bookLink } from '../../bookLinks'
import { extractFamilies, familyOfPerson, type GenealogySelection } from '../../components/GraphView'
import type { PersonHit } from '../../components/PersonSearch'
import { useAppStore, useAppStoreApi } from '../store'

type ViewDomainDeps = {
  bookId: string
  selectedBook: BookMeta | undefined
  graph: GraphData | null
  familyGraph: GraphData | null
  graphLoading: boolean
  cast: Cast | null
}

export function useViewDomain({ bookId, selectedBook, graph, familyGraph, graphLoading, cast }: ViewDomainDeps) {
  const store = useAppStoreApi()
  const initialLink = useAppStore((s) => s.initialLink)
  const chapterFocus = useAppStore((s) => s.chapterFocus)
  const selectedNode = useAppStore((s) => s.selectedNode)
  const egoPersonId = useAppStore((s) => s.egoPersonId)
  const genealogyFamilyId = useAppStore((s) => s.genealogyFamilyId)
  const dismissedPromptBooks = useAppStore((s) => s.dismissedPromptBooks)

  const genealogyFamilies = useMemo(() => (familyGraph ? extractFamilies(familyGraph) : []), [familyGraph])

  // 图重新加载（换章节范围 / 过滤）后，选中的人、连线和势力若仍在图上就同步为新对象，不在则取消
  useEffect(() => {
    store.getState().syncViewWithGraph(graph)
  }, [graph, store])

  const dismissGenealogyPrompt = useCallback(() => {
    store.getState().dismissGenealogyPromptForBook(bookId)
  }, [bookId, store])

  const openGenealogy = useCallback(
    (target?: GenealogySelection | null, focusPersonId?: string) => {
      const state = store.getState()
      if (target === null) {
        state.setGenealogyFamilyId(null)
        return
      }
      state.setEgoPersonIdRaw(null)
      dismissGenealogyPrompt()
      // 族谱视图按完整血缘骨架排布，若存在冲突的关系筛选则自动重置并提示（PRD §5.7.7）
      if (state.categoryFilter.length > 0 || state.typeFilter.length > 0) {
        state.setCategoryFilter([])
        state.setTypeFilter([])
        state.setResetNotice(true)
      }
      const anchorPerson = focusPersonId ?? state.selectedNode?.person_id ?? null
      const anchorFamily = anchorPerson ? familyOfPerson(genealogyFamilies, anchorPerson) : undefined
      const resolved = target ?? anchorFamily?.id ?? genealogyFamilies[0]?.id
      if (!resolved) {
        state.setMsg('当前范围内尚无成型族谱（需至少 4 人且跨 2 代）')
        return
      }
      state.setGenealogyFamilyId(resolved)
      state.setSelectedEdge(null)
      if (resolved !== 'all' && resolved !== anchorFamily?.id) state.setSelectedNode(null)
      if (focusPersonId) {
        const hit = familyGraph?.nodes.find((n) => n.person_id === focusPersonId) ?? null
        if (hit) state.setSelectedNode(hit)
        state.bumpFocusRequest(focusPersonId)
      }
    },
    [dismissGenealogyPrompt, genealogyFamilies, familyGraph, store],
  )

  const toggleGenealogy = useCallback(() => {
    if (store.getState().genealogyFamilyId) openGenealogy(null)
    else openGenealogy()
  }, [openGenealogy, store])

  const showGenealogyPrompt = useMemo(() => {
    if (!bookId || dismissedPromptBooks.includes(bookId)) return false
    try {
      return localStorage.getItem(`zhiying.genealogy.${bookId}`) !== 'dismissed'
    } catch {
      return true
    }
  }, [bookId, dismissedPromptBooks])

  const onPickPerson = useCallback(
    (hit: PersonHit) => {
      const state = store.getState()
      state.setError('')
      if (hit.filtered) {
        state.setMsg(
          `「${hit.name}」出场不足 ${state.minAppearance} 章，被当作路人隐藏了；在筛选里调低路人阈值后可在图上看到`,
        )
        return
      }

      const node = graph?.nodes.find((n) => n.person_id === hit.personId)
      if (!node) return

      state.setEgoPersonIdRaw(null)
      if (state.genealogyFamilyId) {
        // 族谱专视下搜索导航（PRD §5.7.7）：同家族直接定位，跨家族自动切换，非家族人物退回全景
        const hitFamily = familyOfPerson(genealogyFamilies, hit.personId)
        if (!hitFamily) {
          state.setGenealogyFamilyId(null)
          state.setSelectedFactions([])
          state.setMsg(`「${hit.name}」不在族谱中，已切回关系全景`)
        } else if (state.genealogyFamilyId !== 'all' && state.genealogyFamilyId !== hitFamily.id) {
          state.setGenealogyFamilyId(hitFamily.id)
          state.setMsg(`已切换至「${hitFamily.name}」族谱`)
        } else {
          state.setMsg('')
        }
      } else if (
        state.selectedFactions.length &&
        (!node.primary_faction_id || !state.selectedFactions.includes(node.primary_faction_id))
      ) {
        state.setSelectedFactions([])
        state.setMsg(`「${hit.name}」不在当前筛选的势力里，已恢复全部势力块`)
      } else {
        state.setMsg('')
      }

      state.setSelectedEdge(null)
      state.setSelectedNode(node)
      state.openSide('detail')
      state.bumpFocusRequest(hit.personId)
    },
    [graph, genealogyFamilies, store],
  )

  const onFocusCastPerson = useCallback(
    (personId: string) => {
      const node = graph?.nodes.find((n) => n.person_id === personId)
      const name = node?.name ?? cast?.persons.find((p) => p.person_id === personId)?.name ?? personId
      if (!node) {
        store.getState().setMsg(`「${name}」当前不在图上（可能被过滤，或尚未入图）`)
        return
      }
      onPickPerson({
        personId: node.person_id,
        name: node.name,
        aliases: node.aliases,
        importance: node.importance,
        appearanceCount: node.appearance_count,
        filtered: false,
      })
    },
    [graph, cast, onPickPerson, store],
  )

  useEffect(() => {
    if ((!initialLink.person && !initialLink.view) || !graph || graph.book_id !== bookId || graphLoading) return
    const state = store.getState()
    if (initialLink.view === 'genealogy') {
      const fams = genealogyFamilies
      const node = initialLink.person ? graph.nodes.find((n) => n.person_id === initialLink.person) : null
      const picked =
        fams.find((f) => f.id === initialLink.family) ?? familyOfPerson(fams, initialLink.person) ?? fams[0]
      const all = initialLink.family === 'all'
      if (picked) {
        state.setGenealogyFamilyId(all ? 'all' : picked.id)
        dismissGenealogyPrompt()
        if (node && (all ? familyOfPerson(fams, node.person_id) : picked.memberIds.includes(node.person_id))) {
          state.setSelectedNode(node)
          state.bumpFocusRequest(node.person_id, Date.now())
        }
      } else {
        state.setMsg('当前范围内尚无成型族谱，已打开关系图')
      }
      state.patchInitialLink({ person: '', view: '' })
      return
    }
    const node = graph.nodes.find((n) => n.person_id === initialLink.person)
    if (node) {
      state.setSelectedNode(node)
      state.setEgoPersonIdRaw(node.person_id)
      state.bumpFocusRequest(node.person_id, Date.now())
    } else {
      state.setMsg('链接中的人物不在当前章节范围内，已打开关系图')
    }
    state.patchInitialLink({ person: '' })
  }, [
    initialLink.person,
    initialLink.view,
    initialLink.family,
    graph,
    bookId,
    graphLoading,
    genealogyFamilies,
    dismissGenealogyPrompt,
    store,
  ])

  // 无人物焦点时也保留家族选择，避免分享第二个家族后链接总是回到最大家族。
  const currentLink = useCallback(() => {
    if (!selectedBook) return null
    const family = genealogyFamilyId === 'all' ? 'all' : genealogyFamilies.find((f) => f.id === genealogyFamilyId)?.id
    return bookLink(
      window.location.href,
      selectedBook,
      chapterFocus,
      egoPersonId ?? selectedNode?.person_id ?? null,
      genealogyFamilyId ? 'genealogy' : null,
      family,
    )
  }, [selectedBook, chapterFocus, egoPersonId, selectedNode, genealogyFamilyId, genealogyFamilies])

  useEffect(() => {
    if (!selectedBook?.example_slug || !graph || graphLoading) return
    const url = currentLink()
    if (url) window.history.replaceState(null, '', url)
  }, [selectedBook, graph, graphLoading, currentLink])

  const onShare = useCallback(async () => {
    const url = currentLink()
    if (!url) return
    window.history.replaceState(null, '', url)
    try {
      await navigator.clipboard.writeText(url)
      store.getState().setMsg('已复制当前视图链接')
    } catch {
      store.getState().setMsg(`当前视图链接：${url}`)
    }
  }, [currentLink, store])

  return {
    genealogyFamilies,
    openGenealogy,
    toggleGenealogy,
    showGenealogyPrompt,
    dismissGenealogyPrompt,
    onPickPerson,
    onFocusCastPerson,
    onShare,
  }
}
