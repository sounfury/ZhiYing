// 模型连接诊断编排：按指定模型与思考开关检查协议，报告不含连接凭据。
package com.zhiying.application.diagnostics

import com.zhiying.application.error.AppException
import com.zhiying.application.error.ErrorCode
import org.springframework.stereotype.Service
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.Future
import kotlin.time.Duration
import kotlin.time.measureTimedValue

/** 单项检查的结果及耗时。 */
data class CheckResult(
    val check: ProbeCheck,
    val outcome: CheckOutcome,
    val elapsed: Duration,
)

/** 一次完整探测的报告。 */
data class ModelProbeReport(
    val target: ModelTarget,
    val thinking: ThinkingMode,
    val results: List<CheckResult>,
) {
    /** 是否全部检查都通过。 */
    val passed: Boolean get() = results.all { it.outcome is CheckOutcome.Passed }
}

/**
 * 模型接入诊断：并行执行全部协议检查并汇总报告。
 *
 * 副作用：每项检查向模型服务发一次真实请求；某项失败不影响其余检查。
 */
@Service
class ModelDiagnostics(
    private val probe: ModelProbe,
) {
    /** 以指定思考模式并行执行全部检查，返回顺序与 [ProbeCheck.entries] 一致。 */
    fun run(
        thinking: ThinkingMode,
        provider: String,
        model: String,
    ): ModelProbeReport {
        if (provider.isBlank() || model.isBlank()) throw AppException(ErrorCode.INVALID_ARGUMENT, "服务商与模型名必填")
        val results =
            Executors.newVirtualThreadPerTaskExecutor().use { executor ->
                val futures =
                    ProbeCheck.entries.map { check ->
                        executor.submit<CheckResult> {
                            val (outcome, elapsed) = measureTimedValue { probe.run(check, thinking, provider, model) }
                            CheckResult(check, outcome, elapsed)
                        }
                    }
                futures.map(::awaitResult)
            }
        return ModelProbeReport(probe.target(provider, model), thinking, results)
    }

    private fun awaitResult(future: Future<CheckResult>): CheckResult =
        try {
            future.get()
        } catch (e: ExecutionException) {
            throw (e.cause ?: e)
        }
}
