// 模型协议探针：使用指定服务商的连接和模型，不把连接地址与密钥返回后台。
package com.zhiying.infrastructure.llm

import com.zhiying.application.diagnostics.CheckOutcome
import com.zhiying.application.diagnostics.ModelFailure
import com.zhiying.application.diagnostics.ModelProbe
import com.zhiying.application.diagnostics.ModelTarget
import com.zhiying.application.diagnostics.ProbeCheck
import com.zhiying.application.diagnostics.ThinkingMode
import com.zhiying.application.diagnostics.TokenUsage
import com.zhiying.application.error.AppException
import com.zhiying.infrastructure.config.ZhiYingProperties
import org.springframework.ai.chat.model.ChatResponse
import org.springframework.ai.chat.prompt.Prompt
import org.springframework.ai.openai.OpenAiChatOptions
import org.springframework.stereotype.Component
import java.util.UUID

/**
 * 基于 Spring AI OpenAI 兼容协议的模型探针。
 *
 * 每项检查只验证一种 V2 实际依赖的协议能力，结果只看回复是否符合预期，不做任何业务判断。
 */
@Component
class SpringAiModelProbe(
    private val providers: ProviderChatModels,
    private val properties: ZhiYingProperties,
    private val thinking: ThinkingProtocol,
) : ModelProbe {
    /** 当前探测目标。 */
    override fun target(
        provider: String,
        model: String,
    ) = ModelTarget(provider, model)

    /** 执行一项检查；服务商配置异常向上抛出，其余模型调用异常归类为执行失败。 */
    override fun run(
        check: ProbeCheck,
        thinking: ThinkingMode,
        provider: String,
        model: String,
    ): CheckOutcome =
        try {
            val target = Target(providers.of(provider), thinking, model)
            when (check) {
                ProbeCheck.CHAT -> chat(target)
                ProbeCheck.STRUCTURED_OUTPUT -> structuredOutput(target)
            }
        } catch (e: AppException) {
            throw e
        } catch (e: Exception) {
            val failure = classifyFailure(e)
            CheckOutcome.Failed(failure, "模型连接检查失败（${failure.name}）")
        }

    /** 普通对话：要求模型原样复述一段随机校验码（与回复语言无关，避免被意译）。 */
    private fun chat(target: Target): CheckOutcome {
        val code = newProbeCode()
        val result = request(target, "原样回复这段校验码，不要添加其他内容：$code")
        val reply = replyOf(result.response)
        return expect(code in reply, "回复：${preview(reply)}", result)
    }

    /** 结构化输出：按 V2 同款紧凑 JSON 指令与宽松提取校验回复结构及随机校验码。 */
    private fun structuredOutput(target: Target): CheckOutcome {
        val code = newProbeCode()
        val result = request(target, "只返回一个 JSON 对象，不要包含其他文字：{\"code\":\"$code\",\"ok\":true}")
        val reply = replyOf(result.response)
        val json =
            LlmJson.extractJsonObject(reply)
                ?: return CheckOutcome.Failed(ModelFailure.UNEXPECTED_REPLY, "回复不是有效 JSON：${preview(reply)}")
        val answer =
            try {
                LlmJson.mapper.readValue(json, ProbeJsonAnswer::class.java)
            } catch (_: Exception) {
                return CheckOutcome.Failed(ModelFailure.UNEXPECTED_REPLY, "JSON 解析失败：${preview(reply)}")
            }
        return expect(answer.code == code && answer.ok == true, "解析结果：$answer", result)
    }

    /** 一次探测的服务商、思考模式与模型。 */
    private class Target(
        val provider: ProviderModel,
        val thinking: ThinkingMode,
        val model: String,
    )

    private class ProbeCallResult(
        val response: ChatResponse,
        val wire: ThinkingWire,
        val downgraded: Boolean,
    )

    /** 按思考协议候选链发探测请求；上游 400/422 拒绝思考参数时记录 unfit 并自动降级。 */
    private fun request(
        target: Target,
        user: String,
    ): ProbeCallResult {
        if (target.thinking == ThinkingMode.DEFAULT) {
            return ProbeCallResult(callOnce(target, user, ThinkingWire.NONE, false), ThinkingWire.NONE, false)
        }
        val enabled = target.thinking == ThinkingMode.ENABLED
        val wires = thinking.candidates(target.provider, target.model, enabled)
        for (idx in wires.indices) {
            val wire = wires[idx]
            try {
                return ProbeCallResult(callOnce(target, user, wire, enabled), wire, idx > 0)
            } catch (e: Exception) {
                if (idx + 1 < wires.size && thinking.isParamRejection(e, wire)) {
                    thinking.markUnfit(target.provider, target.model, enabled, wire)
                    continue
                }
                throw e
            }
        }
        error("思考协议候选链不能为空")
    }

    private fun callOnce(
        target: Target,
        user: String,
        wire: ThinkingWire,
        enabled: Boolean,
    ): ChatResponse {
        val options =
            OpenAiChatOptions
                .builder()
                .model(target.model)
                .temperature(properties.modelCall.temperature)
                .timeout(properties.modelCall.probeTimeout)
        thinking.apply(options, wire, enabled)
        return target.provider.chatModel.call(Prompt(user, options.build()))
    }

    /** 生成一次探测用的随机校验码。 */
    private fun newProbeCode(): String = UUID.randomUUID().toString().take(8)

    /** 取模型最终回复文本。 */
    private fun replyOf(response: ChatResponse?): String =
        response
            ?.result
            ?.output
            ?.text
            .orEmpty()
            .trim()

    /** 截断过长的模型原文，避免诊断详情膨胀。 */
    private fun preview(text: String): String =
        if (text.length > MAX_DETAIL_CHARS) text.take(MAX_DETAIL_CHARS) + "…" else text

    /** 满足预期时记为通过并附思考协议、用量与是否返回思考内容，否则记为回复不符合预期。 */
    private fun expect(
        satisfied: Boolean,
        detail: String,
        result: ProbeCallResult,
    ): CheckOutcome =
        if (satisfied) {
            val wireNote = if (result.downgraded) "协议：${result.wire.label}（自动降级）" else "协议：${result.wire.label}"
            CheckOutcome.Passed("$detail；$wireNote；${reasoningNote(result.response)}", usageOf(result.response))
        } else {
            CheckOutcome.Failed(ModelFailure.UNEXPECTED_REPLY, detail)
        }

    /** 说明回复是否带有思考内容，用于确认思考模式开关是否生效。 */
    private fun reasoningNote(response: ChatResponse?): String {
        val reasoning =
            response
                ?.result
                ?.output
                ?.metadata
                ?.get("reasoningContent")
                ?.toString()
        return if (reasoning.isNullOrBlank()) "无思考内容" else "含思考内容 ${reasoning.length} 字"
    }

    /** 读取本次调用的 token 用量。 */
    private fun usageOf(response: ChatResponse?): TokenUsage? =
        response?.metadata?.usage?.let {
            TokenUsage(it.promptTokens, it.completionTokens, it.totalTokens)
        }

    private companion object {
        const val MAX_DETAIL_CHARS = 120
    }
}

/** 结构化输出探测的目标结构。 */
data class ProbeJsonAnswer(
    val code: String? = null,
    val ok: Boolean? = null,
)
