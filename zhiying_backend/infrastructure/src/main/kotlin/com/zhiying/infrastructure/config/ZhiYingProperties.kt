// 集中配置：项目自有的全部可调参数（zhiying.*）在此类型化绑定并校验，代码中不再散落 @Value。
package com.zhiying.infrastructure.config

import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.context.annotation.Configuration
import java.nio.file.Path
import java.time.Duration
import java.time.ZoneId

/**
 * 项目配置根，对应 application.yml 中的 `zhiying.*`。
 *
 * 新增可调参数时在对应分组加字段并在 init 中校验；应用层需要的参数由基础设施组装成应用层自己的设置对象再注入，
 * 不让应用层依赖本类。启动时校验失败直接报错，不带病运行。
 */
@ConfigurationProperties(prefix = "zhiying")
data class ZhiYingProperties(
    val llm: LlmProperties,
    val storage: StorageProperties,
    val `import`: ImportProperties,
    val modelCall: ModelCallProperties = ModelCallProperties(),
    val reading: ReadingProperties = ReadingProperties(),
    val graph: GraphProperties = GraphProperties(),
    val affiliations: AffiliationProperties = AffiliationProperties(),
    val analysis: AnalysisProperties = AnalysisProperties(),
    val eval: EvalProperties = EvalProperties(),
    val examples: ExampleProperties = ExampleProperties(),
    val accounts: AccountProperties = AccountProperties(),
    val quota: QuotaProperties = QuotaProperties(),
)

/** 配额时区仍由部署配置提供，上限从后台设置读取。 */
data class QuotaProperties(
    val timeZone: ZoneId = ZoneId.of("Asia/Shanghai"),
)

/** 示例书固定链接目录；访问权限统一由账号与书籍归属决定。 */
data class ExampleProperties(
    val books: Map<String, String> = emptyMap(),
)

/** 首次启动的管理员凭据与持久登录配置，密码不进入配置日志。 */
data class AccountProperties(
    val adminUsername: String = "admin",
    val adminPassword: String = "",
    val sessionLifetime: Duration = Duration.ofDays(30),
    val secureCookie: Boolean = false,
) {
    init {
        require(!sessionLifetime.isNegative && !sessionLifetime.isZero) { "zhiying.accounts.session-lifetime 必须为正" }
    }

    override fun toString() =
        "AccountProperties(adminUsername=$adminUsername, sessionLifetime=$sessionLifetime, secureCookie=$secureCookie)"
}

/** 加密后台服务商 API Key 的主密钥；为空时仍可启动，但不能保存或使用服务商密钥。 */
data class LlmProperties(
    val secretKey: String = "",
) {
    /** 打印配置时隐藏主密钥。 */
    override fun toString() = "LlmProperties()"
}

/**
 * 评测（DESIGN §7）：[dir] 评测目录，下面每个含 `suite.json` 的子目录是一个评测集，运行记录写到 `runs/`；
 * 相对路径按启动目录解析（bootRun 为 zhiying_backend/）。以字符串绑定：Spring 把 `../` 开头的值按资源路径转换 Path 会失败。
 */
data class EvalProperties(
    val dir: String = "../eval",
) {
    /** 评测目录。 */
    val path: Path get() = Path.of(dir)
}

/**
 * 本地存储位置。数据库文件与书籍源文件都放在 [dataDir] 下；不存在时启动自动创建。
 *
 * 入参：[dataDir] 数据目录，相对路径按启动目录解析（bootRun 为 zhiying_backend/）。
 */
data class StorageProperties(
    val dataDir: Path,
) {
    /** SQLite 数据库文件。 */
    val databaseFile: Path get() = dataDir.resolve("zhiying.db")

    /** 书籍源文件（EPUB 等）目录。 */
    val booksDir: Path get() = dataDir.resolve("books")
}

/**
 * 书籍导入参数（zhiying.import.*）。
 *
 * 入参：[minChapterWords] 章节参与分析的最低字数，低于它的章节仍保留在书中但标记为不参与分析；
 * [maxTitleLineLength] 正则切章时，章节标记所在行不超过此长度就整行作为章节标题；
 * [txtSegmentChars] TXT 按长度分段时每段约多少字；[txtAutoMinChars]、[txtAutoMaxChars] 自动选分章方案时平均章长的可接受范围；
 * [ebookConvertBin]、[ebookConvertTimeout] MOBI / AZW3 转 EPUB 使用的外部命令（Calibre ebook-convert）及超时。
 */
data class ImportProperties(
    val minChapterWords: Int,
    val maxTitleLineLength: Int,
    val txtSegmentChars: Int = 10000,
    val txtAutoMinChars: Int = 500,
    val txtAutoMaxChars: Int = 50000,
    val ebookConvertBin: String = "ebook-convert",
    val ebookConvertTimeout: Duration = Duration.ofSeconds(120),
) {
    init {
        require(minChapterWords >= 0) { "zhiying.import.min-chapter-words 不能为负" }
        require(maxTitleLineLength >= 0) { "zhiying.import.max-title-line-length 不能为负" }
        require(txtSegmentChars > 0) { "zhiying.import.txt-segment-chars 必须为正" }
        require(txtAutoMinChars in 1..txtAutoMaxChars) { "zhiying.import.txt-auto-min-chars / txt-auto-max-chars 范围不合法" }
        require(ebookConvertBin.isNotBlank()) { "zhiying.import.ebook-convert-bin 不能为空" }
        require(!ebookConvertTimeout.isNegative && !ebookConvertTimeout.isZero) { "zhiying.import.ebook-convert-timeout 必须为正" }
    }
}

/**
 * 出图参数（zhiying.graph.*）：展示分 = 类型基础分 + 出现章数 × [perChapter] + 带原文片段证据加分，只用于排序与默认过滤。
 *
 * 入参：[hardBase]、[mediumBase]、[softBase] 各硬度的基础分；[defaultMinAppearance] 路人过滤的默认最少出场章数。
 */
data class GraphProperties(
    val hardBase: Double = 30.0,
    val mediumBase: Double = 20.0,
    val softBase: Double = 10.0,
    val perChapter: Double = 0.5,
    val quotedEvidenceBonus: Double = 1.0,
    val defaultMinAppearance: Int = 2,
) {
    init {
        require(defaultMinAppearance >= 0) { "zhiying.graph.default-min-appearance 不能为负" }
    }
}

/** 势力归纳提示中的团体数量参考范围。 */
data class AffiliationProperties(
    val minGroups: Int = 5,
    val maxGroups: Int = 12,
) {
    init {
        require(minGroups >= 1 && maxGroups >= minGroups) { "zhiying.affiliations 团体数范围不合法" }
    }
}

/** 启用 [ZhiYingProperties] 绑定；放在基础设施层，web 编译期无需感知配置类。 */
@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(ZhiYingProperties::class)
class ZhiYingConfiguration

/**
 * 模型调用执行政策（对应 `zhiying.model-call.*`），所有调用点共用；SDK 自带重试已关闭，重试只在这里发生。
 *
 * 入参：[timeout] 单次请求超时；[probeTimeout] 后台连接探测单次超时；
 * [maxRetries] 失败后最多重试次数（仅限限流、超时、网络、服务端错误）；
 * [retryBaseDelay]、[retryMaxDelay] 指数退避的起始与上限；[maxConcurrentRequests] 全局同时在途的请求数；
 * [temperature] 采样温度。
 */
data class ModelCallProperties(
    val timeout: Duration = Duration.ofSeconds(120),
    val probeTimeout: Duration = Duration.ofSeconds(30),
    val maxRetries: Int = 2,
    val retryBaseDelay: Duration = Duration.ofMillis(500),
    val retryMaxDelay: Duration = Duration.ofSeconds(8),
    val maxConcurrentRequests: Int = 8,
    val temperature: Double = 0.0,
) {
    init {
        require(!timeout.isNegative && !timeout.isZero) { "zhiying.model-call.timeout 必须为正" }
        require(!probeTimeout.isNegative && !probeTimeout.isZero) { "zhiying.model-call.probe-timeout 必须为正" }
        require(maxRetries >= 0) { "zhiying.model-call.max-retries 不能为负" }
        require(maxConcurrentRequests >= 1) { "zhiying.model-call.max-concurrent-requests 至少为 1" }
    }
}

/** 阶段一切块字数上限与前文衔接长度。 */
data class ReadingProperties(
    val chunkMaxChars: Int = 4000,
    val overlapChars: Int = 240,
) {
    init {
        require(chunkMaxChars > 0 && overlapChars >= 0) { "zhiying.reading 切块配置不合法" }
    }
}

/** 任务并发与实体批量上限，模型调用预算为 0 时不限。 */
data class AnalysisProperties(
    val concurrency: Int = 4,
    val entityBatchMaxEntities: Int = 18,
    val maxRequests: Long = 0,
    val maxTokens: Long = 0,
) {
    init {
        require(concurrency >= 1) { "zhiying.analysis.concurrency 至少为 1" }
        require(entityBatchMaxEntities >= 1) { "zhiying.analysis.entity-batch-max-entities 至少为 1" }
        require(maxRequests >= 0 && maxTokens >= 0) { "zhiying.analysis 预算不能为负" }
    }
}
