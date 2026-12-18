// V2 多信号实体召回：用纯代码结合字面重叠与共享强关系槽位构造候选簇，不依赖读章早绑，支持无字符重叠的跨章同人合并。
package com.zhiying.domain.v2

import com.zhiying.domain.identity.Gender
import com.zhiying.domain.relations.BuiltInRelationTypes
import com.zhiying.domain.relations.Direction
import com.zhiying.domain.relations.Hardness
import com.zhiying.domain.relations.Orientation

/** 实体分簇结果：[resolved] 为无需调用模型即可确定的单人/一致组，[ambiguous] 交给阶段 2 批量裁决。 */
data class BlockingResult(
    val resolved: List<List<LocalEntity>>,
    val ambiguous: List<EntityCluster>,
)

/** 纯代码多信号召回器。 */
object EntityBlocking {

    private val NOISE = Regex("[\\s\\-—_·・•.,，。.!！?？:：;；()（）\\[\\]【】'\"“”‘’/\\\\]+")

    /** 规范化姓名字符串，用于字面与包含召回。 */
    fun normalize(name: String): String = name.replace(NOISE, "").lowercase()

    /**
     * 对全书所有块的局部实体分簇。
     *
     * 三路信号：
     * 1. 稳定名称完全相等；
     * 2. 长度 ≥ 2 的稳定名称存在包含关系（覆盖名/全名、同姓候选）；
     * 3. 缺少正式名的局部实体与另一实体在硬关系上共享同一核心槽位（如均是同一人的夫妻、或同为同一孩子的生母）。
     */
    fun cluster(observations: List<ChunkObservation>): BlockingResult {
        val entities = observations.flatMap { it.entities }
        if (entities.isEmpty()) return BlockingResult(emptyList(), emptyList())
        val refs = entities.map { it.ref }
        val uf = UnionFind(refs)
        val reasons = linkedMapOf<String, MutableSet<String>>()
        fun link(a: String, b: String, reason: String) {
            if (a == b) return
            uf.union(a, b)
            reasons.getOrPut(a) { linkedSetOf() } += reason
            reasons.getOrPut(b) { linkedSetOf() } += reason
        }
        linkByNames(entities, ::link)
        linkByRelationalSlots(entities, observations.flatMap { it.relations }, ::link)
        val grouped = entities.groupBy { uf.find(it.ref) }.values.toList()
        val resolved = mutableListOf<List<LocalEntity>>()
        val ambiguous = mutableListOf<EntityCluster>()
        grouped.forEachIndexed { idx, members ->
            if (isTrivial(members)) {
                resolved += members
            } else {
                val clusterReasons = members.flatMapTo(linkedSetOf()) { reasons[it.ref].orEmpty() }
                ambiguous += EntityCluster("C${idx + 1}", members, clusterReasons)
            }
        }
        return BlockingResult(resolved, ambiguous)
    }

    /** 只有单个实体，或者所有实体共享唯一相同正式名、未在同块出现、无已知性别冲突且无其他冲突名称时，可直接确定无需调模型。 */
    private fun isTrivial(members: List<LocalEntity>): Boolean {
        if (members.size == 1) return true
        val chunkIds = members.map { it.ref.substringBefore(':') }
        if (chunkIds.size != chunkIds.toSet().size) return false
        val knownGenders = members.map { it.gender }.filterTo(mutableSetOf()) { it != Gender.UNKNOWN }
        if (knownGenders.size > 1) return false
        val formals = members.mapNotNull { e -> e.names.firstOrNull { it.kind == LocalNameKind.FORMAL }?.name?.let(::normalize) }
        if (formals.size != members.size || formals.toSet().size != 1) return false
        val allStable = members.flatMap { it.stableNames }.map { normalize(it.name) }.toSet()
        return allStable.size == 1
    }

    private fun linkByNames(entities: List<LocalEntity>, link: (String, String, String) -> Unit) {
        linkExactNames(entities, link)
        linkContainedNames(entities, link)
    }

    private fun linkExactNames(entities: List<LocalEntity>, link: (String, String, String) -> Unit) {
        val byExact = linkedMapOf<String, MutableList<LocalEntity>>()
        for (e in entities) {
            e.stableNames.map { normalize(it.name) }.filter { it.isNotEmpty() }.forEach { norm ->
                byExact.getOrPut(norm) { mutableListOf() } += e
            }
        }
        for ((name, group) in byExact) {
            for (i in 1 until group.size) link(group[0].ref, group[i].ref, "同名:$name")
        }
    }

    private fun linkContainedNames(entities: List<LocalEntity>, link: (String, String, String) -> Unit) {
        val indexed = entities.map { e -> e to e.stableNames.map { normalize(it.name) }.filter { it.length >= 2 }.toSet() }
        for (i in indexed.indices) {
            val (a, namesA) = indexed[i]
            if (namesA.isEmpty()) continue
            for (j in i + 1 until indexed.size) {
                val (b, namesB) = indexed[j]
                if (hasContainment(namesA, namesB)) link(a.ref, b.ref, "包含称呼")
            }
        }
    }

    private fun hasContainment(a: Set<String>, b: Set<String>): Boolean =
        b.isNotEmpty() && a.any { na -> b.any { nb -> na != nb && (na in nb || nb in na) } }

    /** 无正式名或仅称谓的实体，按硬关系槽位（如「某人的妻子」「某人的父母」）与同类实体连边。 */
    private fun linkByRelationalSlots(
        entities: List<LocalEntity>,
        relations: List<LocalRelation>,
        link: (String, String, String) -> Unit,
    ) {
        val buckets = collectHardSlotBuckets(entities.associateBy { it.ref }, relations)
        for ((slot, members) in buckets) {
            val distinct = members.distinctBy { it.ref }
            if (distinct.size < 2 || distinct.none { !it.hasFormalName }) continue
            for (i in 1 until distinct.size) link(distinct[0].ref, distinct[i].ref, "关系槽位:$slot")
        }
    }

    private fun collectHardSlotBuckets(
        byRef: Map<String, LocalEntity>,
        relations: List<LocalRelation>,
    ): Map<String, List<LocalEntity>> {
        val library = BuiltInRelationTypes.library()
        val buckets = linkedMapOf<String, MutableList<LocalEntity>>()
        for (rel in relations) {
            val match = if (rel.verdict == LocalVerdict.REFUTED) null else library.match(rel.term)
            if (match == null || match.type.hardness != Hardness.HARD) continue
            val p = byRef[rel.personRef] ?: continue
            val o = byRef[rel.ofRef] ?: continue
            val (source, target) = if (match.orientation == Orientation.REVERSED) o to p else p to o
            if (match.type.direction == Direction.Undirected) {
                val prefix = "${match.type.id.value}:U"
                recordSlot(buckets, prefix, source, target)
                recordSlot(buckets, prefix, target, source)
            } else {
                recordSlot(buckets, "${match.type.id.value}:SRC", source, target)
                recordSlot(buckets, "${match.type.id.value}:TGT", target, source)
            }
        }
        return buckets
    }

    private fun recordSlot(
        buckets: MutableMap<String, MutableList<LocalEntity>>,
        prefix: String,
        target: LocalEntity,
        anchor: LocalEntity,
    ) {
        for (n in anchor.stableNames) {
            val norm = normalize(n.name)
            if (norm.length >= 2) buckets.getOrPut("$prefix:$norm") { mutableListOf() } += target
        }
    }
}

private class UnionFind(keys: List<String>) {
    private val parent = keys.associateWithTo(linkedMapOf()) { it }

    fun find(x: String): String {
        var root = x
        while (parent[root] != root) root = parent.getValue(root)
        var cur = x
        while (parent[cur] != root) {
            val next = parent.getValue(cur)
            parent[cur] = root
            cur = next
        }
        return root
    }

    fun union(a: String, b: String) {
        val ra = find(a)
        val rb = find(b)
        if (ra != rb) parent[rb] = ra
    }
}
