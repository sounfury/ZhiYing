// V2 分析任务：登记与额度预占、并行逐章抽取、全书归并、势力归纳、条件发布与结算。
package com.zhiying.application.analyze.run

import com.zhiying.application.error.AppException
import com.zhiying.application.error.ErrorCode
import com.zhiying.application.graphquery.RevisionStore
import com.zhiying.application.library.ForkBook
import com.zhiying.application.library.LibraryQueries
import com.zhiying.application.library.ShelfItems
import com.zhiying.application.llm.ModelSettings
import com.zhiying.application.llm.ModelSnapshot
import com.zhiying.application.llm.PromptSnapshot
import com.zhiying.application.quota.QuotaUsage
import com.zhiying.application.quota.UsageLedger
import com.zhiying.application.settings.AppSettings
import com.zhiying.application.v2.V2Pipeline
import com.zhiying.domain.account.Account
import com.zhiying.domain.extraction.ChapterExtraction
import com.zhiying.domain.extraction.ExtractionId
import com.zhiying.domain.extraction.ExtractionProvenance
import com.zhiying.domain.library.BookId
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.ChapterOutline
import com.zhiying.domain.revision.AnalysisRevision
import com.zhiying.domain.revision.RevisionId
import com.zhiying.domain.v2.EntityBlocking
import org.apache.commons.logging.LogFactory
import org.springframework.beans.factory.DisposableBean
import org.springframework.beans.factory.SmartInitializingSingleton
import org.springframework.stereotype.Service
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CancellationException
import java.util.concurrent.ConcurrentHashMap

/**
 * 分析任务入口。同一本书同时只能有一个任务（整书分析与单章重跑共用）。
 *
 * 失败发布规则：整书分析中只要有章读取失败，本次不发布（避免发布带缺章空洞的结果）；
 * 已读成功的章抽取照常保存，再次启动分析时沿用它们，只补读失败章。取消同样不发布。
 */
@Service
class AnalysisRunner(
    private val library: LibraryQueries,
    private val pipeline: V2Pipeline,
    private val revisions: RevisionStore,
    private val extractions: ExtractionStore,
    private val tasks: AnalysisTaskStore,
    private val settings: AnalysisSettings,
    private val quota: QuotaUsage,
    private val ledger: UsageLedger,
    private val shelfItems: ShelfItems,
    private val forks: ForkBook,
    private val method: AnalysisMethod,
    private val models: ModelSettings,
    private val appSettings: AppSettings,
) : SmartInitializingSingleton,
    DisposableBean {
    private val log = LogFactory.getLog(AnalysisRunner::class.java)
    private val runs = ConcurrentHashMap<BookId, AnalysisRun>()

    /** 启动完成后，把上次进程遗留的运行中任务标记为失败（它们已经随进程中断）。 */
    override fun afterSingletonsInstantiated() {
        ledger.settleInterrupted()
        val n = tasks.interruptRunning("服务重启，任务被中断")
        if (n > 0) log.warn("已把 $n 个遗留的运行中分析任务标记为失败")
    }

    /** 服务关闭时请求取消全部运行中的任务，让读章尽快停止。 */
    override fun destroy() {
        runs.values.forEach { it.requestCancel() }
    }

    /**
     * 启动整书分析（异步执行，立即返回任务快照）。
     *
     * 入参：[toChapter] 只分析阅读序号不超过它的章，null 为全部参与分析的章；
     * [force] 为 false 时沿用章抽取存储里仍有效的抽取（正文修订、模型、提示词版本都未变），true 时全部重读。
     * 书不存在抛 NOT_FOUND；没有可分析章节或 [toChapter] 不合法抛 INVALID_ARGUMENT；已有任务在运行抛 ANALYSIS_ALREADY_RUNNING。
     */
    fun startFull(
        itemId: BookId,
        toChapter: Int?,
        force: Boolean,
        user: Account,
    ): AnalysisTask =
        withRegistrationLock {
            if (toChapter != null && toChapter < 1) throw AppException(ErrorCode.INVALID_ARGUMENT, "to_chapter 必须 >= 1")
            val item = shelfItems.get(itemId)
            requireIdle(item.bookId)
            requireIdle(item.taskBookId)
            if (library.listAnalyzableChapters(item.taskBookId).none { toChapter == null || it.order <= toChapter }) {
                throw AppException(ErrorCode.INVALID_ARGUMENT, "没有可分析的章节")
            }
            val bookId = forks.forWrite(itemId)
            val outlines = library.listAnalyzableChapters(bookId).filter { toChapter == null || it.order <= toChapter }
            launch(
                bookId,
                itemId,
                TaskKind.FULL,
                outlines,
                user,
                force,
            ) { run, items -> analyze(run, items, unrestricted = toChapter == null, itemId = itemId) }
        }

    /**
     * 重跑单章（异步执行）：只重读这一章，其余章沿用已发布范围的抽取，
     * 重新后处理并发布。章不存在抛 NOT_FOUND，章不参与分析抛 INVALID_ARGUMENT。
     */
    fun rerunChapter(
        itemId: BookId,
        order: Int,
        user: Account,
    ): AnalysisTask =
        withRegistrationLock {
            val item = shelfItems.get(itemId)
            requireIdle(item.bookId)
            requireIdle(item.taskBookId)
            val previous =
                library.listChapters(item.taskBookId).firstOrNull { it.order == order }
                    ?: throw AppException(ErrorCode.NOT_FOUND, "章节不存在：${itemId.value} 第 $order 章")
            if (!previous.inclusion.included) throw AppException(ErrorCode.INVALID_ARGUMENT, "第 $order 章不参与分析，不能重跑")
            val bookId = forks.forWrite(itemId)
            val outline = library.listChapters(bookId).first { it.order == order }
            launch(
                bookId,
                itemId,
                TaskKind.RERUN,
                listOf(outline),
                user,
                true,
            ) { run, items -> analyze(run, items, unrestricted = false, itemId = itemId) }
        }

    /** 请求取消该书运行中的任务；没有运行中的任务返回 false。 */
    fun cancel(bookId: BookId): Boolean {
        val run = runs[shelfItems.taskBookId(bookId)]?.takeIf { it.snapshot.active } ?: return false
        return run.requestCancel()
    }

    /**
     * 在该书没有运行中任务时执行 [block]（删除书、清空分析），执行期间该书不能启动新任务；
     * 完成后丢弃该书内存中已结束的任务，进度订阅不再回放旧事件。有运行中任务抛 ANALYSIS_ALREADY_RUNNING。
     * [block] 只应做短小的存储操作：执行期间所有书的任务启动都要等它。
     */
    fun <T> whileIdle(
        bookId: BookId,
        block: () -> T,
    ): T =
        synchronized(runs) {
            if (runs[bookId]?.quotaSettled == false) {
                throw AppException(ErrorCode.ANALYSIS_ALREADY_RUNNING, "该书正在分析，请先停止分析")
            }
            block().also { runs.remove(bookId) }
        }

    /** 上传命中、分叉、删除与任务登记共用此锁。 */
    fun <T> withRegistrationLock(block: () -> T): T = synchronized(runs) { block() }

    /** 用量看板与结算共用登记锁，避免重复统计刚结算的 token。 */
    fun unsettledTokens(): Long = runs.values.filter { !it.quotaSettled }.sumOf { it.control.budget.usedTokens }

    fun hasUnsettledTask(bookId: BookId): Boolean = runs[bookId]?.quotaSettled == false

    fun requireIdle(bookId: BookId) {
        if (hasUnsettledTask(bookId)) throw AppException(ErrorCode.ANALYSIS_ALREADY_RUNNING, "该书正在分析，请先停止分析")
    }

    /** 该书运行中任务的快照；没有运行中的任务为 null。 */
    fun activeTask(bookId: BookId): AnalysisTask? = runs[bookId]?.snapshot?.takeIf { it.active }

    /**
     * 订阅该书当前（或刚结束）任务的进度事件：先回放 id 大于 [lastEventId] 的历史事件，再转入实时。
     * 没有内存中的任务（进程重启后、从未运行）返回 null，调用方改用持久化的任务快照。回调须是非阻塞的。
     */
    fun subscribe(
        bookId: BookId,
        lastEventId: Long,
        listener: (AnalysisEvent) -> Unit,
    ): AnalysisSubscription? {
        val actualId = shelfItems.taskBookId(bookId)
        val run = runs[actualId] ?: return null
        if (tasks.latestForItem(actualId, bookId)?.id != run.id) return null
        return run.subscribe(lastEventId, listener)
    }

    private data class ReadItem(
        val chapter: Chapter,
        val reused: StoredExtraction?,
    )

    /** 登记并启动任务线程：同一本书已有运行中任务则拒绝；任务行先落库，再开线程。 */
    private fun launch(
        bookId: BookId,
        itemId: BookId,
        kind: TaskKind,
        outlines: List<ChapterOutline>,
        user: Account,
        force: Boolean,
        body: (AnalysisRun, List<ReadItem>) -> Unit,
    ): AnalysisTask =
        synchronized(runs) {
            if (runs[bookId]?.quotaSettled == false) throw AppException(ErrorCode.ANALYSIS_ALREADY_RUNNING)
            val modelSnapshot = models.snapshot()
            val promptSnapshot = appSettings.promptSnapshot()
            val items =
                outlines.map { outline ->
                    val chapter = library.readChapter(outline.id)
                    ReadItem(chapter, if (force) null else reusable(chapter, modelSnapshot, promptSnapshot))
                }
            val chars = outlines.zip(items).sumOf { (outline, item) -> if (item.reused == null) outline.wordCount.toLong() else 0L }
            val now = Instant.now()
            val day = now.atZone(quota.settings.timeZone).toLocalDate()
            val dayStart = day.atStartOfDay(quota.settings.timeZone).toInstant()
            val dayEnd = day.plusDays(1).atStartOfDay(quota.settings.timeZone).toInstant()
            val running = runs.values.filter { !it.quotaSettled }
            val todayTokens = ledger.tokensBetween(dayStart, dayEnd) + running.sumOf { it.control.budget.usedTokens }
            quota.requireAllowed(quota.snapshot(user, running.count { it.userId == user.id }.toLong(), todayTokens).checkAnalysis(chars))
            val task =
                AnalysisTask(
                    id = TaskId(UUID.randomUUID().toString()),
                    bookId = bookId,
                    kind = kind,
                    status = TaskStatus.RUNNING,
                    phase = TaskPhase.PREPARING,
                    startedAt = now,
                    chapters = outlines.map { ChapterRun(it.id, it.order, it.title) },
                )
            ledger.reserve(task, user.id, chars, itemId)
            val run = AnalysisRun(task, tasks, settings.maxRequests, settings.maxTokens, user.id, modelSnapshot, promptSnapshot)
            runs[bookId] = run
            try {
                Thread.ofPlatform().name("analysis-${bookId.value}").start { execute(run, outlines) { body(it, items) } }
            } catch (e: Exception) {
                run.finish(TaskStatus.FAILED, "无法启动分析任务")
                settle(run, outlines)
                throw e
            }
            run.snapshot
        }

    /** 任务线程主体：任何未预期异常都收口成失败终态，保证任务一定会结束。 */
    private fun execute(
        run: AnalysisRun,
        outlines: List<ChapterOutline>,
        body: (AnalysisRun) -> Unit,
    ) {
        try {
            body(run)
        } catch (e: Exception) {
            if (cancelled(run)) return
            log.error("分析任务异常终止：${run.id.value}", e)
            run.finish(TaskStatus.FAILED, "内部错误：${e.message ?: e.javaClass.simpleName}")
        } finally {
            if (run.snapshot.active) run.finish(TaskStatus.FAILED, "任务结束时状态未收口")
            synchronized(runs) { settle(run, outlines) }
        }
    }

    private fun settle(
        run: AnalysisRun,
        outlines: List<ChapterOutline>,
    ) {
        val started =
            run.snapshot.chapters
                .filter { it.startedAt != null }
                .map { it.chapterId }
                .toSet()
        ledger.settle(
            run.id,
            outlines
                .filter {
                    it.id in started
                }.sumOf { it.wordCount.toLong() },
            run.control.budget.usedTokens,
            run.snapshot.usage,
        )
        run.markQuotaSettled()
    }

    private fun provenance(
        chapter: Chapter,
        models: ModelSnapshot,
        prompts: PromptSnapshot,
    ) = ExtractionProvenance(
        chapter.revision,
        models.reading.model,
        "${prompts.version("reading")}/overlap=${settings.pipeline.overlapChars}" +
            if (models.reading.thinking) "/thinking" else "",
    )

    private fun reusable(
        chapter: Chapter,
        models: ModelSnapshot,
        prompts: PromptSnapshot,
    ): StoredExtraction? = extractions.findCurrent(chapter.id)?.takeIf { it.extraction.provenance == provenance(chapter, models, prompts) }

    /** 已发布结果的上下文：普通书指向自身已发布版本，pending 分叉书借用原书已发布版本并携带章 ID 映射。 */
    private data class PublishedBaseline(
        val revision: AnalysisRevision,
        val sourceRevisionId: RevisionId,
        val chapterMap: Map<ChapterId, ChapterId>?,
    )

    /** 新书首次发布前借用原结果上下文，发布比较仍使用新书自身的指针。 */
    private fun publishedContext(
        itemId: BookId,
        bookId: BookId,
    ): PublishedBaseline? {
        revisions.findPublished(bookId)?.let { return PublishedBaseline(it, it.id, null) }
        val sourceId = shelfItems.resultBookId(itemId)
        if (sourceId == bookId) return null
        val source = revisions.findPublished(sourceId) ?: return null
        val targetByOrder = library.listChapters(bookId).associateBy { it.order }
        val chapters = library.listChapters(sourceId).associate { it.id to targetByOrder.getValue(it.order).id }
        return PublishedBaseline(source.remapChapters(bookId, chapters), source.id, chapters)
    }

    private fun analyze(
        run: AnalysisRun,
        items: List<ReadItem>,
        unrestricted: Boolean,
        itemId: BookId,
    ) {
        val bookId = run.snapshot.bookId
        val expected = revisions.publishedId(bookId)
        val baseline = publishedContext(itemId, bookId)
        run.setPhase(TaskPhase.READING)
        val extracted = readChapters(run, items)
        if (!readingSucceeded(run)) return
        val chapters = resolveChaptersForMerge(run.snapshot.kind, bookId, items, baseline, extracted)
        val ordered = chapters.map { extracted.getValue(it.id) }
        val extractionIds = ordered.associate { it.chapterId to it.id }
        run.setPhase(TaskPhase.POST_PROCESSING)
        val merged =
            pipeline.merge(
                bookId,
                chapters,
                ordered.flatMap { it.chunks },
                run.control,
                settings.pipeline,
                baseline?.revision?.persons.orEmpty(),
            )
        if (cancelled(run)) return
        run.setPhase(TaskPhase.INDUCING_AFFILIATIONS)
        val summaries = chapters.zip(ordered) { chapter, extraction -> chapter.order to extraction.summary }
        val (withFactions, factionProblem) = induceFactionsSafely(merged.revision, chapters, summaries, run)
        if (cancelled(run)) return
        val full = unrestricted && withFactions.analyzedChapters == library.listAnalyzableChapters(bookId).map { it.id }.toSet()
        val revision =
            withFactions.withMethod(
                method.version(requireNotNull(run.control.models), requireNotNull(run.control.prompts)),
                full,
            )
        run.setPhase(TaskPhase.PUBLISHING)
        revisions.save(revision)
        val note = factionProblem?.let { "；未生成势力分区：$it" }.orEmpty()
        run.publishUnlessCancelled {
            if (revisions.publishIfCurrent(bookId, revision.id, expected, extractionIds)) {
                run.finish(TaskStatus.COMPLETED, "已发布：人物 ${revision.persons.size}，关系记录 ${revision.occurrences.size}$note", revision.id)
            } else {
                run.finish(TaskStatus.FAILED, "发布前已有其他结果版本被发布，本次结果未发布")
            }
        }
        if (run.snapshot.active) cancelled(run)
    }

    /** 确定归并覆盖的章节集合：单章重跑时严格复用同版本已发布快照，不吸收失败任务写入的临时 current 抽取。 */
    private fun resolveChaptersForMerge(
        kind: TaskKind,
        bookId: BookId,
        items: List<ReadItem>,
        baseline: PublishedBaseline?,
        extracted: MutableMap<ChapterId, ChapterExtraction>,
    ): List<Chapter> {
        if (kind != TaskKind.RERUN) return items.map { it.chapter }.sortedBy { it.order }
        val baseExtractions =
            if (baseline != null) {
                extractions.listForRevision(baseline.sourceRevisionId)
            } else {
                extractions.listCurrent(bookId)
            }
        for (stored in baseExtractions) {
            mergeBaselineExtraction(bookId, baseline, stored, extracted)
        }
        return library
            .listAnalyzableChapters(bookId)
            .filter { it.id in extracted }
            .sortedBy { it.order }
            .map { library.readChapter(it.id) }
    }

    private fun mergeBaselineExtraction(
        bookId: BookId,
        baseline: PublishedBaseline?,
        stored: StoredExtraction,
        extracted: MutableMap<ChapterId, ChapterExtraction>,
    ) {
        val chapterMap = baseline?.chapterMap
        val targetId = if (chapterMap != null) chapterMap[stored.extraction.chapterId] ?: return else stored.extraction.chapterId
        if (baseline != null && targetId !in baseline.revision.analyzedChapters) return
        if (targetId in extracted) return
        extracted[targetId] =
            if (chapterMap != null) {
                val relocated = stored.extraction.relocate(ExtractionId(UUID.randomUUID().toString()), targetId)
                extractions.saveSnapshot(bookId, stored.taskId, relocated, stored.warnings)
                relocated
            } else {
                stored.extraction
            }
    }

    /** 势力归纳失败时降级发布人物关系图，取消请求仍不发布。 */
    private fun induceFactionsSafely(
        revision: AnalysisRevision,
        chapters: List<Chapter>,
        summaries: List<Pair<Int, String>>,
        run: AnalysisRun,
    ): Pair<AnalysisRevision, String?> =
        try {
            pipeline.induceFactions(revision, chapters, summaries, run.control, settings.pipeline).revision to null
        } catch (e: CancellationException) {
            if (run.cancelRequested) revision to null else throw e
        } catch (e: Exception) {
            if (run.cancelRequested) {
                revision to null
            } else {
                log.warn("势力归纳失败，降级发布人物关系图（任务 ${run.id.value}）：${e.message}", e)
                revision to (e.message ?: e.javaClass.simpleName)
            }
        }

    private fun readChapters(
        run: AnalysisRun,
        items: List<ReadItem>,
    ): MutableMap<ChapterId, ChapterExtraction> {
        val extracted = mutableMapOf<ChapterId, ChapterExtraction>()
        val seenNames = ConcurrentHashMap.newKeySet<String>()
        val pending =
            items.mapNotNull { item ->
                val stored = item.reused ?: return@mapNotNull item.chapter
                val count = stored.extraction.chunks.size
                extracted[item.chapter.id] = stored.extraction
                stored.extraction.chunks.flatMap { it.entities }.mapNotNull { it.stableNames.firstOrNull()?.name }.forEach {
                    seenNames.add(EntityBlocking.normalize(it))
                }
                run.updateChapter(item.chapter.id) {
                    it.copy(status = ChapterRunStatus.REUSED, unitsTotal = count, unitsDone = count, warnings = stored.warnings)
                }
                null
            }
        pipeline.extractChapters(pending, run.control, settings.pipeline, onProgress = { chapter, done, total ->
            run.updateChapter(chapter.id) {
                it.copy(
                    status = ChapterRunStatus.RUNNING,
                    startedAt = it.startedAt ?: Instant.now(),
                    unitsTotal = total,
                    unitsDone = done,
                )
            }
        }) { chapter, outcome ->
            if (run.cancelRequested) {
                run.updateChapter(chapter.id) { it.copy(status = ChapterRunStatus.CANCELLED) }
                return@extractChapters
            }
            val result =
                try {
                    val result = outcome.getOrThrow()
                    val snapshot =
                        ChapterExtraction(
                            ExtractionId(UUID.randomUUID().toString()),
                            chapter.id,
                            provenance(chapter, requireNotNull(run.control.models), requireNotNull(run.control.prompts)),
                            result.observations,
                        )
                    extractions.save(chapter.bookId, run.id, snapshot, emptyList())
                    extracted[chapter.id] = snapshot
                    result
                } catch (e: Exception) {
                    run.updateChapter(chapter.id) { it.copy(status = ChapterRunStatus.FAILED, error = e.message ?: e.javaClass.simpleName) }
                    return@extractChapters
                }
            val novel = result.newPersons.filter { seenNames.add(EntityBlocking.normalize(it)) }.take(MAX_NEW_PERSONS)
            run.updateChapter(chapter.id, newPersons = novel.ifEmpty { null }) {
                it.copy(status = ChapterRunStatus.DONE, unitsDone = it.unitsTotal)
            }
        }
        return extracted
    }

    /** 阅读阶段后的发布前检查：取消或有章失败都不发布，写入终态并返回 false。 */
    private fun readingSucceeded(run: AnalysisRun): Boolean {
        if (run.cancelRequested) {
            run.finish(TaskStatus.CANCELLED, CANCEL_MESSAGE)
            return false
        }
        val failed = run.snapshot.chapters.filter { it.status == ChapterRunStatus.FAILED }
        if (failed.isEmpty()) return true
        val orders = failed.take(MAX_LISTED).joinToString("、") { "第${it.order}章" } + if (failed.size > MAX_LISTED) " 等" else ""
        val advice =
            if (run.snapshot.kind == TaskKind.RERUN) {
                "重跑失败，上一版结果保持不变"
            } else {
                "本次未发布，上一版结果保持不变；已读成功的章抽取已保存，重新启动分析会沿用它们，只补读失败章"
            }
        run.finish(TaskStatus.FAILED, "${failed.size} 章读取失败（$orders），$advice")
        return false
    }

    /** 已请求取消则写入取消终态并返回 true。 */
    private fun cancelled(run: AnalysisRun): Boolean {
        if (!run.cancelRequested) return false
        run.finish(TaskStatus.CANCELLED, CANCEL_MESSAGE)
        return true
    }

    private companion object {
        const val CANCEL_MESSAGE = "已取消，本次未发布，上一版结果保持不变"
        const val MAX_LISTED = 10
        const val MAX_NEW_PERSONS = 5
    }
}
