/** 随书籍与结果版本缓存关系类型注册表（TanStack Query）；没有本地固定类型副本。 */
import { useQuery } from '@tanstack/react-query'
import { getRelationTypes, type GraphData, type RelationTypeMeta } from '../api/graph'
import { queryKeys } from '../state/queryClient'

const EMPTY_TYPES: RelationTypeMeta[] = []

export function useRelationTypes(bookId: string, graph: GraphData | null) {
  const revisionId = graph?.revision_id ?? null
  const query = useQuery({
    queryKey: queryKeys.relationTypes(bookId, revisionId),
    queryFn: () => getRelationTypes(bookId),
    enabled: Boolean(bookId),
  })
  return bookId ? (query.data ?? EMPTY_TYPES) : EMPTY_TYPES
}
