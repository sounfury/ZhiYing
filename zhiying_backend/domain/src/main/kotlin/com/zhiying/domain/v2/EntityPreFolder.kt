// V2 阶段二歧义簇预折合：进大模型前将同名且无性别/同块冲突的重复局部实体折成代表实体，大幅压缩长篇调用量。
package com.zhiying.domain.v2

import com.zhiying.domain.identity.Gender

/** 预折合后的歧义簇：保留代表实体列表、代表到原始引用的展开映射及合并后的关系摘要。 */
data class FoldedCluster(
    val cluster: EntityCluster,
    val originByRef: Map<String, Set<String>>,
    val relationSummary: Map<String, List<String>>,
)

/** 纯代码阶段二簇内预折合器与切片排序器。 */
object EntityPreFolder {
    private const val MAX_SUMMARY_RELS = 5
    private const val MAX_CONTEXT_ANCHORS = 2

    /**
     * 对单个歧义簇做确定性预折合：
     * 1. 带稳定名实体按规范稳定名集合完全相同分组；
     * 2. 纯语境实体按规范称谓集合 + 关系摘要前缀分组；
     * 3. 绝不合并已知男/女性别冲突或同一正文块内共现的两个实体。
     */
    fun fold(
        cluster: EntityCluster,
        relationSummary: Map<String, List<String>>,
    ): FoldedCluster {
        val grouped = cluster.entities.groupBy { entity -> foldKey(entity, relationSummary) }
        val foldedEntities = mutableListOf<LocalEntity>()
        val originByRef = linkedMapOf<String, Set<String>>()
        val mergedSummary = linkedMapOf<String, List<String>>()
        var seq = 0
        for (members in grouped.values) {
            for (subgroup in splitSafeSubgroups(members)) {
                seq++
                if (subgroup.size == 1) {
                    val only = subgroup.first()
                    foldedEntities += only
                    originByRef[only.ref] = setOf(only.ref)
                    mergedSummary[only.ref] = relationSummary[only.ref].orEmpty()
                } else {
                    val repRef = "${cluster.id}#pf$seq"
                    foldedEntities += buildRepresentative(repRef, seq, subgroup)
                    originByRef[repRef] = subgroup.mapTo(linkedSetOf()) { it.ref }
                    mergedSummary[repRef] =
                        subgroup
                            .flatMap { relationSummary[it.ref].orEmpty() }
                            .distinct()
                            .take(MAX_SUMMARY_RELS)
                }
            }
        }
        val sorted = sortForSlicing(foldedEntities, reverseName = false)
        return FoldedCluster(
            cluster = EntityCluster(cluster.id, sorted, cluster.reasons),
            originByRef = originByRef,
            relationSummary = mergedSummary,
        )
    }

    /** 按规范主名称字典序（偶轮反转以聚合同后缀/同姓变体）排序，提高切片内同人合并率。 */
    fun sortForSlicing(
        entities: List<LocalEntity>,
        reverseName: Boolean,
    ): List<LocalEntity> =
        entities.sortedWith(
            compareBy<LocalEntity>(
                { if (it.stableNames.isNotEmpty()) 0 else 1 },
                { primaryKey(it, reverseName) },
                { it.chapterOrder },
            ),
        )

    private fun foldKey(
        entity: LocalEntity,
        relationSummary: Map<String, List<String>>,
    ): String {
        val stable =
            entity.stableNames
                .map { EntityBlocking.normalize(it.name) }
                .filter { it.isNotEmpty() }
                .distinct()
                .sorted()
        if (stable.isNotEmpty()) return "S:${stable.joinToString("|")}"
        val ctx =
            entity.names
                .map { EntityBlocking.normalize(it.name) }
                .filter { it.isNotEmpty() }
                .distinct()
                .sorted()
        val relKey =
            relationSummary[entity.ref]
                .orEmpty()
                .map { EntityBlocking.normalize(it) }
                .filter { it.isNotEmpty() }
                .distinct()
                .sorted()
                .take(MAX_CONTEXT_ANCHORS)
        return "C:${ctx.joinToString("|")}#${relKey.joinToString("|")}"
    }

    /** 已知男女同时出现时按性别拆分；各组内按正文块不冲突贪心打包，保证同块双实体不被强合。 */
    private fun splitSafeSubgroups(members: List<LocalEntity>): List<List<LocalEntity>> {
        val knownGenders = members.map { it.gender }.filterTo(mutableSetOf()) { it != Gender.UNKNOWN }
        val genderBuckets =
            if (knownGenders.size <= 1) {
                listOf(members)
            } else {
                listOf(Gender.MALE, Gender.FEMALE, Gender.UNKNOWN).mapNotNull { g ->
                    members.filter { it.gender == g }.takeIf { it.isNotEmpty() }
                }
            }
        return genderBuckets.flatMap(::packChunkDisjoint)
    }

    private fun packChunkDisjoint(members: List<LocalEntity>): List<List<LocalEntity>> {
        val buckets = mutableListOf<Pair<MutableList<LocalEntity>, MutableSet<String>>>()
        for (entity in members.sortedBy { it.chapterOrder }) {
            val chunkId = entity.ref.substringBefore(':')
            val target = buckets.firstOrNull { chunkId !in it.second }
            if (target != null) {
                target.first += entity
                target.second += chunkId
            } else {
                buckets += mutableListOf(entity) to mutableSetOf(chunkId)
            }
        }
        return buckets.map { it.first }
    }

    private fun buildRepresentative(
        repRef: String,
        seq: Int,
        members: List<LocalEntity>,
    ): LocalEntity {
        val ordered = members.sortedBy { it.chapterOrder }
        val first = ordered.first()
        val gender = ordered.firstNotNullOfOrNull { it.gender.takeIf { g -> g != Gender.UNKNOWN } } ?: Gender.UNKNOWN
        val role = ordered.mapNotNull { it.role?.trim()?.takeIf(String::isNotEmpty) }.maxByOrNull { it.length }
        val mergedNames = mergeNames(ordered)
        return LocalEntity(repRef, "pf$seq", first.chapterId, first.chapterOrder, mergedNames, gender, role)
    }

    private fun mergeNames(members: List<LocalEntity>): List<LocalName> {
        val byNorm = linkedMapOf<String, LocalName>()
        for (entity in members) {
            for (name in entity.names) {
                val norm = EntityBlocking.normalize(name.name)
                if (norm.isEmpty()) continue
                val existing = byNorm[norm]
                if (existing == null || namePriority(name.kind) < namePriority(existing.kind)) {
                    byNorm[norm] = name
                }
            }
        }
        return byNorm.values.toList().ifEmpty { members.first().names }
    }

    private fun namePriority(kind: LocalNameKind): Int =
        when (kind) {
            LocalNameKind.FORMAL -> 0
            LocalNameKind.ALIAS -> 1
            LocalNameKind.APPELLATION -> 2
            LocalNameKind.CONTEXT -> 3
        }

    private fun primaryKey(
        entity: LocalEntity,
        reverseName: Boolean,
    ): String {
        val raw =
            entity.stableNames.firstOrNull()?.name
                ?: entity.names.firstOrNull()?.name
                ?: ""
        val norm = EntityBlocking.normalize(raw)
        return if (reverseName) norm.reversed() else norm
    }
}
