// V2 主流程离线集成测试：覆盖发布/临时抽取隔离、部分范围重跑、秒传分叉、势力失败降级、稳定人物ID、并发许可取消重检与配置指纹。
package benchmark

import com.zhiying.application.account.AccountStore
import com.zhiying.application.account.Accounts
import com.zhiying.application.analyze.run.AnalysisMethod
import com.zhiying.application.analyze.run.AnalysisQueries
import com.zhiying.application.analyze.run.AnalysisRunner
import com.zhiying.application.analyze.run.AnalysisTask
import com.zhiying.application.analyze.run.TaskStatus
import com.zhiying.application.diagnostics.ModelFailure
import com.zhiying.application.error.AppException
import com.zhiying.application.error.ErrorCode
import com.zhiying.application.graphquery.RevisionStore
import com.zhiying.application.importbook.ImportBook
import com.zhiying.application.library.BookAccess
import com.zhiying.application.library.ShelfItems
import com.zhiying.application.llm.ModelCallBudget
import com.zhiying.application.llm.ModelCallControl
import com.zhiying.application.llm.ModelSettings
import com.zhiying.application.llm.PromptDefinition
import com.zhiying.application.llm.PromptSnapshot
import com.zhiying.application.removal.BookRemoval
import com.zhiying.application.settings.AppSettings
import com.zhiying.application.v2.V2ChunkExtractor
import com.zhiying.application.v2.V2ExtractOutcome
import com.zhiying.domain.library.BookId
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.library.ChapterId
import com.zhiying.domain.library.TextRevision
import com.zhiying.domain.relations.BuiltInRelationTypes
import com.zhiying.domain.v2.ChapterChunker
import com.zhiying.web.analysis.AnalysisPayloads
import com.zhiying.web.books.AssignExampleRequest
import com.zhiying.web.books.ExampleBooksController
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.getBean
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class AnalysisRunnerIntegrationTest {
    @Test
    fun `失败强制重跑不污染已发布账本与秒传分叉，且账本映射真实全书ID`() {
        withLibrary("../eval/benchmarks", live = false) { ctx ->
            val mode = AtomicReference("v1")
            Stub { req -> handleIsolationStub(mode.get(), req) }.use { stub ->
                ctx.configureStub(stub)
                val admin = requireNotNull(ctx.getBean<AccountStore>().administrator())
                val content = sampleTxtBook(3)
                val importer = ctx.getBean<ImportBook>()
                val runner = ctx.getBean<AnalysisRunner>()
                val queries = ctx.getBean<AnalysisQueries>()
                val bookA =
                    importer
                        .import("隔离测试.txt", content, admin)
                        .overview.book.id
                check(awaitTask(queries, runner, bookA) { runner.startFull(bookA, null, false, admin) }.status == TaskStatus.COMPLETED)

                // 1. 验证章节账本已把局部引用映射成真实全书人物 ID
                val ledger1 = queries.chapterLedger(bookA, 1)
                val payload1 = AnalysisPayloads.extraction(1, ledger1.stored, ledger1.chapter, ledger1.revision)

                @Suppress("UNCHECKED_CAST")
                val persons = payload1["persons"] as List<Map<String, Any?>>
                val mappedIds = persons.mapNotNull { it["existing_person_id"] as? String }.toSet()
                val revPersons = requireNotNull(ledger1.revision).persons.map { it.id.value }.toSet()
                check(mappedIds.isNotEmpty() && mappedIds.all { it in revPersons })
                check(ledger1.stored.extraction.summary == "首版第一章摘要")

                // 2. 强制重跑：第 1 章写入未发布新摘要，第 2 章失败，任务不发布
                mode.set("fail_ch2")
                check(awaitTask(queries, runner, bookA) { runner.startFull(bookA, null, true, admin) }.status == TaskStatus.FAILED)
                check(
                    queries
                        .chapterLedger(bookA, 1)
                        .stored.extraction.summary == "首版第一章摘要",
                )

                // 3. 第二位用户秒传并重跑第 3 章，分叉复制的必须是已发布抽取而不是失败任务的 current
                val accounts = ctx.getBean<Accounts>()
                val invite = accounts.createInvitation(admin, maxUses = 2)
                val userB = accounts.register("bob_user", "password123", invite.code).user
                val importedB = importer.import("隔离测试.txt", content, userB)
                check(importedB.reused)
                mode.set("rerun_ch3")
                check(
                    awaitTask(queries, runner, importedB.overview.book.id) { runner.rerunChapter(importedB.overview.book.id, 3, userB) }.status ==
                        TaskStatus.COMPLETED,
                )
                check(
                    queries
                        .chapterLedger(importedB.overview.book.id, 1)
                        .stored.extraction.summary == "首版第一章摘要",
                )
                check(
                    queries
                        .chapterLedger(importedB.overview.book.id, 3)
                        .stored.extraction.summary == "重跑第三章摘要",
                )

                // 4. 第三位用户秒传后先强制整书重读失败（第 1 章覆盖 pending 分叉书 current），再单章重跑第 3 章也不得混入临时抽取
                val userC = accounts.register("carol_user", "password123", invite.code).user
                val bookC =
                    importer
                        .import("隔离测试.txt", content, userC)
                        .also { check(it.reused) }
                        .overview.book.id
                mode.set("fail_ch2")
                check(awaitTask(queries, runner, bookC) { runner.startFull(bookC, null, true, userC) }.status == TaskStatus.FAILED)
                check(
                    queries
                        .chapterLedger(bookC, 1)
                        .stored.extraction.summary == "首版第一章摘要",
                )
                mode.set("rerun_ch3")
                check(awaitTask(queries, runner, bookC) { runner.rerunChapter(bookC, 3, userC) }.status == TaskStatus.COMPLETED)
                check(
                    queries
                        .chapterLedger(bookC, 1)
                        .stored.extraction.summary == "首版第一章摘要",
                )
                check(
                    queries
                        .chapterLedger(bookC, 3)
                        .stored.extraction.summary == "重跑第三章摘要",
                )
            }
        }
    }

    @Test
    fun `管理员后台动态设为和取消示例书立即生效，且不能公开他人私有书`() {
        withLibrary("../eval/benchmarks", live = false) { ctx ->
            Stub { req -> handleIsolationStub("v1", req) }.use { stub ->
                ctx.configureStub(stub)
                val accounts = ctx.getBean<Accounts>()
                val admin = requireNotNull(ctx.getBean<AccountStore>().administrator())
                val importer = ctx.getBean<ImportBook>()
                val runner = ctx.getBean<AnalysisRunner>()
                val queries = ctx.getBean<AnalysisQueries>()
                val access = ctx.getBean<BookAccess>()
                val removal = ctx.getBean<BookRemoval>()
                val examples = ctx.getBean<ExampleBooksController>()

                val adminBook =
                    importer
                        .import("示例书.txt", sampleTxtBook(2), admin)
                        .overview.book.id
                check(
                    awaitTask(queries, runner, adminBook) { runner.startFull(adminBook, null, false, admin) }.status == TaskStatus.COMPLETED,
                )
                check(access.list(null).isEmpty())

                val assigned = examples.assign(admin, adminBook.value, AssignExampleRequest("karamazov-demo"))
                check(assigned.exampleSlug == "karamazov-demo" && assigned.published)
                check(access.list(null).map { it.itemId } == listOf(adminBook))
                val blocked = runCatching { removal.deleteBook(adminBook) }.exceptionOrNull()
                check((blocked as? AppException)?.code == ErrorCode.READ_ONLY)

                val invite = accounts.createInvitation(admin, maxUses = 1)
                val other = accounts.register("private_reader", "password123", invite.code).user
                val privateBook = importer.import("私有书.txt", sampleTxtBook(3), other).overview.itemId
                val denied = runCatching { examples.assign(admin, privateBook.value, AssignExampleRequest("leak")) }.exceptionOrNull()
                check((denied as? AppException)?.code == ErrorCode.FORBIDDEN)

                examples.remove(admin, adminBook.value)
                check(access.list(null).isEmpty())
                check(examples.list(admin).first { it.bookId == adminBook.value }.exampleSlug == null)
            }
        }
    }

    @Test
    fun `部分范围发布后单章重跑不扩大发布范围，复用人物ID且势力失败降级发布`() {
        withLibrary("../eval/benchmarks", live = false) { ctx ->
            val failFaction = AtomicBoolean(false)
            Stub { req -> handleRerunStub(req, failFaction.get()) }.use { stub ->
                ctx.configureStub(stub)
                val admin = requireNotNull(ctx.getBean<AccountStore>().administrator())
                val bookId =
                    ctx
                        .getBean<ImportBook>()
                        .import("范围测试.txt", sampleTxtBook(4), admin)
                        .overview.book.id
                val runner = ctx.getBean<AnalysisRunner>()
                val queries = ctx.getBean<AnalysisQueries>()
                val revisions = ctx.getBean<RevisionStore>()
                val items = ctx.getBean<ShelfItems>()

                check(awaitTask(queries, runner, bookId) { runner.startFull(bookId, null, false, admin) }.status == TaskStatus.COMPLETED)
                check(awaitTask(queries, runner, bookId) { runner.startFull(bookId, 2, false, admin) }.status == TaskStatus.COMPLETED)
                val rev2 = requireNotNull(revisions.findPublished(items.resultBookId(bookId)))
                check(rev2.analyzedChapters.size == 2)
                val jiaIdBefore = rev2.persons.first { it.displayName == "甲" }.id

                failFaction.set(true)
                val rerun = awaitTask(queries, runner, bookId) { runner.rerunChapter(bookId, 1, admin) }
                check(rerun.status == TaskStatus.COMPLETED)
                check(rerun.message?.contains("未生成势力分区") == true)
                val rev3 = requireNotNull(revisions.findPublished(items.resultBookId(bookId)))
                check(rev3.analyzedChapters.size == 2)
                check(rev3.persons.first { it.displayName == "甲" }.id == jiaIdBefore)
                check(rev3.persons.any { it.importance != null })
            }
        }
    }

    @Test
    fun `等待并发许可期间取消不再发出模型请求，且默认切块参数与overlap变化触发指纹失效`() {
        val extra = listOf("--zhiying.model-call.max-concurrent-requests=1", "--zhiying.model-call.max-retries=0")
        withLibrary("../eval/benchmarks", live = false, extraArgs = extra) { ctx ->
            val firstEntered = CountDownLatch(1)
            val releaseFirst = CountDownLatch(1)
            Stub {
                firstEntered.countDown()
                releaseFirst.await(5, TimeUnit.SECONDS)
                200 to simpleStage1Json("完成")
            }.use { stub ->
                ctx.configureStub(stub)
                val snap = ctx.getBean<ModelSettings>().snapshot()
                val prompts = ctx.getBean<AppSettings>().promptSnapshot()
                val extractor = ctx.getBean<V2ChunkExtractor>()
                val chunk = ChapterChunker.chunk(Chapter(ChapterId("c1"), BookId("b"), 1, "第一章", TextRevision(1), "甲与乙交谈。")).single()
                val lib = BuiltInRelationTypes.library()
                val pool = Executors.newFixedThreadPool(2)
                try {
                    val f1 =
                        pool.submit<V2ExtractOutcome> { extractor.extract(chunk, lib, ModelCallControl(models = snap, prompts = prompts)) }
                    check(firstEntered.await(5, TimeUnit.SECONDS))
                    val cancelled = AtomicBoolean(false)
                    val budget2 = ModelCallBudget()
                    val ctrl2 = ModelCallControl(budget2, { cancelled.get() }, snap, prompts)
                    val f2 = pool.submit<V2ExtractOutcome> { extractor.extract(chunk, lib, ctrl2) }
                    Thread.sleep(100)
                    cancelled.set(true)
                    releaseFirst.countDown()
                    val r1 = f1.get(5, TimeUnit.SECONDS)
                    val r2 = f2.get(5, TimeUnit.SECONDS)
                    check(r1 is V2ExtractOutcome.Success)
                    check(r2 is V2ExtractOutcome.Failed && r2.failure == ModelFailure.CANCELLED)
                    check(stub.requests.get() == 1 && budget2.usedRequests == 0L)
                } finally {
                    pool.shutdownNow()
                }
            }
        }
        verifyConfigFingerprints()
    }

    private fun verifyConfigFingerprints() {
        val defs =
            mapOf(
                "reading" to PromptDefinition("sys", "v1"),
                "entity" to PromptDefinition("e", "v1"),
                "reconcile" to PromptDefinition("r", "v1"),
                "affiliation" to PromptDefinition("a", "v1"),
            )
        val p1 = PromptSnapshot(defs, defaultParameters = mapOf("chunk_max_chars" to 4000L, "min_groups" to 5L, "max_groups" to 12L))
        val p2 = PromptSnapshot(defs, defaultParameters = mapOf("chunk_max_chars" to 2000L, "min_groups" to 5L, "max_groups" to 12L))
        check(p1.version("reading") != p2.version("reading"))
        val vDefault = methodVersionWith("--zhiying.reading.overlap-chars=240")
        val vChanged = methodVersionWith("--zhiying.reading.overlap-chars=120")
        check(vDefault != vChanged)
    }

    private fun methodVersionWith(arg: String): String {
        var result = ""
        withLibrary("../eval/benchmarks", live = false, extraArgs = listOf(arg)) { ctx ->
            Stub().use { stub ->
                ctx.configureStub(stub)
                val snap = ctx.getBean<ModelSettings>().snapshot()
                val prompts = ctx.getBean<AppSettings>().promptSnapshot()
                result = ctx.getBean<AnalysisMethod>().version(snap, prompts)
            }
        }
        return result
    }

    private fun awaitTask(
        queries: AnalysisQueries,
        runner: AnalysisRunner,
        bookId: BookId,
        start: () -> AnalysisTask,
    ): AnalysisTask {
        val started = start()
        val deadline = System.currentTimeMillis() + 15_000L
        while (System.currentTimeMillis() < deadline) {
            val cur = queries.currentTask(bookId)
            if (cur != null && cur.id == started.id && !cur.active && !runner.hasUnsettledTask(started.bookId)) return cur
            Thread.sleep(30)
        }
        error("分析任务等待超时：${started.id.value}")
    }

    private fun sampleTxtBook(chapters: Int): ByteArray =
        (1..chapters)
            .joinToString("\n\n") { i ->
                val body = "港口潮汐起落之间，甲与乙逐一核对商船货单、往来书信与水手名册，丙在灯下记录每一处细节与约定。".repeat(14)
                "第${i}章 风起\n$body"
            }.toByteArray(Charsets.UTF_8)

    private fun handleIsolationStub(
        mode: String,
        req: String,
    ): Pair<Int, String> {
        if ("人物社区" in req) {
            return 200 to
                """{"groups":[{"name":"码头商会","chapter_order":1,"basis":"共事","members":[{"person":"P1","role":"核心"},{"person":"P2","role":"搭档"}]}]}"""
        }
        val order = chapterOrderIn(req)
        if (mode == "fail_ch2" && order == 2) return 401 to """{"error":{"message":"auth failed"}}"""
        val summary =
            when {
                mode == "fail_ch2" && order == 1 -> "未发布新摘要"
                mode == "rerun_ch3" && order == 3 -> "重跑第三章摘要"
                order == 1 -> "首版第一章摘要"
                else -> "第${order}章摘要"
            }
        return 200 to simpleStage1Json(summary)
    }

    private fun handleRerunStub(
        req: String,
        failFaction: Boolean,
    ): Pair<Int, String> {
        if ("人物社区" in req) {
            return if (failFaction) {
                200 to "{}"
            } else {
                200 to
                    """{"groups":[{"name":"同行会","chapter_order":1,"basis":"结伴","members":[{"person":"P1","role":"主力"},{"person":"P2","role":"成员"}]}]}"""
            }
        }
        return 200 to simpleStage1Json("第${chapterOrderIn(req)}章情节")
    }

    private fun chapterOrderIn(req: String): Int =
        Regex("第 (\\d+) 章")
            .find(req)
            ?.groupValues
            ?.get(1)
            ?.toInt() ?: 1

    private fun simpleStage1Json(summary: String): String =
        """{"persons":[{"id":"p1","names":[{"name":"甲","kind":"formal"}],"gender":"male","role":"主角"},{"id":"p2","names":[{"name":"乙","kind":"formal"}],"gender":"female","role":"伙伴"},{"id":"p3","names":[{"name":"丙","kind":"formal"}],"gender":"male","role":"见证人"}],"relations":[{"person":"p1","term":"朋友","of":"p2","state":"establish","verdict":"supported","p":[1],"note":"共事"}],"interactions":[],"summary":"$summary"}"""
}
