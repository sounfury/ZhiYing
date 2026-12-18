// V2 阶段二歧义簇预折合：进大模型前将同名且无性别/同块冲突的重复局部实体折成代表实体，并保证切片不出现孤立纯语境片。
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
    private val CHAPTER_PREFIX = Regex("^第\\s*\\d+\\s*章\\s*[:：]?\\s*")
    private val QUOTED_ANCHOR = Regex("「([^」]+)」")

    /**
     * 对单个歧义簇做确定性预折合：
     * 1. 带稳定名实体按规范稳定名集合完全相同分组；
     * 2. 纯语境实体按规范称谓集合 + 去章号的关系锚点分组；
     * 3. 同一性别桶内只要任意正文块出现多个候选（同名同性双人），禁止该桶跨章预折合，原样交由模型裁决。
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
        val sorted = sortForSlicing(foldedEntities, mergedSummary, reverseName = false)
        return FoldedCluster(
            cluster = EntityCluster(cluster.id, sorted, cluster.reasons),
            originByRef = originByRef,
            relationSummary = mergedSummary,
        )
    }

    /** 按规范主名（纯语境实体优先按关系锚点名）字典序排序，使纯语境候选尽量贴近其稳定锚点。 */
    fun sortForSlicing(
        entities: List<LocalEntity>,
        relationSummary: Map<String, List<String>>,
        reverseName: Boolean,
    ): List<LocalEntity> =
        entities.sortedWith(
            compareBy<LocalEntity>(
                { primaryKey(it, relationSummary, reverseName) },
                { if (it.stableNames.isNotEmpty()) 0 else 1 },
                { it.chapterOrder },
            ),
        )

    /** 按上限切分实体列表，避免产生全为纯语境实体、无法在单片内归并的孤立切片（满片时与稳定切片交换成员）。 */
    fun buildBalancedSlices(
        ordered: List<LocalEntity>,
        maxEntities: Int,
    ): List<List<LocalEntity>> {
        val slices = ordered.chunked(maxEntities).map { it.toMutableList() }.toMutableList()
        if (slices.size <= 1) return slices
        for (i in slices.indices) {
            if (slices[i].any { it.stableNames.isNotEmpty() }) continue
            val donorIndex = slices.indices.firstOrNull { j -> j != i && slices[j].count { it.stableNames.isNotEmpty() } >= 2 } ?: continue
            rebalanceContextSlice(slices[i], slices[donorIndex], maxEntities)
        }
        return slices
    }

    private fun rebalanceContextSlice(
        target: MutableList<LocalEntity>,
        donor: MutableList<LocalEntity>,
        maxEntities: Int,
    ) {
        val freeSpace = maxEntities - target.size
        if (freeSpace > 0) {
            val moveCount = minOf(donor.count { it.stableNames.isNotEmpty() } / 2, freeSpace)
            if (moveCount <= 0) return
            val moved = donor.filter { it.stableNames.isNotEmpty() }.takeLast(moveCount)
            donor.removeAll(moved.toSet())
            target.addAll(0, moved)
            return
        }
        val donorStable = donor.lastOrNull { it.stableNames.isNotEmpty() } ?: return
        val targetCtx = target.lastOrNull { it.stableNames.isEmpty() } ?: return
        donor.remove(donorStable)
        target.remove(targetCtx)
        target.add(0, donorStable)
        donor.add(targetCtx)
    }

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
                .map { stripChapterPrefix(it) }
                .map { EntityBlocking.normalize(it) }
                .filter { it.isNotEmpty() }
                .distinct()
                .sorted()
                .take(MAX_CONTEXT_ANCHORS)
        return "C:${ctx.joinToString("|")}#${relKey.joinToString("|")}"
    }

    /** 已知男女同时出现时按性别拆分；任一桶内只要出现同块双实体冲突，整个桶禁止跨章预折合，防不可逆错合。 */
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
        return genderBuckets.flatMap(::guardChunkCollision)
    }

    private fun guardChunkCollision(bucket: List<LocalEntity>): List<List<LocalEntity>> {
        val chunkIds = bucket.map { it.ref.substringBefore(':') }
        return if (chunkIds.size != chunkIds.toSet().size) {
            bucket.map { listOf(it) }
        } else {
            listOf(bucket)
        }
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
        relationSummary: Map<String, List<String>>,
        reverseName: Boolean,
    ): String {
        val raw =
            entity.stableNames.firstOrNull()?.name
                ?: anchorNameFromSummary(relationSummary[entity.ref].orEmpty())
                ?: entity.names.firstOrNull()?.name
                ?: ""
        val norm = EntityBlocking.normalize(raw)
        return if (reverseName) norm.reversed() else norm
    }

    private fun anchorNameFromSummary(lines: List<String>): String? {
        val first = lines.firstOrNull()?.let(::stripChapterPrefix) ?: return null
        QUOTED_ANCHOR
            .find(first)
            ?.groupValues
            ?.getOrNull(1)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?.let { return it }
        val arrowIdx = first.indexOf('→')
        val candidate = if (arrowIdx >= 0) first.substring(arrowIdx + 1) else first
        return candidate.trim().takeIf { it.isNotEmpty() }
    }

    private fun stripChapterPrefix(line: String): String = line.trim().replaceFirst(CHAPTER_PREFIX, "").trim()
}
