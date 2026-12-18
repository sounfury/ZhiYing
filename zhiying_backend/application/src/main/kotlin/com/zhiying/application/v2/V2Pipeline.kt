// V2 三阶段分析流水线：无状态小块并行抽取 → 多信号全局实体与别名归并 → 关系演化汇总与社区引导势力归纳。
package com.zhiying.application.v2

import com.zhiying.application.diagnostics.ModelFailure
import com.zhiying.application.llm.ModelCallControl
import com.zhiying.application.llm.ModelCallStats
import com.zhiying.domain.affiliations.Affiliations
import com.zhiying.domain.identity.Gender
import com.zhiying.domain.identity.Person
import com.zhiying.domain.identity.PersonId
import com.zhiying.domain.library.BookId
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.relations.BuiltInRelationTypes
import com.zhiying.domain.relations.RelationOccurrence
import com.zhiying.domain.relations.RelationTypeId
import com.zhiying.domain.relations.RelationTypeLibrary
import com.zhiying.domain.revision.AnalysisRevision
import com.zhiying.domain.v2.ChapterChunker
import com.zhiying.domain.v2.ChunkObservation
import com.zhiying.domain.v2.CommunityDetection
import com.zhiying.domain.v2.EntityBlocking
import com.zhiying.domain.v2.EntityCluster
import com.zhiying.domain.v2.LocalEntity
import com.zhiying.domain.v2.LocalRelation
import com.zhiying.domain.v2.LocalVerdict
import com.zhiying.domain.v2.PersonCommunity
import com.zhiying.domain.v2.RelationArc
import com.zhiying.domain.v2.ResolvedGroup
import com.zhiying.domain.v2.TermMapping
import com.zhiying.domain.v2.TextChunk
import com.zhiying.domain.v2.V2Assembler
import org.springframework.stereotype.Service
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** 阶段 1 单块抽取结果。 */
sealed interface V2ExtractOutcome {
    val stats: ModelCallStats

    data class Success(
        val observation: ChunkObservation,
        override val stats: ModelCallStats,
    ) : V2ExtractOutcome

    /** 截断或无法解析 JSON，可由编排层对小块二分重试。 */
    data class Malformed(
        val reason: String,
        override val stats: ModelCallStats,
    ) : V2ExtractOutcome

    /** 鉴权、限流、预算耗尽、取消等不可通过切块恢复的失败。 */
    data class Failed(
        val failure: ModelFailure,
        val message: String,
        override val stats: ModelCallStats,
    ) : V2ExtractOutcome
}

/** 阶段 2 单批实体裁决结果。 */
data class EntityBatchResult(
    val groups: List<ResolvedGroup>,
    val stats: ModelCallStats,
)

/** 阶段 3 未知称谓的样例上下文。 */
data class UnknownTermSample(
    val term: String,
    val directedHint: Boolean?,
    val examples: List<String>,
)

/** 阶段 3 待裁决的未决关系上下文。 */
data class UncertainRelationSample(
    val relationId: String,
    val chapterOrder: Int,
    val personName: String,
    val ofName: String,
    val term: String,
    val note: String,
)

/** 阶段 3 关系归并结果。 */
data class ReconcileResult(
    val termMappings: Map<String, TermMapping>,
    val verdictOverrides: Map<String, Pair<LocalVerdict, String>>,
    val stats: ModelCallStats,
)

/** 阶段 3 势力归纳输入。 */
data class FactionRequest(
    val communities: List<PersonCommunity>,
    val persons: List<Person>,
    val occurrences: List<RelationOccurrence>,
    val library: RelationTypeLibrary,
    val summaries: List<Pair<Int, String>>,
    val chapters: List<Chapter>,
)

/** 阶段 3 势力归纳结果。 */
data class FactionResult(
    val affiliations: Affiliations,
    val stats: ModelCallStats,
)

/** 阶段 1 端口：无状态单块抽取。 */
interface V2ChunkExtractor {
    fun extract(
        chunk: TextChunk,
        library: RelationTypeLibrary,
        control: ModelCallControl,
    ): V2ExtractOutcome
}

/** 阶段 2 端口：多信号候选簇的全局身份与别名归并。 */
interface V2EntityResolver {
    fun resolve(
        clusters: List<EntityCluster>,
        relationSummaryByRef: Map<String, List<String>>,
        control: ModelCallControl,
    ): EntityBatchResult
}

/** 阶段 3 端口：未知称谓/未决关系批量裁决与社区引导势力归纳。 */
interface V2GraphSynthesizer {
    fun reconcile(
        unknownTerms: List<UnknownTermSample>,
        uncertain: List<UncertainRelationSample>,
        library: RelationTypeLibrary,
        control: ModelCallControl,
    ): ReconcileResult

    fun induceFactions(
        request: FactionRequest,
        control: ModelCallControl,
    ): FactionResult
}

/** V2 流水线运行参数。 */
data class V2Config(
    val maxChunkChars: Int = TextChunk.DEFAULT_MAX_CHARS,
    val overlapChars: Int = TextChunk.DEFAULT_OVERLAP_CHARS,
    val concurrency: Int = 4,
    val entityBatchMaxEntities: Int = 18,
    val includeFactions: Boolean = true,
) {
    fun chunks(
        chapter: Chapter,
        control: ModelCallControl,
    ): List<TextChunk> {
        val limit = control.prompts?.parameter("chunk_max_chars")?.toInt() ?: maxChunkChars
        return ChapterChunker.chunk(chapter, limit, overlapChars)
    }
}

data class V2ChapterResult(
    val observations: List<ChunkObservation>,
    val costs: List<V2ChunkCost>,
    val stats: ModelCallStats,
) {
    val newPersons: List<String> get() =
        observations
            .flatMap { it.entities }
            .mapNotNull { it.stableNames.firstOrNull()?.name }
            .distinct()
            .take(MAX_PREVIEW_PERSONS)

    private companion object {
        const val MAX_PREVIEW_PERSONS = 5
    }
}

data class V2Merged(
    val revision: AnalysisRevision,
    val entityStats: ModelCallStats,
    val reconcileStats: ModelCallStats,
    val ambiguousClusters: Int,
    val selfLoopsDropped: Int,
)

data class V2Final(
    val revision: AnalysisRevision,
    val communities: List<PersonCommunity>,
    val factionStats: ModelCallStats,
)

/** 单块执行明细，用于对照每个块的耗时与 token。 */
data class V2ChunkCost(
    val chunkId: String,
    val chapterOrder: Int,
    val chars: Int,
    val requests: Int,
    val inputTokens: Int,
    val outputTokens: Int,
    val elapsedMs: Long,
    val splits: Int,
    val entities: Int,
    val relations: Int,
)

/** 分阶段统计。 */
data class V2StageStats(
    val stage1: ModelCallStats,
    val stage2: ModelCallStats,
    val stage3Reconcile: ModelCallStats,
    val stage3Factions: ModelCallStats,
    val wallMs: Long,
) {
    val total: ModelCallStats get() = stage1 + stage2 + stage3Reconcile + stage3Factions
}

/** V2 完整运行结果。 */
data class V2PipelineResult(
    val revision: AnalysisRevision,
    val timelines: List<RelationArc>,
    val communities: List<PersonCommunity>,
    val chunkCosts: List<V2ChunkCost>,
    val stats: V2StageStats,
    val ambiguousClusters: Int,
    val selfLoopsDropped: Int,
)

/** V2 三阶段编排器：无状态并发抽取、多信号全局归并、时间线与社区势力装配。 */
@Service
class V2Pipeline(
    private val extractor: V2ChunkExtractor,
    private val resolver: V2EntityResolver,
    private val synthesizer: V2GraphSynthesizer,
) {
    fun run(
        bookId: BookId,
        chapters: List<Chapter>,
        control: ModelCallControl,
        config: V2Config = V2Config(),
    ): V2PipelineResult {
        val started = System.nanoTime()
        val results = mutableMapOf<ChapterId, V2ChapterResult>()
        extractChapters(chapters, control, config) { chapter, outcome -> results[chapter.id] = outcome.getOrThrow() }
        val ordered = chapters.map { results.getValue(it.id) }
        val observations = ordered.flatMap { it.observations }
        val merged = merge(bookId, chapters, observations, control, config)
        val summaries =
            ordered.mapIndexed { index, result ->
                chapters[index].order to result.observations.joinToString(" ") { it.summary }
            }
        val final = induceFactions(merged.revision, chapters, summaries, control, config)
        val wallMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
        val readingStats = ordered.fold(ModelCallStats()) { acc, result -> acc + result.stats }
        val stats = V2StageStats(readingStats, merged.entityStats, merged.reconcileStats, final.factionStats, wallMs)
        return V2PipelineResult(
            final.revision,
            final.revision.timelines,
            final.communities,
            ordered.flatMap { it.costs },
            stats,
            merged.ambiguousClusters,
            merged.selfLoopsDropped,
        )
    }

    private data class ChunkResult(
        val observations: List<ChunkObservation>,
        val cost: V2ChunkCost,
        val stats: ModelCallStats,
        val chunkIndex: Int,
    )

    private class ExtractionFailure(
        val failure: ModelFailure,
        message: String,
    ) : IllegalStateException(message)

    private class ChapterExtractState(
        chapters: List<Chapter>,
        val pending: Iterator<Pair<Chapter, TextChunk>>,
        val completion: ExecutorCompletionService<Pair<TextChunk, Result<ChunkResult>>>,
        val onProgress: (Chapter, Int, Int) -> Unit,
        val onComplete: (Chapter, Result<V2ChapterResult>) -> Unit,
    ) {
        val remaining = chapters.associateBy { it.id }.toMutableMap()
        val parts = mutableMapOf<ChapterId, MutableList<ChunkResult>>()
        var fatal: ExtractionFailure? = null
        var active = 0
    }

    /** 同章与跨章小块共用有界并发，调度线程按完成顺序回报，章内按原始块序装配。 */
    fun extractChapters(
        chapters: List<Chapter>,
        control: ModelCallControl,
        config: V2Config,
        onProgress: (Chapter, Int, Int) -> Unit = { _, _, _ -> },
        onComplete: (Chapter, Result<V2ChapterResult>) -> Unit,
    ) {
        val library = BuiltInRelationTypes.library()
        val pending =
            chapters
                .asSequence()
                .flatMap { chapter ->
                    config.chunks(chapter, control).asSequence().map { chapter to it }
                }.iterator()
        val pool = Executors.newFixedThreadPool(config.concurrency)
        val state = ChapterExtractState(chapters, pending, ExecutorCompletionService(pool), onProgress, onComplete)
        try {
            while (true) {
                submitAvailable(state, config, library, control)
                if (state.active == 0) break
                val (chunk, outcome) = state.completion.take().get()
                state.active--
                handleChunkCompletion(state, chunk, outcome)
            }
            failRemaining(state)
        } finally {
            pool.shutdownNow()
            pool.close()
        }
    }

    private fun submitAvailable(
        state: ChapterExtractState,
        config: V2Config,
        library: RelationTypeLibrary,
        control: ModelCallControl,
    ) {
        while (state.active < config.concurrency && state.fatal == null && !control.cancel.isCancelled() && state.pending.hasNext()) {
            val (chapter, chunk) = state.pending.next()
            if (chapter.id !in state.remaining) continue
            if (chunk.index == 1) state.onProgress(chapter, 0, chunk.total)
            state.completion.submit { chunk to runCatching { extractWithSplit(chunk, library, control, config.overlapChars) } }
            state.active++
        }
    }

    private fun handleChunkCompletion(
        state: ChapterExtractState,
        chunk: TextChunk,
        outcome: Result<ChunkResult>,
    ) {
        val chapter = state.remaining[chunk.chapterId] ?: return
        val failure = outcome.exceptionOrNull()
        if (failure != null) {
            if (failure is ExtractionFailure && failure.failure in FATAL_FAILURES) state.fatal = failure
            state.remaining.remove(chapter.id)
            state.parts.remove(chapter.id)
            state.onComplete(chapter, Result.failure(failure))
            return
        }
        val completed = state.parts.getOrPut(chapter.id) { mutableListOf() }
        completed += outcome.getOrThrow()
        if (completed.size < chunk.total) {
            state.onProgress(chapter, completed.size, chunk.total)
            return
        }
        state.remaining.remove(chapter.id)
        state.parts.remove(chapter.id)
        state.onComplete(chapter, Result.success(assembleChapterResult(completed)))
    }

    private fun assembleChapterResult(completed: List<ChunkResult>): V2ChapterResult {
        val ordered = completed.sortedBy { it.chunkIndex }
        return V2ChapterResult(
            ordered.flatMap { it.observations },
            ordered.map { it.cost },
            ordered.fold(ModelCallStats()) { acc, part -> acc + part.stats },
        )
    }

    private fun failRemaining(state: ChapterExtractState) {
        val reason = state.fatal ?: IllegalStateException("章节没有可抽取的正文或任务已取消")
        state.remaining.values.forEach { chapter -> state.onComplete(chapter, Result.failure(reason)) }
    }

    /** 截断或坏 JSON 时确定性二分重试（含超长单段与配置的衔接长度），绝不回退工具循环。 */
    private fun extractWithSplit(
        chunk: TextChunk,
        library: RelationTypeLibrary,
        control: ModelCallControl,
        overlapChars: Int,
        depth: Int = 0,
    ): ChunkResult {
        if (control.cancel.isCancelled()) throw CancellationException()
        val start = System.nanoTime()
        return when (val out = extractor.extract(chunk, library, control)) {
            is V2ExtractOutcome.Success -> {
                val ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
                val cost =
                    V2ChunkCost(
                        chunk.id,
                        chunk.chapterOrder,
                        chunk.chars,
                        out.stats.requests,
                        out.stats.usage.input,
                        out.stats.usage.output,
                        ms,
                        0,
                        out.observation.entities.size,
                        out.observation.relations.size,
                    )
                ChunkResult(listOf(out.observation), cost, out.stats, chunk.index)
            }

            is V2ExtractOutcome.Malformed -> {
                val pair = if (depth < MAX_SPLIT_DEPTH) chunk.splitHalf(overlapChars) else null
                if (pair == null) error("块 ${chunk.id} 抽取失败（${out.reason}）")
                val (leftObs, leftCost, leftStats) = extractWithSplit(pair.first, library, control, overlapChars, depth + 1)
                val (rightObs, rightCost, rightStats) = extractWithSplit(pair.second, library, control, overlapChars, depth + 1)
                val mergedStats = out.stats + leftStats + rightStats
                val ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
                val cost =
                    V2ChunkCost(
                        chunk.id,
                        chunk.chapterOrder,
                        chunk.chars,
                        mergedStats.requests,
                        mergedStats.usage.input,
                        mergedStats.usage.output,
                        ms,
                        leftCost.splits + rightCost.splits + 1,
                        leftCost.entities + rightCost.entities,
                        leftCost.relations + rightCost.relations,
                    )
                ChunkResult(leftObs + rightObs, cost, mergedStats, chunk.index)
            }

            is V2ExtractOutcome.Failed -> {
                throw ExtractionFailure(out.failure, "块 ${chunk.id} 调用失败 ${out.failure}: ${out.message}")
            }
        }
    }

    /** 实体召回和有界归并、分批称谓调和与初步装配；[previousPersons] 用于重跑时稳定复用人物 ID。 */
    fun merge(
        bookId: BookId,
        chapters: List<Chapter>,
        observations: List<ChunkObservation>,
        control: ModelCallControl,
        config: V2Config,
        previousPersons: List<Person> = emptyList(),
    ): V2Merged {
        val blocking = EntityBlocking.cluster(observations)
        val groups = blocking.resolved.mapNotNull(::trivialGroup).toMutableList()
        val (ambiguousGroups, entityStats) =
            if (blocking.ambiguous.isEmpty()) {
                emptyList<ResolvedGroup>() to ModelCallStats()
            } else {
                V2Batching.resolveAmbiguous(blocking.ambiguous, buildRelationSummaries(observations), control, config, resolver)
            }
        groups += ambiguousGroups
        val entities = observations.flatMap { it.entities }.associateBy { it.ref }
        val (persons, refToPerson, appearances) = V2Assembler.buildPersons(groups, entities, previousPersons)
        val library = BuiltInRelationTypes.library()
        val personsById = persons.associateBy { it.id }
        val unknownTerms = collectUnknownTerms(observations, refToPerson, personsById, library)
        val uncertain = collectUncertain(observations, refToPerson, personsById)
        val reconcile = V2Batching.runReconcileBatches(unknownTerms, uncertain, library, control, config.concurrency, synthesizer)
        val preliminary =
            V2Assembler.assemble(
                bookId,
                chapters,
                persons,
                refToPerson,
                appearances,
                observations,
                reconcile.termMappings,
                reconcile.verdictOverrides,
                Affiliations(emptyList(), emptyList()),
            )
        return V2Merged(preliminary.revision, entityStats, reconcile.stats, blocking.ambiguous.size, preliminary.selfLoopsDropped)
    }

    /** 基于已装配的关系发现社区，按社区预算分批命名并合并同名势力，保留时间线与人物引用。 */
    fun induceFactions(
        revision: AnalysisRevision,
        chapters: List<Chapter>,
        summaries: List<Pair<Int, String>>,
        control: ModelCallControl,
        config: V2Config,
    ): V2Final {
        val communities = CommunityDetection.detect(revision.persons.map { it.id }, revision.occurrences, revision.types)
        if (!config.includeFactions || revision.persons.size < MIN_FACTION_PERSONS || communities.isEmpty()) {
            return V2Final(revision, communities, ModelCallStats())
        }
        val factions = V2Batching.runFactionBatches(revision, communities, chapters, summaries, control, config.concurrency, synthesizer)
        return V2Final(revision.withAffiliations(factions.affiliations), communities, factions.stats)
    }

    /** 快路径仅放行带稳定名称的人物；纯语境泛称（如单独「父亲」）返回 null，不入全书名册。 */
    private fun trivialGroup(members: List<LocalEntity>): ResolvedGroup? {
        val sorted = members.sortedBy { it.chapterOrder }
        val formal = sorted.firstNotNullOfOrNull { it.stableNames.firstOrNull()?.name } ?: return null
        val aliases =
            sorted
                .flatMap { it.stableNames }
                .map { it.name.trim() }
                .distinct()
                .filterNot { it == formal }
        val gender = sorted.firstNotNullOfOrNull { m -> m.gender.takeIf { it != Gender.UNKNOWN } } ?: Gender.UNKNOWN
        val profile =
            sorted
                .mapNotNull { it.role?.takeIf { r -> r.isNotBlank() } }
                .distinct()
                .take(2)
                .joinToString("；")
                .ifBlank { null }
        return ResolvedGroup(members.mapTo(linkedSetOf()) { it.ref }, formal, aliases, gender, profile)
    }

    private fun buildRelationSummaries(observations: List<ChunkObservation>): Map<String, List<String>> {
        val byRef = observations.flatMap { it.entities }.associateBy { it.ref }
        val result = linkedMapOf<String, MutableList<String>>()
        for (rel in observations.flatMap { it.relations }) {
            val pName = byRef[rel.personRef]?.label ?: continue
            val oName = byRef[rel.ofRef]?.label ?: continue
            result.getOrPut(rel.personRef) { mutableListOf() } += "第${rel.chapterOrder}章: 本人是「$oName」的${rel.term}"
            result.getOrPut(rel.ofRef) { mutableListOf() } += "第${rel.chapterOrder}章: 「$pName」是本人的${rel.term}"
        }
        return result
    }

    private fun collectUnknownTerms(
        observations: List<ChunkObservation>,
        refToPerson: Map<String, PersonId>,
        personsById: Map<PersonId, Person>,
        library: RelationTypeLibrary,
    ): List<UnknownTermSample> {
        val grouped = linkedMapOf<String, MutableList<LocalRelation>>()
        for (rel in observations.flatMap { it.relations }) {
            val term = rel.term.trim()
            if (term.isEmpty() || library.match(term) != null || library[RelationTypeId(term)] != null) continue
            grouped.getOrPut(term) { mutableListOf() } += rel
        }
        return grouped.map { (term, list) ->
            val examples =
                list.take(3).map { rel ->
                    val p = refToPerson[rel.personRef]?.let { personsById[it]?.displayName } ?: rel.personRef
                    val o = refToPerson[rel.ofRef]?.let { personsById[it]?.displayName } ?: rel.ofRef
                    "第${rel.chapterOrder}章: $p 是 $o 的 $term（${rel.note}）"
                }
            UnknownTermSample(term, list.firstNotNullOfOrNull { it.directedHint }, examples)
        }
    }

    private fun collectUncertain(
        observations: List<ChunkObservation>,
        refToPerson: Map<String, PersonId>,
        personsById: Map<PersonId, Person>,
    ): List<UncertainRelationSample> =
        observations.flatMap { it.relations }.mapNotNull { rel ->
            if (rel.verdict != LocalVerdict.UNCERTAIN) return@mapNotNull null
            val p = refToPerson[rel.personRef]?.let { personsById[it]?.displayName } ?: return@mapNotNull null
            val o = refToPerson[rel.ofRef]?.let { personsById[it]?.displayName } ?: return@mapNotNull null
            UncertainRelationSample(rel.id, rel.chapterOrder, p, o, rel.term, rel.note)
        }

    private companion object {
        val FATAL_FAILURES = setOf(ModelFailure.AUTHENTICATION, ModelFailure.INSUFFICIENT_BALANCE, ModelFailure.BUDGET_EXHAUSTED)
        const val MAX_SPLIT_DEPTH = 2
        const val MIN_FACTION_PERSONS = 3
    }
}
