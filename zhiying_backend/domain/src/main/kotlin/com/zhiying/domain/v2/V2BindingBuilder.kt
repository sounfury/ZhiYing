// V2 人物名称绑定与图上常用名构建器：按频次与称呼质量排序别名、剔除跨人单块错标，并经多重门禁选出安全的图上常用名。
package com.zhiying.domain.v2

import com.zhiying.domain.identity.NameBinding
import com.zhiying.domain.identity.NameKind
import com.zhiying.domain.identity.PersonId
import com.zhiying.domain.library.ChapterId

/** 待生成名称绑定的人物草稿。 */
internal data class PersonBindingDraft(
    val personId: PersonId,
    val group: ResolvedGroup,
    val members: List<LocalEntity>,
    val formalKey: String?,
)

/** 单个候选人物最终生成的名称绑定及可选图上常用名。 */
internal data class BuiltPersonNames(
    val bindings: List<NameBinding>,
    val commonName: String?,
)

/** 纯计算名称构建器：跨人称呼归属去噪、频次排序别名、五道门禁筛选图上常用名。 */
internal object V2BindingBuilder {
    private val SEGMENT_SEP = Regex("[·・•\\s]+")
    private const val MIN_MEMBERS_FOR_DENOISE = 5
    private const val MAX_NOISE_COUNT = 2
    private const val MAX_NOISE_PERCENT = 8
    private const val MIN_OWNER_COUNT = 4
    private const val OWNER_RATIO = 4
    private const val MIN_PRIMARY_OWNER_MEMBERS = 3
    private const val MIN_DISPLAY_LEN_TO_SHORTEN = 4
    private const val MIN_COMMON_NAME_NORM_LEN = 2
    private const val MIN_COMMON_NAME_COUNT = 3
    private const val MIN_COMMON_NAME_RATIO = 2

    /** 虽常作为章内称呼出现、但展示优先级应低于真实姓名/小名/外号的排行或泛指称谓。 */
    private val DEMOTED_APPELLATIONS =
        setOf(
            "老头儿",
            "老爷子",
            "老子",
            "你老子",
            "令尊",
            "令尊大人",
            "令兄",
            "大哥",
            "二哥",
            "三哥",
            "小弟",
            "长兄",
            "老大",
            "老二",
            "老三",
            "大少爷",
            "二少爷",
            "三少爷",
            "大尉",
            "上尉先生",
            "被告",
            "预审推事",
            "预审员",
            "见习修士",
            "隐修者",
        )

    private data class NameOwner(
        val personId: PersonId,
        val count: Int,
        val memberCount: Int,
        val isPrimary: Boolean,
    )

    private data class GlobalNameStats(
        val ownersByNorm: Map<String, List<NameOwner>>,
        val sharedSurnames: Set<String>,
        val countsByPerson: Map<PersonId, Map<String, Int>>,
    )

    private data class AggregatedName(
        val norm: String,
        val raw: String,
        val kind: NameKind,
        val count: Int,
        val formalCount: Int,
        val formalOrAliasCount: Int,
        val earliestOrder: Int,
        val sourceChapter: ChapterId,
        val basis: String,
    )

    private data class PreliminaryBuild(
        val personId: PersonId,
        val bindings: List<NameBinding>,
        val displayName: String?,
        val rawCommonName: String?,
    )

    private data class CommonNameTarget(
        val displayName: String,
        val displayNorm: String,
        val displayFaCount: Int,
        val sharedSurnames: Set<String>,
    )

    /** 仅在局部实体中作为 CONTEXT 出现、从未作为稳定称呼出现的规范化名称集合。 */
    fun contextOnlyNormalized(members: List<LocalEntity>): Set<String> {
        val stable = members.flatMap { it.stableNames }.mapTo(mutableSetOf()) { EntityBlocking.normalize(it.name) }
        val context =
            members
                .flatMap { it.names }
                .filter { it.kind == LocalNameKind.CONTEXT }
                .mapTo(mutableSetOf()) { EntityBlocking.normalize(it.name) }
        return context - stable
    }

    /** 一次性为全书所有候选人物生成去噪且按频次排序的名称绑定，以及通过跨人撞名保护的图上常用名。 */
    fun buildAll(drafts: List<PersonBindingDraft>): Map<PersonId, BuiltPersonNames> {
        val stats = buildGlobalStats(drafts)
        val preliminary = drafts.map { draft -> buildPreliminary(draft, stats) }
        val labelOwners = countEffectiveLabels(preliminary)
        return preliminary.associate { item ->
            val safeCommon = resolveCollisionFreeCommonName(item, labelOwners)
            item.personId to BuiltPersonNames(item.bindings, safeCommon)
        }
    }

    private fun countEffectiveLabels(items: List<PreliminaryBuild>): Map<String, Int> {
        val counts = linkedMapOf<String, Int>()
        for (item in items) {
            val effective = item.rawCommonName ?: item.displayName ?: continue
            val norm = EntityBlocking.normalize(effective)
            if (norm.isNotEmpty()) counts[norm] = (counts[norm] ?: 0) + 1
        }
        return counts
    }

    /** 门禁 2（跨人撞名自动回退）：选出的常用名若与全书任一人物的图上展示名重名，则撤销并回退正式名。 */
    private fun resolveCollisionFreeCommonName(
        item: PreliminaryBuild,
        labelOwners: Map<String, Int>,
    ): String? {
        val raw = item.rawCommonName ?: return null
        val norm = EntityBlocking.normalize(raw)
        return raw.takeIf { (labelOwners[norm] ?: 0) <= 1 }
    }

    private fun buildGlobalStats(drafts: List<PersonBindingDraft>): GlobalNameStats {
        val ownersByNorm = linkedMapOf<String, MutableList<NameOwner>>()
        val surnameOwners = linkedMapOf<String, MutableSet<PersonId>>()
        val countsByPerson = linkedMapOf<PersonId, Map<String, Int>>()
        for (draft in drafts) {
            val counts = countStableNorms(draft.members)
            countsByPerson[draft.personId] = counts
            recordOwners(draft, counts, ownersByNorm)
            recordSurname(draft, surnameOwners)
        }
        val sharedSurnames = surnameOwners.filterValues { it.size >= 2 }.keys
        return GlobalNameStats(ownersByNorm, sharedSurnames, countsByPerson)
    }

    private fun countStableNorms(members: List<LocalEntity>): Map<String, Int> {
        val counts = linkedMapOf<String, Int>()
        for (member in members) {
            val seen = mutableSetOf<String>()
            for (local in member.stableNames) {
                val norm = EntityBlocking.normalize(local.name)
                if (norm.isNotEmpty() && seen.add(norm)) {
                    counts[norm] = (counts[norm] ?: 0) + 1
                }
            }
        }
        return counts
    }

    private fun recordOwners(
        draft: PersonBindingDraft,
        counts: Map<String, Int>,
        ownersByNorm: MutableMap<String, MutableList<NameOwner>>,
    ) {
        val memberCount = draft.members.size
        for ((norm, cnt) in counts) {
            val primary = draft.formalKey == norm
            ownersByNorm.getOrPut(norm) { mutableListOf() } += NameOwner(draft.personId, cnt, memberCount, primary)
        }
        val primaryKey = draft.formalKey
        if (primaryKey != null && primaryKey !in counts) {
            ownersByNorm.getOrPut(primaryKey) { mutableListOf() } += NameOwner(draft.personId, 0, memberCount, true)
        }
    }

    private fun recordSurname(
        draft: PersonBindingDraft,
        surnameOwners: MutableMap<String, MutableSet<PersonId>>,
    ) {
        val formal =
            draft.group.formalName
                ?.trim()
                .orEmpty()
        if (!SEGMENT_SEP.containsMatchIn(formal)) return
        val segments = SEGMENT_SEP.split(formal).map(EntityBlocking::normalize).filter(String::isNotEmpty)
        if (segments.size >= 2) {
            surnameOwners.getOrPut(segments.last()) { mutableSetOf() } += draft.personId
        }
    }

    private fun buildPreliminary(
        draft: PersonBindingDraft,
        stats: GlobalNameStats,
    ): PreliminaryBuild {
        val result = mutableListOf<NameBinding>()
        val seenNorm = mutableSetOf<String>()
        val firstChapter = draft.members.first().chapterId
        val contextOnly = contextOnlyNormalized(draft.members)
        val stage2Norms = stage2ConfirmedNorms(draft.group)
        val counts = stats.countsByPerson[draft.personId].orEmpty()

        fun add(
            raw: String,
            kind: NameKind,
            chapterId: ChapterId,
            basis: String,
        ) {
            val name = raw.trim()
            val norm = EntityBlocking.normalize(name)
            if (name.isEmpty() || norm.isEmpty() || norm in contextOnly || !seenNorm.add(norm)) return
            result += NameBinding(name, draft.personId, kind, chapterId, basis.ifBlank { "正文提及" })
        }

        addGroupFormal(draft, firstChapter, ::add)
        val aggregated = aggregateMemberNames(draft, counts, stage2Norms, stats)
        val sorted = sortAggregated(aggregated, stage2Norms, stats.sharedSurnames)
        for (item in sorted) {
            add(item.raw, item.kind, item.sourceChapter, item.basis)
        }
        draft.group.aliases.forEach { add(it, NameKind.ALIAS, firstChapter, "阶段2归并别名") }
        ensurePrimaryBinding(result, draft.personId, draft.members, firstChapter)
        val displayName = resolveDisplayName(result)
        val rawCommon = displayName?.let { selectRawCommonName(it, aggregated, stats.sharedSurnames) }
        return PreliminaryBuild(draft.personId, result, displayName, rawCommon)
    }

    private fun resolveDisplayName(bindings: List<NameBinding>): String? =
        (
            bindings.firstOrNull { it.kind == NameKind.FORMAL }
                ?: bindings.firstOrNull { it.kind == NameKind.STABLE_APPELLATION }
        )?.name

    /** 门禁 1 & 3：从已去噪的候选称呼中挑选显著高频、更短且曾以正式名出现的常用名。 */
    private fun selectRawCommonName(
        displayName: String,
        aggregated: List<AggregatedName>,
        sharedSurnames: Set<String>,
    ): String? {
        if (displayName.length <= MIN_DISPLAY_LEN_TO_SHORTEN) return null
        val displayNorm = EntityBlocking.normalize(displayName)
        val displayFaCount = aggregated.firstOrNull { it.norm == displayNorm }?.formalOrAliasCount ?: 0
        val target = CommonNameTarget(displayName, displayNorm, displayFaCount, sharedSurnames)
        return aggregated
            .filter { isEligibleCommonName(it, target) }
            .minWithOrNull(
                compareBy<AggregatedName>(
                    { -it.formalOrAliasCount },
                    { -it.formalCount },
                    { it.raw.length },
                    { it.earliestOrder },
                ),
            )?.raw
    }

    private fun isEligibleCommonName(
        item: AggregatedName,
        target: CommonNameTarget,
    ): Boolean {
        val validLength = item.norm.length >= MIN_COMMON_NAME_NORM_LEN && item.raw.length < target.displayName.length
        val validKind = item.formalCount >= 1 && !isDemotedAlias(item.norm, item.raw, target.sharedSurnames) && '之' !in item.raw
        val validFreq =
            item.formalOrAliasCount >= MIN_COMMON_NAME_COUNT && item.formalOrAliasCount >= target.displayFaCount * MIN_COMMON_NAME_RATIO
        return item.norm != target.displayNorm && validLength && validKind && validFreq
    }

    private fun stage2ConfirmedNorms(group: ResolvedGroup): Set<String> =
        buildSet {
            group.formalName
                ?.let { EntityBlocking.normalize(it) }
                ?.takeIf(String::isNotEmpty)
                ?.let(::add)
            group.aliases
                .map(EntityBlocking::normalize)
                .filter(String::isNotEmpty)
                .forEach(::add)
        }

    private fun addGroupFormal(
        draft: PersonBindingDraft,
        firstChapter: ChapterId,
        add: (String, NameKind, ChapterId, String) -> Unit,
    ) {
        val formal =
            draft.group.formalName
                ?.trim()
                ?.takeIf(String::isNotEmpty) ?: return
        val formalNorm = EntityBlocking.normalize(formal)
        val memberFormal = findMemberFormal(draft.members, formalNorm)
        val chosen = memberFormal?.second ?: formal
        val src =
            memberFormal?.first
                ?: draft.members
                    .firstOrNull { m -> m.stableNames.any { EntityBlocking.normalize(it.name) == formalNorm } }
                    ?.chapterId ?: firstChapter
        add(chosen, if (memberFormal != null) NameKind.FORMAL else NameKind.STABLE_APPELLATION, src, "阶段2归并")
    }

    private fun findMemberFormal(
        members: List<LocalEntity>,
        targetNorm: String,
    ): Pair<ChapterId, String>? {
        for (member in members) {
            for (local in member.names) {
                if (local.kind == LocalNameKind.FORMAL && EntityBlocking.normalize(local.name) == targetNorm) {
                    return member.chapterId to local.name.trim()
                }
            }
        }
        return null
    }

    private fun aggregateMemberNames(
        draft: PersonBindingDraft,
        counts: Map<String, Int>,
        stage2Norms: Set<String>,
        stats: GlobalNameStats,
    ): List<AggregatedName> {
        val grouped = linkedMapOf<String, MutableList<Pair<LocalEntity, LocalName>>>()
        for (member in draft.members) {
            for (local in member.stableNames) {
                val norm = EntityBlocking.normalize(local.name)
                if (norm.isEmpty()) continue
                if (isCrossPersonNoise(draft, norm, counts[norm] ?: 0, stage2Norms, stats)) continue
                grouped.getOrPut(norm) { mutableListOf() } += member to local
            }
        }
        return grouped.map { (norm, entries) -> toAggregated(norm, entries, counts[norm] ?: 1) }
    }

    /** 仅当某称呼在本人物极偶发（<=2 次且 <8%）、未被阶段 2 确认，且已被另一人物绝对主导时判为跨人误标噪声。 */
    private fun isCrossPersonNoise(
        draft: PersonBindingDraft,
        norm: String,
        count: Int,
        stage2Norms: Set<String>,
        stats: GlobalNameStats,
    ): Boolean {
        val memberCount = draft.members.size
        if (norm in stage2Norms || memberCount < MIN_MEMBERS_FOR_DENOISE) return false
        if (count > MAX_NOISE_COUNT || count * 100 >= memberCount * MAX_NOISE_PERCENT) return false
        val owners = stats.ownersByNorm[norm].orEmpty()
        return owners.any { owner -> isDominantOther(owner, draft.personId, count) }
    }

    private fun isDominantOther(
        owner: NameOwner,
        selfId: PersonId,
        selfCount: Int,
    ): Boolean {
        if (owner.personId == selfId) return false
        val primaryOwned = owner.isPrimary && (owner.count >= 2 || owner.memberCount >= MIN_PRIMARY_OWNER_MEMBERS)
        val stronglyOwned = owner.count >= maxOf(MIN_OWNER_COUNT, selfCount * OWNER_RATIO)
        return primaryOwned || stronglyOwned
    }

    private fun toAggregated(
        norm: String,
        entries: List<Pair<LocalEntity, LocalName>>,
        count: Int,
    ): AggregatedName {
        val bestKind = entries.minOf { (_, local) -> kindPriority(local.kind) }
        val kind = nameKindFromPriority(bestKind)
        val bestRaw = pickPreferredRaw(entries, bestKind)
        val formalCount = entries.filter { (_, local) -> local.kind == LocalNameKind.FORMAL }.mapTo(mutableSetOf()) { it.first.ref }.size
        val faCount =
            entries
                .filter { (_, local) -> local.kind == LocalNameKind.FORMAL || local.kind == LocalNameKind.ALIAS }
                .mapTo(mutableSetOf()) { it.first.ref }
                .size
        val firstMember = entries.first().first
        val basis =
            entries
                .firstNotNullOfOrNull { (m, _) -> m.role?.trim()?.takeIf(String::isNotEmpty) }
                ?: "第${firstMember.chapterOrder}章提及"
        return AggregatedName(norm, bestRaw, kind, count, formalCount, faCount, firstMember.chapterOrder, firstMember.chapterId, basis)
    }

    private fun pickPreferredRaw(
        entries: List<Pair<LocalEntity, LocalName>>,
        bestKindPriority: Int,
    ): String {
        val bestEntries = entries.filter { (_, local) -> kindPriority(local.kind) == bestKindPriority }
        val freqByRaw = linkedMapOf<String, Int>()
        for ((_, local) in bestEntries) {
            val clean = local.name.trim()
            if (clean.isNotEmpty()) freqByRaw[clean] = (freqByRaw[clean] ?: 0) + 1
        }
        return freqByRaw.maxByOrNull { it.value }?.key ?: entries
            .first()
            .second.name
            .trim()
    }

    private fun sortAggregated(
        items: List<AggregatedName>,
        stage2Norms: Set<String>,
        sharedSurnames: Set<String>,
    ): List<AggregatedName> =
        items.sortedWith(
            compareBy<AggregatedName>(
                { if (isDemotedAlias(it.norm, it.raw, sharedSurnames)) 1 else 0 },
                { -it.count },
                { if (it.kind == NameKind.STABLE_APPELLATION) 1 else 0 },
                { if (it.norm in stage2Norms) 0 else 1 },
                { it.earliestOrder },
            ),
        )

    private fun isDemotedAlias(
        norm: String,
        raw: String,
        sharedSurnames: Set<String>,
    ): Boolean =
        EntityBlocking.isGenericName(norm) ||
            norm in DEMOTED_APPELLATIONS ||
            norm in sharedSurnames ||
            '的' in raw

    private fun kindPriority(kind: LocalNameKind): Int =
        when (kind) {
            LocalNameKind.FORMAL -> 0
            LocalNameKind.ALIAS -> 1
            LocalNameKind.APPELLATION -> 2
            LocalNameKind.CONTEXT -> 3
        }

    private fun nameKindFromPriority(priority: Int): NameKind =
        when (priority) {
            0 -> NameKind.FORMAL
            1 -> NameKind.ALIAS
            else -> NameKind.STABLE_APPELLATION
        }

    private fun ensurePrimaryBinding(
        result: MutableList<NameBinding>,
        personId: PersonId,
        members: List<LocalEntity>,
        firstChapter: ChapterId,
    ) {
        if (result.any { it.kind != NameKind.ALIAS }) return
        val fallback =
            result.firstOrNull()?.name
                ?: members.firstNotNullOfOrNull { it.stableNames.firstOrNull()?.name }
                ?: return
        result.add(0, NameBinding(fallback.trim(), personId, NameKind.STABLE_APPELLATION, firstChapter, "正文稳定称呼"))
    }
}
