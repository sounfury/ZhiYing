// V2 三阶段基准入口：复用临时书库、评测集导入与 EvaluationScorer，输出分阶段耗时、token、得分与关系演化时间线。
package benchmark

import com.zhiying.ZhiYingApplication
import com.zhiying.application.account.AccountStore
import com.zhiying.application.analyze.run.AnalysisSettings
import com.zhiying.application.evaluation.EvaluationSuiteStore
import com.zhiying.application.importbook.ImportBook
import com.zhiying.application.library.LibraryQueries
import com.zhiying.application.llm.CancelSignal
import com.zhiying.application.llm.ModelCallBudget
import com.zhiying.application.llm.ModelCallControl
import com.zhiying.application.llm.ModelSettings
import com.zhiying.application.llm.ModelSnapshot
import com.zhiying.application.settings.AppSettings
import com.zhiying.application.v2.V2Pipeline
import com.zhiying.domain.account.Account
import com.zhiying.domain.evaluation.EvaluationScorer
import com.zhiying.domain.evaluation.GoldSuite
import com.zhiying.domain.library.Chapter
import com.zhiying.domain.relations.BuiltInRelationTypes
import org.springframework.beans.factory.getBean
import org.springframework.boot.WebApplicationType
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.context.ApplicationContext
import tools.jackson.module.kotlin.jacksonObjectMapper
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import javax.sql.DataSource

private data class Sample(
    val gold: GoldSuite,
    val chapters: List<Chapter>,
    val digest: String,
)

private fun ApplicationContext.loadSample(
    name: String,
    admin: Account,
): Sample {
    val suites = getBean<EvaluationSuiteStore>()
    val gold = suites.load(name)
    require(gold.chapters.isNotEmpty()) { "没有标注章节" }
    val source = suites.source(name)
    val book = getBean<ImportBook>().import(source.fileName, source.content, admin).overview.book
    val library = getBean<LibraryQueries>()
    val chapters = library.listAnalyzableChapters(book.id).sortedBy { it.order }.map { library.readChapter(it.id) }
    val issues = EvaluationScorer.goldIssues(gold, chapters)
    require(issues.isEmpty()) { issues.joinToString("\n") }
    val ids =
        BuiltInRelationTypes
            .library()
            .types
            .map { it.id.value }
            .toSet()
    val types =
        gold.chapters.flatMap { c ->
            (c.required + c.optional).flatMap { it.criteria.typeIds } + c.forbidden.flatMap { it.criteria.typeIds }
        }
    require((types - ids).isEmpty()) { "未知类型 ${types - ids}" }
    val selected = chapters.take(gold.chapters.size)
    println(
        "${gold.book} · 正文 ${selected.size}/${chapters.size} 章 · ord ${selected.map { it.order }} · ${selected.sumOf { it.text.length }} 字符 · 必有 ${gold.chapters.sumOf {
            it.required.size
        }} · 禁止 ${gold.chapters.sumOf { it.forbidden.size }}",
    )
    // 样本与正式书库隔离，评分只接收同一段连续的标注正文。
    return Sample(gold.copy(chapterCount = selected.size), selected, book.source.value)
}

/** 只读附加原库，只复制选中服务商的密文、模型配置与提示快照。 */
private fun ApplicationContext.configureModel(admin: Account): ModelSnapshot {
    val file = Path.of(environment.getProperty("ZHIYING_DATA_DIR", "data"), "zhiying.db").toAbsolutePath()
    require(Files.isRegularFile(file)) { "请先在后台配置模型" }
    getBean<DataSource>().connection.use { db ->
        db.prepareStatement("ATTACH DATABASE ? AS origin").use {
            it.setString(1, "${file.toUri()}?mode=ro")
            it.execute()
        }
        try {
            db
                .prepareStatement(
                    """INSERT INTO model_providers (id,name,base_url,api_key_cipher,key_hint,thinking_style,updated_at,updated_by)
                   SELECT id,name,base_url,api_key_cipher,key_hint,thinking_style,updated_at,?
                   FROM origin.model_providers WHERE id IN
                   (SELECT json_extract(value_json,'$.providerId') FROM origin.app_settings WHERE setting_group='model')""",
                ).use {
                    it.setString(1, admin.id)
                    it.executeUpdate()
                }
            db
                .prepareStatement(
                    """INSERT INTO app_settings (setting_group,setting_key,value_json,updated_at,updated_by)
                   SELECT setting_group,setting_key,value_json,updated_at,? FROM origin.app_settings WHERE setting_group IN ('model','params','prompt')""",
                ).use {
                    it.setString(1, admin.id)
                    it.executeUpdate()
                }
        } finally {
            db.createStatement().use { it.execute("DETACH DATABASE origin") }
        }
    }
    return getBean<ModelSettings>().snapshot()
}

internal fun withLibrary(
    dir: String,
    live: Boolean,
    extraArgs: List<String> = emptyList(),
    action: (ApplicationContext) -> Unit,
) {
    val data = Files.createTempDirectory("zhiying-eval-")
    try {
        SpringApplicationBuilder(ZhiYingApplication::class.java)
            .web(WebApplicationType.NONE)
            .run(
                "--zhiying.storage.data-dir=$data",
                "--zhiying.eval.dir=$dir",
                "--zhiying.analysis.concurrency=1",
                "--zhiying.accounts.admin-password=${UUID.randomUUID()}",
                "--logging.file.name=$data/benchmark.log",
                "--spring.main.banner-mode=off",
                "--logging.level.root=WARN",
                *if (live) emptyArray() else arrayOf("--zhiying.llm.secret-key=${UUID.randomUUID()}"),
                *extraArgs.toTypedArray(),
            ).use(action)
    } finally {
        data.toFile().deleteRecursively()
    }
}

private fun ApplicationContext.runV2(
    name: String,
    live: Boolean,
    concurrency: Int,
    output: Path?,
) {
    val admin = requireNotNull(getBean<AccountStore>().administrator())
    val sample = loadSample(name, admin)
    if (!live || output == null) return
    val models = configureModel(admin)
    val prompts = getBean<AppSettings>().promptSnapshot()
    val control = ModelCallControl(ModelCallBudget(), CancelSignal.NEVER, models, prompts)
    val pipeline = getBean<V2Pipeline>()
    val config = getBean<AnalysisSettings>().pipeline.copy(concurrency = concurrency)
    val bookId = sample.chapters.first().bookId
    val result = pipeline.run(bookId, sample.chapters, control, config)
    val report = EvaluationScorer.score(sample.gold, result.revision, sample.chapters)
    val totalChars = sample.chapters.sumOf { it.text.length }
    val s1 = result.stats.stage1
    val total = result.stats.total
    val summary =
        linkedMapOf(
            "mode" to "V2_THREE_STAGE",
            "concurrency" to concurrency,
            "model" to models.reading.model,
            "thinking" to models.reading.thinking,
            "sourceSha256" to sample.digest,
            "chunks" to result.chunkCosts.size,
            "stage1Requests" to s1.requests,
            "stage1Input" to s1.usage.input,
            "stage1Output" to s1.usage.output,
            "stage2Requests" to result.stats.stage2.requests,
            "stage2Input" to result.stats.stage2.usage.input,
            "stage2Output" to result.stats.stage2.usage.output,
            "stage3Requests" to (result.stats.stage3Reconcile.requests + result.stats.stage3Factions.requests),
            "stage3Input" to (result.stats.stage3Reconcile.usage.input + result.stats.stage3Factions.usage.input),
            "stage3Output" to (result.stats.stage3Reconcile.usage.output + result.stats.stage3Factions.usage.output),
            "totalMs" to result.stats.wallMs,
            "totalRequests" to total.requests,
            "totalInput" to total.usage.input,
            "totalOutput" to total.usage.output,
            "totalTokens" to total.usage.total,
            "tokensPer10kChars" to total.usage.total.toLong() * 10000 / totalChars,
            "ambiguousClusters" to result.ambiguousClusters,
            "communities" to result.communities.size,
            "factions" to result.revision.affiliations.groups.size,
            "timelines" to result.timelines.size,
            "selfLoopsDropped" to result.selfLoopsDropped,
            "score" to report.score,
            "tiers" to report.tiers,
            "metrics" to report.metrics.associate { it.key to it.value },
            "wrongMerges" to report.wrongMerges.size,
        )
    val json = jacksonObjectMapper()
    Files.createDirectories(output)
    val detail =
        summary +
            mapOf(
                "chunkCosts" to result.chunkCosts,
                "timelines" to result.timelines,
                "communities" to result.communities,
                "report" to report,
            )
    json.writerWithDefaultPrettyPrinter().writeValue(output.resolve("V2.json").toFile(), detail)
    println(json.writeValueAsString(summary))
}

object V2Benchmark {
    @JvmStatic
    fun main(args: Array<String>) {
        val name = args.firstOrNull() ?: "harbor"
        require(name.matches(Regex("[a-zA-Z0-9_-]+"))) { "非法评测集名：$name" }
        val live = "--live" in args
        val concurrency = args.firstOrNull { it.startsWith("--concurrency=") }?.substringAfter('=')?.toInt() ?: 4
        val dir = if (Files.isDirectory(Path.of("../eval/benchmarks", name))) "../eval/benchmarks" else "../eval"
        val output = if (live) Path.of("../eval/runs/v2", name, UUID.randomUUID().toString()) else null
        if (output != null) println("本轮 V2 报告 $output（concurrency=$concurrency）")
        withLibrary(dir, live) { context -> context.runV2(name, live, concurrency, output) }
    }
}
