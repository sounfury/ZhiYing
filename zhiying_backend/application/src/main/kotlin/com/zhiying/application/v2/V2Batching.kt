// V2 长篇有界分批调度器：支持取消传播的并发执行、超大歧义簇层级归并、调和分批与社区引导势力分批合并。
package com.zhiying.application.v2

import com.zhiying.application.llm.ModelCallControl
import com.zhiying.application.llm.ModelCallStats
import com.zhiying.domain.affiliations.AffiliationGroup
import com.zhiying.domain.affiliations.Affiliations
import com.zhiying.domain.affiliations.GroupId
import com.zhiying.domain.affiliations.Membership
import com.zhiying.domain.identity.PersonId
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.relations.RelationTypeLibrary
import com.zhiying.domain.revision.AnalysisRevision
import com.zhiying.domain.v2.EntityBlocking
import com.zhiying.domain.v2.EntityCluster
import com.zhiying.domain.v2.EntityPreFolder
import com.zhiying.domain.v2.LocalEntity
import com.zhiying.domain.v2.LocalName
import com.zhiying.domain.v2.LocalNameKind
import com.zhiying.domain.v2.LocalVerdict
import com.zhiying.domain.v2.PersonCommunity
import com.zhiying.domain.v2.ResolvedGroup
import com.zhiying.domain.v2.TermMapping
import org.apache.commons.logging.LogFactory
import java.util.concurrent.Callable
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors

/** V2 阶段 2/3 有界分批与合并辅助工具，确保长篇小说每次请求的实体、关系和摘要均受预算约束。 */
internal object V2Batching {
    private val log = LogFactory.getLog(V2Batching::class.java)
    private const val MAX_HIERARCHY_ROUNDS = 4
    private const val MIN_SPLIT_BATCH_ENTITIES = 4
    private const val MAX_TERMS_PER_BATCH = 25
    private const val MAX_UNCERTAIN_PER_BATCH = 25
    private const val MAX_FACTION_PERSONS = 45
    private const val MAX_FACTION_COMMUNITIES = 8
    private const val MAX_FACTION_SUMMARIES = 30
    private const val MAX_BRIDGE_PERSONS = 12
    private const val MAX_SUMMARY_RELS = 5
    private val RETRYABLE_FAILURE_MARKERS =
        listOf("TIMEOUT", "RATE_LIMITED", "NETWORK", "PROVIDER_ERROR", "UNEXPECTED_REPLY")

    /** 有界在途并发执行：任意批次失败或收到取消信号后立即停止派发剩余批次并中断在途任务。 */
    fun <I, O> runBounded(
        items: List<I>,
        concurrency: Int,
        control: ModelCallControl,
        work: (I) -> O,
    ): List<O> {
        if (items.isEmpty()) return emptyList()
        if (control.cancel.isCancelled()) throw CancellationException("任务已取消")
        if (items.size == 1 || concurrency <= 1) return runSequential(items, control, work)
        return runParallel(items, minOf(concurrency, items.size), control, work)
    }

    private fun <I, O> runSequential(
        items: List<I>,
        control: ModelCallControl,
        work: (I) -> O,
    ): List<O> =
        items.map { item ->
            if (control.cancel.isCancelled()) throw CancellationException("任务已取消")
            work(item)
        }

    private fun <I, O> runParallel(
        items: List<I>,
        limit: Int,
        control: ModelCallControl,
        work: (I) -> O,
    ): List<O> {
        val pool = Executors.newFixedThreadPool(limit)
        val completion = ExecutorCompletionService<Pair<Int, O>>(pool)
        val results = arrayOfNulls<Any>(items.size)
        var nextIndex = 0
        var inFlight = 0
        try {
            while (nextIndex < items.size || inFlight > 0) {
                while (inFlight < limit && nextIndex < items.size && !control.cancel.isCancelled()) {
                    val idx = nextIndex++
                    val item = items[idx]
                    completion.submit(Callable { idx to work(item) })
                    inFlight++
                }
                if (inFlight == 0) throw CancellationException("任务已取消")
                val (idx, value) = takeResult(completion)
                inFlight--
                results[idx] = value
                if (control.cancel.isCancelled()) throw CancellationException("任务已取消")
            }
            @Suppress("UNCHECKED_CAST")
            return results.map { it as O }
        } finally {
            pool.shutdownNow()
            pool.close()
        }
    }

    private fun <O> takeResult(completion: ExecutorCompletionService<Pair<Int, O>>): Pair<Int, O> =
        try {
            completion.take().get()
        } catch (e: ExecutionException) {
            throw (e.cause ?: e)
        }

    /** 拆分并按批次打包阶段 2 歧义簇：先做确定性同名预折合，单代表直接放行，超大簇按名称排序分层归并。 */
    fun resolveAmbiguous(
        ambiguous: List<EntityCluster>,
        relationSummary: Map<String, List<String>>,
        control: ModelCallControl,
        config: V2Config,
        resolver: V2EntityResolver,
    ): Pair<List<ResolvedGroup>, ModelCallStats> {
        val maxEntities = config.entityBatchMaxEntities
        val groups = mutableListOf<ResolvedGroup>()
        val foldedSummaries = linkedMapOf<String, List<String>>()
        val allOrigins = linkedMapOf<String, Set<String>>()
        val toResolve = mutableListOf<EntityCluster>()
        for (raw in ambiguous) {
            val folded = EntityPreFolder.fold(raw, relationSummary)
            allOrigins.putAll(folded.originByRef)
            foldedSummaries.putAll(folded.relationSummary)
            if (folded.cluster.entities.size == 1) {
                singleEntityGroup(folded.cluster.entities.first(), folded.originByRef)?.let { groups += it }
            } else {
                toResolve += folded.cluster
            }
        }
        val (oversized, normal) = toResolve.partition { it.entities.size > maxEntities }
        val normalBatches = packNormalClusters(normal, maxEntities)
        log.info(
            "阶段二归并开始：原始歧义簇 ${ambiguous.size}（${ambiguous.sumOf { it.entities.size }} 实体）" +
                "→ 预折合后待裁决 ${toResolve.size} 簇（${toResolve.sumOf { it.entities.size }} 代表，" +
                "普通批 ${normalBatches.size}，超大簇 ${oversized.size}：${oversized.map { it.entities.size }}）",
        )
        var stats = ModelCallStats()
        val normalResults =
            runBounded(normalBatches, config.concurrency, control) { batch ->
                resolveBatchSafely(batch, foldedSummaries, control, resolver)
            }
        for (res in normalResults) {
            groups += expandGroups(res.groups, allOrigins)
            stats += res.stats
        }
        for (large in oversized) {
            val (largeGroups, largeStats) = resolveLargeCluster(large, foldedSummaries, control, config, resolver)
            groups += expandGroups(largeGroups, allOrigins)
            stats += largeStats
        }
        log.info("阶段二归并完成：产出 ${groups.size} 人物组，请求 ${stats.requests} 次，token ${stats.usage.total}")
        return groups to stats
    }

    /** 超大歧义簇分段裁决并生成代表实体逐轮归并：奇轮按正向主名、偶轮按反向主名切片，保证至少尝试不同方向并保留未归属语境实体。 */
    private fun resolveLargeCluster(
        cluster: EntityCluster,
        relationSummary: Map<String, List<String>>,
        control: ModelCallControl,
        config: V2Config,
        resolver: V2EntityResolver,
    ): Pair<List<ResolvedGroup>, ModelCallStats> {
        val maxEntities = config.entityBatchMaxEntities
        var currentEntities = cluster.entities
        var originByRef = currentEntities.associate { it.ref to setOf(it.ref) }
        var currentSummary = relationSummary
        var totalStats = ModelCallStats()
        var consecutiveStagnant = 0
        for (round in 1..MAX_HIERARCHY_ROUNDS) {
            val slices = sliceForRound(cluster, currentEntities, currentSummary, maxEntities, round)
            val batchResults =
                runBounded(slices, config.concurrency, control) { sub ->
                    resolveBatchSafely(listOf(sub), currentSummary, control, resolver)
                }
            val roundGroups = batchResults.flatMap { it.groups }
            totalStats = batchResults.fold(totalStats) { acc, r -> acc + r.stats }
            log.info("阶段二超大簇 ${cluster.id} 第 $round 轮：${currentEntities.size} 代表 / ${slices.size} 批 → ${roundGroups.size} 组")
            val claimed = roundGroups.flatMapTo(mutableSetOf()) { it.memberRefs }
            val unclaimedCtx = currentEntities.count { it.ref !in claimed && it.stableNames.isEmpty() }
            val stagnant = roundGroups.size + unclaimedCtx >= currentEntities.size
            consecutiveStagnant = if (stagnant) consecutiveStagnant + 1 else 0
            val stop =
                slices.size <= 1 || consecutiveStagnant >= 2 || round == MAX_HIERARCHY_ROUNDS ||
                    (stagnant && sameNextPartition(slices, currentEntities, currentSummary, maxEntities, round))
            if (stop) return expandGroups(roundGroups, originByRef) to totalStats
            if (!stagnant) {
                val promoted = promoteRepresentatives(cluster.id, round, roundGroups, currentEntities, originByRef, currentSummary)
                currentEntities = promoted.first
                originByRef = promoted.second
                currentSummary = promoted.third
            }
        }
        return emptyList<ResolvedGroup>() to totalStats
    }

    private fun sliceForRound(
        cluster: EntityCluster,
        entities: List<LocalEntity>,
        summary: Map<String, List<String>>,
        maxEntities: Int,
        round: Int,
    ): List<EntityCluster> {
        val ordered = EntityPreFolder.sortForSlicing(entities, summary, reverseName = round % 2 == 0)
        return EntityPreFolder.buildBalancedSlices(ordered, maxEntities).mapIndexed { idx, slice ->
            EntityCluster("${cluster.id}_r${round}s${idx + 1}", slice, cluster.reasons)
        }
    }

    private fun sameNextPartition(
        slices: List<EntityCluster>,
        currentEntities: List<LocalEntity>,
        currentSummary: Map<String, List<String>>,
        maxEntities: Int,
        round: Int,
    ): Boolean {
        val currentPartition = slices.map { c -> c.entities.mapTo(mutableSetOf()) { it.ref } }.toSet()
        val nextOrdered = EntityPreFolder.sortForSlicing(currentEntities, currentSummary, reverseName = (round + 1) % 2 == 0)
        val nextPartition =
            EntityPreFolder.buildBalancedSlices(nextOrdered, maxEntities).map { s -> s.mapTo(mutableSetOf()) { it.ref } }.toSet()
        return currentPartition == nextPartition
    }

    /** 单批实体归并容错：遇瞬时超时或回复异常时拆半重试一次，仍失败则退化保留批内代表组，避免单批抖动中断整书。 */
    private fun resolveBatchSafely(
        clusters: List<EntityCluster>,
        relationSummary: Map<String, List<String>>,
        control: ModelCallControl,
        resolver: V2EntityResolver,
        canSplit: Boolean = true,
    ): EntityBatchResult =
        try {
            resolver.resolve(clusters, relationSummary, control)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (control.cancel.isCancelled() || !isRetryableBatchError(e)) throw e
            val total = clusters.sumOf { it.entities.size }
            if (canSplit && total >= MIN_SPLIT_BATCH_ENTITIES) {
                log.warn("阶段二批次（$total 实体）调用异常，拆半重试：${e.message}")
                val (left, right) = splitBatchInHalf(clusters)
                val l = resolveBatchSafely(left, relationSummary, control, resolver, canSplit = false)
                val r = resolveBatchSafely(right, relationSummary, control, resolver, canSplit = false)
                EntityBatchResult(l.groups + r.groups, l.stats + r.stats)
            } else {
                log.warn("阶段二批次（$total 实体）重试后仍失败，退化保留预折合代表组：${e.message}")
                EntityBatchResult(clusters.flatMap { c -> c.entities.mapNotNull(::fallbackGroup) }, ModelCallStats())
            }
        }

    private fun isRetryableBatchError(error: Exception): Boolean {
        val msg = error.message.orEmpty()
        return RETRYABLE_FAILURE_MARKERS.any { it in msg }
    }

    private fun splitBatchInHalf(clusters: List<EntityCluster>): Pair<List<EntityCluster>, List<EntityCluster>> {
        if (clusters.size > 1) {
            val mid = clusters.size / 2
            return clusters.subList(0, mid) to clusters.subList(mid, clusters.size)
        }
        val only = clusters.first()
        val mid = only.entities.size / 2
        val left = EntityCluster("${only.id}_a", only.entities.subList(0, mid), only.reasons)
        val right = EntityCluster("${only.id}_b", only.entities.subList(mid, only.entities.size), only.reasons)
        return listOf(left) to listOf(right)
    }

    private fun singleEntityGroup(
        entity: LocalEntity,
        originByRef: Map<String, Set<String>>,
    ): ResolvedGroup? {
        val base = fallbackGroup(entity) ?: return null
        val expanded = originByRef[entity.ref].orEmpty()
        return if (expanded.isEmpty()) null else base.copy(memberRefs = expanded)
    }

    private fun fallbackGroup(entity: LocalEntity): ResolvedGroup? {
        val formal =
            entity.stableNames
                .firstOrNull()
                ?.name
                ?.trim()
                ?.takeIf(String::isNotEmpty) ?: return null
        val aliases =
            entity.stableNames
                .map { it.name.trim() }
                .filter { it.isNotEmpty() && it != formal }
                .distinct()
        return ResolvedGroup(
            formalName = formal,
            aliases = aliases,
            gender = entity.gender,
            profile = entity.role,
            memberRefs = setOf(entity.ref),
        )
    }

    private fun promoteRepresentatives(
        clusterId: String,
        round: Int,
        groups: List<ResolvedGroup>,
        entities: List<LocalEntity>,
        originByRef: Map<String, Set<String>>,
        relationSummary: Map<String, List<String>>,
    ): Triple<List<LocalEntity>, Map<String, Set<String>>, Map<String, List<String>>> {
        val entityByRef = entities.associateBy { it.ref }
        val nextEntities = mutableListOf<LocalEntity>()
        val nextOrigins = linkedMapOf<String, Set<String>>()
        val nextSummary = linkedMapOf<String, List<String>>()
        groups.forEachIndexed { idx, group ->
            val members = group.memberRefs.mapNotNull { entityByRef[it] }.sortedBy { it.chapterOrder }
            if (members.isEmpty()) return@forEachIndexed
            val repRef = "$clusterId#r${round}g${idx + 1}"
            val expanded = group.memberRefs.flatMapTo(linkedSetOf()) { originByRef[it].orEmpty() }
            val names = buildRepresentativeNames(group, members)
            val first = members.first()
            nextEntities +=
                LocalEntity(repRef, "r${round}g${idx + 1}", first.chapterId, first.chapterOrder, names, group.gender, group.profile)
            nextOrigins[repRef] = expanded
            nextSummary[repRef] =
                group.memberRefs
                    .flatMap { relationSummary[it].orEmpty() }
                    .distinct()
                    .take(MAX_SUMMARY_RELS)
        }
        val claimed = groups.flatMapTo(mutableSetOf()) { it.memberRefs }
        for (entity in entities) {
            if (entity.ref !in claimed && entity.stableNames.isEmpty()) {
                nextEntities += entity
                nextOrigins[entity.ref] = originByRef[entity.ref].orEmpty()
                nextSummary[entity.ref] = relationSummary[entity.ref].orEmpty()
            }
        }
        return Triple(nextEntities, nextOrigins, nextSummary)
    }

    private fun buildRepresentativeNames(
        group: ResolvedGroup,
        members: List<LocalEntity>,
    ): List<LocalName> {
        val list = mutableListOf<LocalName>()
        val hasFormal = members.any { it.hasFormalName }
        val formal =
            group.formalName?.trim()?.takeIf { it.isNotEmpty() }
                ?: members.firstNotNullOfOrNull { it.stableNames.firstOrNull()?.name }
        if (formal != null) list += LocalName(formal, if (hasFormal) LocalNameKind.FORMAL else LocalNameKind.APPELLATION)
        group.aliases.map { it.trim() }.filter { it.isNotEmpty() && it != formal }.distinct().forEach {
            list += LocalName(it, LocalNameKind.ALIAS)
        }
        return list.ifEmpty { members.first().names }
    }

    private fun expandGroups(
        groups: List<ResolvedGroup>,
        originByRef: Map<String, Set<String>>,
    ): List<ResolvedGroup> =
        groups.mapNotNull { group ->
            val expanded = group.memberRefs.flatMapTo(linkedSetOf()) { originByRef[it].orEmpty() }
            if (expanded.isEmpty()) null else group.copy(memberRefs = expanded)
        }

    private fun packNormalClusters(
        clusters: List<EntityCluster>,
        maxEntities: Int,
    ): List<List<EntityCluster>> {
        val batches = mutableListOf<List<EntityCluster>>()
        var current = mutableListOf<EntityCluster>()
        var count = 0
        for (c in clusters) {
            if (current.isNotEmpty() && count + c.entities.size > maxEntities) {
                batches += current
                current = mutableListOf()
                count = 0
            }
            current += c
            count += c.entities.size
        }
        if (current.isNotEmpty()) batches += current
        return batches
    }

    /** 阶段 3 关系调和分批：未知称谓与未决关系均受单批上限约束，小书仍合并为单次请求。 */
    fun runReconcileBatches(
        unknownTerms: List<UnknownTermSample>,
        uncertain: List<UncertainRelationSample>,
        library: RelationTypeLibrary,
        control: ModelCallControl,
        concurrency: Int,
        synthesizer: V2GraphSynthesizer,
    ): ReconcileResult {
        if (unknownTerms.isEmpty() && uncertain.isEmpty()) return ReconcileResult(emptyMap(), emptyMap(), ModelCallStats())
        val termChunks = unknownTerms.chunked(MAX_TERMS_PER_BATCH)
        val uncertainChunks = uncertain.chunked(MAX_UNCERTAIN_PER_BATCH)
        val count = maxOf(termChunks.size, uncertainChunks.size)
        val batches =
            (0 until count).map { i ->
                termChunks.getOrElse(i) { emptyList() } to uncertainChunks.getOrElse(i) { emptyList() }
            }
        val results =
            runBounded(batches, concurrency, control) { (terms, items) ->
                synthesizer.reconcile(terms, items, library, control)
            }
        val mergedTerms = linkedMapOf<String, TermMapping>()
        val mergedVerdicts = linkedMapOf<String, Pair<LocalVerdict, String>>()
        var stats = ModelCallStats()
        for (r in results) {
            mergedTerms.putAll(r.termMappings)
            mergedVerdicts.putAll(r.verdictOverrides)
            stats += r.stats
        }
        return ReconcileResult(mergedTerms, mergedVerdicts, stats)
    }

    /** 阶段 3 按社区分批归纳势力并合并同名团体：小书保持单次请求，长篇避免全量上下文膨胀。 */
    fun runFactionBatches(
        revision: AnalysisRevision,
        communities: List<PersonCommunity>,
        chapters: List<Chapter>,
        summaries: List<Pair<Int, String>>,
        control: ModelCallControl,
        concurrency: Int,
        synthesizer: V2GraphSynthesizer,
    ): FactionResult {
        val requests = buildFactionRequests(revision, communities, chapters, summaries)
        if (requests.isEmpty()) return FactionResult(Affiliations(emptyList(), emptyList()), ModelCallStats())
        val results = runBounded(requests, concurrency, control) { req -> synthesizer.induceFactions(req, control) }
        val stats = results.fold(ModelCallStats()) { acc, r -> acc + r.stats }
        return FactionResult(mergeAffiliations(results.map { it.affiliations }), stats)
    }

    internal fun buildFactionRequests(
        revision: AnalysisRevision,
        communities: List<PersonCommunity>,
        chapters: List<Chapter>,
        summaries: List<Pair<Int, String>>,
    ): List<FactionRequest> {
        val bounded = splitOversizedCommunities(communities, revision)
        val batches = packCommunities(bounded)
        if (batches.size <= 1) {
            val sampledSummaries = sampleSummaries(summaries, MAX_FACTION_SUMMARIES)
            return listOf(FactionRequest(bounded, revision.persons, revision.occurrences, revision.types, sampledSummaries, chapters))
        }
        val personsById = revision.personsById
        val chapterOrder = revision.chapterNumbers()
        return batches.map { batchComms ->
            val coreIds = batchComms.flatMapTo(linkedSetOf()) { it.members }
            val bridgeIds = selectBridgePersons(coreIds, revision)
            val allIds = coreIds + bridgeIds
            val batchPersons = allIds.mapNotNull { personsById[it] }
            val batchOccs = revision.occurrences.filter { it.admitted && it.key.first in allIds && it.key.second in allIds }
            val relevantOrders =
                coreIds.flatMapTo(mutableSetOf()) { pid ->
                    revision.appearances[pid].orEmpty().mapNotNull { chapterOrder[it] }
                }
            val relevantSummaries = summaries.filter { it.first in relevantOrders }.ifEmpty { summaries }
            FactionRequest(
                batchComms,
                batchPersons,
                batchOccs,
                revision.types,
                sampleSummaries(relevantSummaries, MAX_FACTION_SUMMARIES),
                chapters,
            )
        }
    }

    private fun splitOversizedCommunities(
        communities: List<PersonCommunity>,
        revision: AnalysisRevision,
    ): List<PersonCommunity> {
        val degree = mutableMapOf<PersonId, Int>()
        for (occ in revision.occurrences) {
            if (!occ.admitted) continue
            degree.merge(occ.key.first, 1, Int::plus)
            degree.merge(occ.key.second, 1, Int::plus)
        }
        val result = mutableListOf<PersonCommunity>()
        var nextId = 1
        for (c in communities) {
            if (c.members.size <= MAX_FACTION_PERSONS) {
                result += PersonCommunity(nextId++, c.members)
            } else {
                val sorted = c.members.sortedByDescending { degree[it] ?: 0 }
                for (slice in sorted.chunked(MAX_FACTION_PERSONS)) {
                    result += PersonCommunity(nextId++, slice)
                }
            }
        }
        return result
    }

    private fun packCommunities(communities: List<PersonCommunity>): List<List<PersonCommunity>> {
        val batches = mutableListOf<List<PersonCommunity>>()
        var current = mutableListOf<PersonCommunity>()
        var persons = 0
        for (c in communities) {
            if (current.isNotEmpty() && (persons + c.members.size > MAX_FACTION_PERSONS || current.size >= MAX_FACTION_COMMUNITIES)) {
                batches += current
                current = mutableListOf()
                persons = 0
            }
            current += c
            persons += c.members.size
        }
        if (current.isNotEmpty()) batches += current
        return batches
    }

    private fun selectBridgePersons(
        coreIds: Set<PersonId>,
        revision: AnalysisRevision,
    ): Set<PersonId> {
        val counts = mutableMapOf<PersonId, Int>()
        for (occ in revision.occurrences) {
            if (!occ.admitted) continue
            val aIn = occ.key.first in coreIds
            val bIn = occ.key.second in coreIds
            if (aIn && !bIn) {
                counts.merge(occ.key.second, 1, Int::plus)
            } else if (bIn && !aIn) {
                counts.merge(occ.key.first, 1, Int::plus)
            }
        }
        return counts.entries
            .sortedByDescending { it.value }
            .take(MAX_BRIDGE_PERSONS)
            .mapTo(linkedSetOf()) { it.key }
    }

    private fun sampleSummaries(
        summaries: List<Pair<Int, String>>,
        limit: Int,
    ): List<Pair<Int, String>> {
        if (summaries.size <= limit) return summaries
        val step = (summaries.size - 1).toDouble() / (limit - 1)
        return (0 until limit).map { i -> summaries[(i * step).toInt()] }.distinctBy { it.first }
    }

    /** 合并多个社区批次产出的同名团体并去重成员。 */
    private fun mergeAffiliations(parts: List<Affiliations>): Affiliations {
        if (parts.size == 1) return parts.single()
        val groupByNorm = linkedMapOf<String, AffiliationGroup>()
        val idRemap = mutableMapOf<Pair<Int, GroupId>, GroupId>()
        val memberships = mutableListOf<Membership>()
        val seenMember = mutableSetOf<Pair<GroupId, PersonId>>()
        parts.forEachIndexed { batchIdx, aff ->
            for (g in aff.groups) {
                val norm = EntityBlocking.normalize(g.name).ifEmpty { g.name.trim() }
                val canonical =
                    groupByNorm.getOrPut(norm) {
                        AffiliationGroup(GroupId("v2g-${groupByNorm.size + 1}"), g.name, g.nameSource)
                    }
                idRemap[batchIdx to g.id] = canonical.id
            }
            for (m in aff.memberships) {
                val gid = idRemap[batchIdx to m.group] ?: continue
                if (seenMember.add(gid to m.person)) memberships += m.copy(group = gid)
            }
        }
        val activeIds = memberships.mapTo(mutableSetOf()) { it.group }
        return Affiliations(groupByNorm.values.filter { it.id in activeIds }, memberships)
    }
}
