// 思考模式请求协议解析与运行时自愈缓存：按服务商地址、模型名与配置决定线缆字段，并在上游拒绝思考参数时降级记忆。
package com.zhiying.infrastructure.llm

import com.openai.errors.OpenAIServiceException
import com.zhiying.application.llm.ThinkingStyle
import org.springframework.ai.openai.OpenAiChatOptions
import org.springframework.stereotype.Component
import java.net.URI
import java.util.Collections

/** 实际写入 OpenAI 兼容请求体的思考参数协议。 */
enum class ThinkingWire(
    val label: String,
) {
    /** OpenAI 标准顶层字段 `reasoning_effort`。 */
    REASONING_EFFORT("reasoning_effort"),

    /** DeepSeek / 方舟 / 智谱扩展字段 `thinking.type`。 */
    DEEPSEEK("thinking.type"),

    /** 通义 / 硅基流动 / vLLM 扩展字段 `enable_thinking`。 */
    ENABLE_THINKING("enable_thinking"),

    /** 不附加任何思考控制字段。 */
    NONE("省略思考参数"),
}

/**
 * 思考参数协议解析器与 `unfit` 自愈缓存。
 *
 * 借鉴 Magpie 设计：默认 [ThinkingStyle.AUTO] 不要求用户背诵厂商方言，直连已知官方域名直出对应字段，
 * 其余中转站 / 网关（含 Magpie、OpenAI、OpenRouter 等）优先走标准 `reasoning_effort`；
 * 若上游返回 400/422 明确拒绝该思考参数，立即标记 `(服务商版本, 模型, 开关, 协议)` 不适用并按候选链降级重试。
 */
@Component
class ThinkingProtocol {
    private val unfit: MutableMap<String, Boolean> =
        Collections.synchronizedMap(
            object : LinkedHashMap<String, Boolean>(MAX_UNFIT_ENTRIES, 0.75f, true) {
                override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>): Boolean = size > MAX_UNFIT_ENTRIES
            },
        )

    /** 返回当前服务商、模型与开关下应依次尝试的思考协议列表（至少包含一项）。 */
    fun candidates(
        provider: ProviderModel,
        model: String,
        enabled: Boolean,
    ): List<ThinkingWire> {
        val raw = rawCandidates(provider.thinkingStyle, provider.baseUrl, model)
        val filtered = raw.filterNot { wire -> wire != ThinkingWire.NONE && unfit.containsKey(unfitKey(provider, model, enabled, wire)) }
        return filtered.ifEmpty { listOf(ThinkingWire.NONE) }
    }

    /** 将选定思考协议应用到 Spring AI 请求选项。 */
    fun apply(
        builder: OpenAiChatOptions.Builder,
        wire: ThinkingWire,
        enabled: Boolean,
    ) {
        when (wire) {
            ThinkingWire.REASONING_EFFORT -> builder.reasoningEffort(if (enabled) "medium" else "none")
            ThinkingWire.DEEPSEEK -> builder.extraBody(mapOf("thinking" to mapOf("type" to if (enabled) "enabled" else "disabled")))
            ThinkingWire.ENABLE_THINKING -> builder.extraBody(mapOf("enable_thinking" to enabled))
            ThinkingWire.NONE -> Unit
        }
    }

    /** 记录某思考协议被当前服务商的该模型拒绝，后续请求直接跳过。 */
    fun markUnfit(
        provider: ProviderModel,
        model: String,
        enabled: Boolean,
        wire: ThinkingWire,
    ) {
        if (wire == ThinkingWire.NONE) return
        unfit[unfitKey(provider, model, enabled, wire)] = true
    }

    /** 判断上游异常是否为 400/422 明确拒绝当前所发思考参数。 */
    fun isParamRejection(
        error: Throwable,
        wire: ThinkingWire,
    ): Boolean {
        if (wire == ThinkingWire.NONE) return false
        val serviceEx =
            generateSequence(error) { it.cause }
                .take(MAX_CAUSE_DEPTH)
                .firstNotNullOfOrNull { it as? OpenAIServiceException }
                ?: return false
        val param = serviceEx.param().orElse("")
        val detail = listOfNotNull(param, serviceEx.message, serviceEx.body().toString()).joinToString(" ")
        return isParamRejection(serviceEx.statusCode(), param, detail, wire)
    }

    internal fun rawCandidates(
        style: ThinkingStyle,
        baseUrl: String,
        model: String,
    ): List<ThinkingWire> =
        when (style) {
            ThinkingStyle.NONE -> listOf(ThinkingWire.NONE)
            ThinkingStyle.REASONING_EFFORT -> listOf(ThinkingWire.REASONING_EFFORT)
            ThinkingStyle.DEEPSEEK -> listOf(ThinkingWire.DEEPSEEK)
            ThinkingStyle.ENABLE_THINKING -> listOf(ThinkingWire.ENABLE_THINKING)
            ThinkingStyle.AUTO -> autoCandidates(baseUrl, model)
        }

    internal fun isParamRejection(
        status: Int,
        param: String,
        detail: String,
        wire: ThinkingWire,
    ): Boolean {
        val rule = REJECTION_RULES[wire] ?: return false
        if (status !in REJECTION_STATUSES) return false
        val text = detail.lowercase()
        return rule.paramKeyword in param.lowercase() ||
            rule.pattern.containsMatchIn(text) ||
            ALWAYS_THINKS_REJECTION.containsMatchIn(text)
    }

    private fun autoCandidates(
        baseUrl: String,
        model: String,
    ): List<ThinkingWire> {
        val host = hostOf(baseUrl)
        return when {
            matchesHost(host, DEEPSEEK_HOSTS) -> listOf(ThinkingWire.DEEPSEEK, ThinkingWire.NONE)
            matchesHost(host, ENABLE_THINKING_HOSTS) -> listOf(ThinkingWire.ENABLE_THINKING, ThinkingWire.NONE)
            matchesHost(host, REASONING_EFFORT_HOSTS) -> listOf(ThinkingWire.REASONING_EFFORT, ThinkingWire.NONE)
            else -> listOfNotNull(ThinkingWire.REASONING_EFFORT, modelFallbackWire(model), ThinkingWire.NONE)
        }
    }

    private fun modelFallbackWire(model: String): ThinkingWire? {
        val bare = model.substringAfterLast('/').trim().lowercase()
        return when {
            bare.startsWith("qwen") || bare.startsWith("qwq") -> ThinkingWire.ENABLE_THINKING
            bare.startsWith("deepseek") || bare.startsWith("glm") || bare.startsWith("doubao") -> ThinkingWire.DEEPSEEK
            else -> null
        }
    }

    private fun hostOf(baseUrl: String): String =
        runCatching {
            URI
                .create(baseUrl.trim())
                .host
                .orEmpty()
                .lowercase()
        }.getOrDefault("")

    private fun matchesHost(
        host: String,
        suffixes: Set<String>,
    ): Boolean = host.isNotEmpty() && suffixes.any { s -> host == s || host.endsWith(".$s") }

    private fun unfitKey(
        provider: ProviderModel,
        model: String,
        enabled: Boolean,
        wire: ThinkingWire,
    ): String = "${provider.providerId}@${provider.version}|${model.trim().lowercase()}|$enabled|${wire.name}"

    private class RejectionRule(
        val paramKeyword: String,
        val pattern: Regex,
    )

    private companion object {
        const val MAX_UNFIT_ENTRIES = 512
        const val MAX_CAUSE_DEPTH = 16
        val REJECTION_STATUSES = setOf(400, 422)

        val DEEPSEEK_HOSTS = setOf("deepseek.com", "volces.com", "volcengine.com", "bigmodel.cn", "z.ai")
        val ENABLE_THINKING_HOSTS =
            setOf("dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "siliconflow.cn", "siliconflow.com", "modelscope.cn")
        val REASONING_EFFORT_HOSTS = setOf("openai.com", "openrouter.ai", "generativelanguage.googleapis.com", "x.ai", "groq.com")

        val REJECTION_RULES =
            mapOf(
                ThinkingWire.REASONING_EFFORT to RejectionRule("reasoning", Regex("reasoning[_ .]?effort|extra_forbidden|additional properties.*reasoning")),
                ThinkingWire.DEEPSEEK to RejectionRule("thinking", Regex("\\bthinking\\b|extra_forbidden|additional properties.*thinking")),
                ThinkingWire.ENABLE_THINKING to RejectionRule("thinking", Regex("enable_thinking|\\bthinking\\b|extra_forbidden")),
            )
        val ALWAYS_THINKS_REJECTION =
            Regex("always engages in thinking|thinking (?:can ?not|can't) be (?:disabled|turned off)|思考.{0,12}(?:不可|无法|不能|不支持)")
    }
}
