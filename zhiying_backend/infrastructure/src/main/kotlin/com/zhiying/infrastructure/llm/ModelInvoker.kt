// 单次模型请求的统一执行入口：并发限制、预算与取消检查、按执行政策重试、用量与耗时统计、失败归类。
// 四个分析调用点共用相同的请求策略。
package com.zhiying.infrastructure.llm

import com.zhiying.application.diagnostics.ModelFailure
import com.zhiying.application.diagnostics.TokenUsage
import com.zhiying.application.llm.ModelCallControl
import com.zhiying.application.llm.ModelCallStats
import com.zhiying.infrastructure.config.ZhiYingProperties
import org.springframework.ai.chat.messages.Message
import org.springframework.ai.chat.model.ChatResponse
import org.springframework.ai.chat.prompt.Prompt
import org.springframework.ai.openai.OpenAiChatOptions
import org.springframework.ai.tool.ToolCallback
import org.springframework.stereotype.Component
import java.util.concurrent.Semaphore

/**
 * 单次请求的差异化设置。
 *
 * 入参：[provider] 服务商 ID；[model] 模型名；[thinking] 是否开启思考模式；[tools] 本次请求携带的工具定义；
 * [providerVersion] 任务启动时冻结的服务商连接版本（可选）。
 */
data class CallSpec(
    val model: String,
    val thinking: Boolean = false,
    val tools: List<ToolCallback> = emptyList(),
    val provider: String,
    val providerVersion: String? = null,
)

/** 一次执行内的累计统计器；同一次执行中的多次请求（含重试）都累加到这里。非线程安全，一次执行一个。 */
class CallMeter {
    private val startedNanos = System.nanoTime()
    private var requests = 0
    private var input = 0
    private var output = 0
    private var total = 0

    /** 记录发出了一次请求。 */
    fun requestSent() {
        requests++
    }

    /** 累加一次响应的 token 用量。 */
    fun addUsage(usage: TokenUsage) {
        input += usage.input
        output += usage.output
        total += usage.total
    }

    /** 当前累计统计，耗时从统计器创建时起算。 */
    fun stats() =
        ModelCallStats(
            requests,
            TokenUsage(input, output, total),
            (System.nanoTime() - startedNanos) / NANOS_PER_MILLI,
        )

    private companion object {
        const val NANOS_PER_MILLI = 1_000_000
    }
}

/** 单次请求（含其重试）的结果。 */
sealed interface InvokeResult {
    /** 取得回复。 */
    data class Reply(
        val response: ChatResponse,
    ) : InvokeResult

    /** 执行失败；不等于任何语义结论。 */
    data class Failed(
        val failure: ModelFailure,
        val message: String,
    ) : InvokeResult
}

/**
 * 模型请求执行器。
 *
 * SDK 的 max-retries 已设为 0，限流、超时、网络与服务端错误的重试只在这里按 `zhiying.model-call.*` 发生；
 * 鉴权、余额不足、参数被拒不重试。全局并发由信号量限制，预算与取消在每次请求前检查。
 */
@Component
class ModelInvoker(
    private val providers: ProviderChatModels,
    private val properties: ZhiYingProperties,
    private val thinking: ThinkingProtocol,
) {
    private val policy = properties.modelCall
    private val permits = Semaphore(policy.maxConcurrentRequests)

    /**
     * 发出一次请求并按政策重试。
     *
     * 入参：[messages] 完整消息序列；[spec] 本次请求设置；[control] 任务级预算与取消；[meter] 累计统计器。
     * 出参：[InvokeResult.Reply] 或带失败类别的 [InvokeResult.Failed]，不抛出模型调用异常。
     */
    fun invoke(
        messages: List<Message>,
        spec: CallSpec,
        control: ModelCallControl,
        meter: CallMeter,
    ): InvokeResult {
        val provider =
            try {
                providers.of(spec.provider, spec.providerVersion)
            } catch (e: Exception) {
                return InvokeResult.Failed(ModelFailure.AUTHENTICATION, e.message ?: "模型服务商不可用")
            }
        val wires = thinking.candidates(provider, spec.model, spec.thinking)
        var wireIdx = 0
        var prompt = Prompt(messages, optionsOf(spec, wires[wireIdx]))
        var retries = 0
        while (true) {
            // 流程：先快速检查取消 → 获取并发许可 → 拿到许可后再次检查取消再预占预算并发送 → 思考参数被拒立刻降级，其余可重试失败在许可外退避
            if (control.cancel.isCancelled()) return InvokeResult.Failed(ModelFailure.CANCELLED, "任务已取消")
            val attempt = attemptOnce(provider, prompt, control, meter)
            if (attempt is Attempt.Ok) {
                val usage = usageOf(attempt.response)
                meter.addUsage(usage)
                control.budget.recordTokens(usage)
                return InvokeResult.Reply(attempt.response)
            }
            val failed = attempt as Attempt.Err
            if (canDowngradeThinking(failed, wires, wireIdx)) {
                thinking.markUnfit(provider, spec.model, spec.thinking, wires[wireIdx])
                wireIdx++
                prompt = Prompt(messages, optionsOf(spec, wires[wireIdx]))
                continue
            }
            if (failed.failure !in RETRYABLE || retries >= policy.maxRetries) {
                return InvokeResult.Failed(failed.failure, failed.message)
            }
            retries++
            if (!sleepBackoff(retries, control)) return InvokeResult.Failed(ModelFailure.CANCELLED, "重试等待期间已取消")
        }
    }

    private fun canDowngradeThinking(
        failed: Attempt.Err,
        wires: List<ThinkingWire>,
        wireIdx: Int,
    ): Boolean = failed.error != null && wireIdx + 1 < wires.size && thinking.isParamRejection(failed.error, wires[wireIdx])

    /** 在并发许可内先重检取消并预留预算，再发一次请求，避免取消后等待许可的线程真正发出模型请求。 */
    private fun attemptOnce(
        provider: ProviderModel,
        prompt: Prompt,
        control: ModelCallControl,
        meter: CallMeter,
    ): Attempt {
        try {
            permits.acquire()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return Attempt.Err(ModelFailure.CANCELLED, "等待并发许可时被中断")
        }
        return try {
            if (control.cancel.isCancelled()) {
                Attempt.Err(ModelFailure.CANCELLED, "任务已取消")
            } else if (!control.budget.tryReserve()) {
                Attempt.Err(ModelFailure.BUDGET_EXHAUSTED, "请求数或 token 预算已耗尽")
            } else {
                meter.requestSent()
                Attempt.Ok(provider.chatModel.call(prompt))
            }
        } catch (e: Exception) {
            Attempt.Err(classifyFailure(e), e.message ?: e.javaClass.name, e)
        } finally {
            permits.release()
        }
    }

    /** 指数退避等待；被中断或取消返回 false。 */
    private fun sleepBackoff(
        retries: Int,
        control: ModelCallControl,
    ): Boolean {
        val base = policy.retryBaseDelay.toMillis()
        var remaining = minOf(base shl (retries - 1).coerceAtMost(MAX_SHIFT), policy.retryMaxDelay.toMillis())
        while (remaining > 0) {
            if (control.cancel.isCancelled()) return false
            val step = minOf(remaining, CANCEL_POLL_MILLIS)
            try {
                Thread.sleep(step)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            }
            remaining -= step
        }
        return !control.cancel.isCancelled()
    }

    /** 由任务快照与选定思考协议构造选项，携带工具定义，工具由调用方执行。 */
    private fun optionsOf(
        spec: CallSpec,
        wire: ThinkingWire,
    ): OpenAiChatOptions {
        val builder =
            OpenAiChatOptions
                .builder()
                .model(spec.model)
                .temperature(policy.temperature)
                .timeout(policy.timeout)
        thinking.apply(builder, wire, spec.thinking)
        if (spec.tools.isNotEmpty()) builder.toolCallbacks(spec.tools)
        return builder.build()
    }

    /** 读取响应的 token 用量；供应商没返回时记为 0。 */
    private fun usageOf(response: ChatResponse): TokenUsage =
        response.metadata.usage.let { TokenUsage(it.promptTokens ?: 0, it.completionTokens ?: 0, it.totalTokens ?: 0) }

    private sealed interface Attempt {
        data class Ok(
            val response: ChatResponse,
        ) : Attempt

        data class Err(
            val failure: ModelFailure,
            val message: String,
            val error: Throwable? = null,
        ) : Attempt
    }

    private companion object {
        /** 可重试的瞬时失败。 */
        val RETRYABLE =
            setOf(
                ModelFailure.RATE_LIMITED,
                ModelFailure.TIMEOUT,
                ModelFailure.NETWORK,
                ModelFailure.PROVIDER_ERROR,
            )

        /** 退避位移上限，防止溢出。 */
        const val MAX_SHIFT = 20

        /** 退避等待期间检查取消的步长（毫秒）。 */
        const val CANCEL_POLL_MILLIS = 50L
    }
}
