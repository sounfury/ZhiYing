// V2 轻量图社区发现：纯 Kotlin 加权模块度（Louvain 第一层）聚类，为超长篇势力归纳提供无裁剪的初始分群。
package com.zhiying.domain.v2

import com.zhiying.domain.identity.PersonId
import com.zhiying.domain.relations.Hardness
import com.zhiying.domain.relations.RelationOccurrence
import com.zhiying.domain.relations.RelationTypeLibrary

/** 一个图社区及其总内部/关联权重。 */
data class PersonCommunity(
    val id: Int,
    val members: List<PersonId>,
)

/** 纯代码加权模块度社区发现；确定性遍历，不引入外部图库依赖。 */
object CommunityDetection {

    /** 按已准入关系加权分群（硬=3、中=2、软=0.5）；无边孤立人物各自成群。 */
    fun detect(
        persons: List<PersonId>,
        occurrences: List<RelationOccurrence>,
        types: RelationTypeLibrary,
    ): List<PersonCommunity> {
        if (persons.isEmpty()) return emptyList()
        val (adj, totalWeight) = buildAdjacency(persons, occurrences, types)
        if (totalWeight <= 0.0) return persons.mapIndexed { idx, p -> PersonCommunity(idx + 1, listOf(p)) }
        val comm = persons.withIndex().associateTo(linkedMapOf()) { (i, p) -> p to i }
        val degree = persons.associateWith { p -> adj.getValue(p).values.sum() }
        val commTotal = persons.withIndex().associateTo(linkedMapOf()) { (i, p) -> i to degree.getValue(p) }
        val m2 = 2.0 * totalWeight
        for (pass in 0 until MAX_PASSES) {
            if (!optimizePass(persons, adj, degree, comm, commTotal, m2)) break
        }
        return persons
            .groupBy { comm.getValue(it) }
            .values
            .sortedByDescending { it.size }
            .mapIndexed { idx, group -> PersonCommunity(idx + 1, group) }
    }

    private fun buildAdjacency(
        persons: List<PersonId>,
        occurrences: List<RelationOccurrence>,
        types: RelationTypeLibrary,
    ): Pair<Map<PersonId, Map<PersonId, Double>>, Double> {
        val adj = persons.associateWithTo(linkedMapOf()) { linkedMapOf<PersonId, Double>() }
        var totalWeight = 0.0
        for (occ in occurrences) {
            val a = occ.key.first
            val b = occ.key.second
            if (!occ.admitted || a == b || a !in adj || b !in adj) continue
            val w = weightOf(types[occ.key.type]?.hardness)
            adj.getValue(a).merge(b, w, Double::plus)
            adj.getValue(b).merge(a, w, Double::plus)
            totalWeight += w
        }
        return adj to totalWeight
    }

    private fun optimizePass(
        persons: List<PersonId>,
        adj: Map<PersonId, Map<PersonId, Double>>,
        degree: Map<PersonId, Double>,
        comm: MutableMap<PersonId, Int>,
        commTotal: MutableMap<Int, Double>,
        m2: Double,
    ): Boolean {
        var moved = false
        for (node in persons) {
            val ki = degree.getValue(node)
            val current = comm.getValue(node)
            val best = bestCommunity(node, comm, ki, commTotal, adj.getValue(node), m2)
            if (best != current) {
                commTotal[current] = commTotal.getValue(current) - ki
                commTotal[best] = commTotal.getValue(best) + ki
                comm[node] = best
                moved = true
            }
        }
        return moved
    }

    private fun bestCommunity(
        node: PersonId,
        comm: Map<PersonId, Int>,
        ki: Double,
        commTotal: Map<Int, Double>,
        neighbors: Map<PersonId, Double>,
        m2: Double,
    ): Int {
        if (neighbors.isEmpty()) return comm.getValue(node)
        val current = comm.getValue(node)
        val weightsByComm = linkedMapOf<Int, Double>()
        for ((nb, w) in neighbors) weightsByComm.merge(comm.getValue(nb), w, Double::plus)
        val currentWeight = weightsByComm[current] ?: 0.0
        val currentTot = commTotal.getValue(current) - ki
        var best = current
        var bestGain = 0.0
        for ((target, kIn) in weightsByComm) {
            if (target == current) continue
            val targetTot = commTotal.getValue(target)
            val gain = (kIn - currentWeight) / m2 - ki * (targetTot - currentTot) / (m2 * m2)
            if (gain > bestGain + EPSILON) {
                bestGain = gain
                best = target
            }
        }
        return best
    }

    private fun weightOf(hardness: Hardness?): Double = when (hardness) {
        Hardness.HARD -> 3.0
        Hardness.MEDIUM -> 2.0
        Hardness.SOFT, null -> 0.5
    }

    private const val MAX_PASSES = 12
    private const val EPSILON = 1e-9
}
