// 模型连接诊断单元测试：验证并行探测、结果顺序稳定、部分失败回报与参数校验。
package diagnostics

import com.zhiying.application.diagnostics.CheckOutcome
import com.zhiying.application.diagnostics.ModelDiagnostics
import com.zhiying.application.diagnostics.ModelFailure
import com.zhiying.application.diagnostics.ModelProbe
import com.zhiying.application.diagnostics.ModelTarget
import com.zhiying.application.diagnostics.ProbeCheck
import com.zhiying.application.diagnostics.ThinkingMode
import com.zhiying.application.diagnostics.TokenUsage
import com.zhiying.application.error.AppException
import com.zhiying.application.error.ErrorCode
import com.zhiying.web.diagnostics.DiagnosticsController
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.http.HttpStatus
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class ModelDiagnosticsTest {
    @Test
    fun `probes run concurrently and preserve ProbeCheck order`() {
        val allStarted = CountDownLatch(ProbeCheck.entries.size)
        val structuredFinished = CountDownLatch(1)
        val probe =
            stubProbe { check, _, _, _ ->
                allStarted.countDown()
                assertTrue(allStarted.await(2, TimeUnit.SECONDS), "探测项应并行启动而非串行等待")
                if (check == ProbeCheck.CHAT) {
                    assertTrue(structuredFinished.await(2, TimeUnit.SECONDS), "等待结构化检查先返回以验证顺序保持")
                } else {
                    structuredFinished.countDown()
                }
                CheckOutcome.Passed("ok-${check.name}", TokenUsage(10, 5, 15))
            }

        val report = ModelDiagnostics(probe).run(ThinkingMode.DISABLED, "p1", "m1")

        assertTrue(report.passed)
        assertEquals(listOf(ProbeCheck.CHAT, ProbeCheck.STRUCTURED_OUTPUT), report.results.map { it.check })
    }

    @Test
    fun `controller returns 200 when all pass and 502 with full report on partial failure`() {
        val okController = DiagnosticsController(ModelDiagnostics(stubProbe { _, _, _, _ -> CheckOutcome.Passed("ok", null) }))
        val okRes = okController.probeModel("enabled", " deepseek-chat ", " p1 ")
        assertEquals(HttpStatus.OK, okRes.statusCode)
        assertEquals("deepseek-chat", okRes.body?.model)
        assertEquals("enabled", okRes.body?.thinking)
        assertEquals(listOf("chat", "structured_output"), okRes.body?.checks?.map { it.check })

        val partialProbe =
            stubProbe { check, _, _, _ ->
                if (check == ProbeCheck.CHAT) {
                    CheckOutcome.Passed("ok", null)
                } else {
                    CheckOutcome.Failed(ModelFailure.TIMEOUT, "timeout")
                }
            }
        val badRes = DiagnosticsController(ModelDiagnostics(partialProbe)).probeModel("disabled", "m1", "p1")
        assertEquals(HttpStatus.BAD_GATEWAY, badRes.statusCode)
        assertFalse(badRes.body!!.passed)
        assertEquals(2, badRes.body!!.checks.size)
        assertEquals("timeout", badRes.body!!.checks[1].failure)
    }

    @Test
    fun `rejects invalid arguments and propagates AppException unwrapped`() {
        val diagnostics = ModelDiagnostics(stubProbe { _, _, _, _ -> throw AppException(ErrorCode.NOT_FOUND, "模型服务商不存在") })
        val blankErr = assertThrows(AppException::class.java) { diagnostics.run(ThinkingMode.DEFAULT, " ", "m1") }
        assertEquals(ErrorCode.INVALID_ARGUMENT, blankErr.code)

        val notFoundErr = assertThrows(AppException::class.java) { diagnostics.run(ThinkingMode.DEFAULT, "missing", "m1") }
        assertEquals(ErrorCode.NOT_FOUND, notFoundErr.code)

        val thinkingErr =
            assertThrows(AppException::class.java) {
                DiagnosticsController(diagnostics).probeModel("unknown", "m1", "p1")
            }
        assertEquals(ErrorCode.INVALID_ARGUMENT, thinkingErr.code)
    }

    private fun stubProbe(handler: (ProbeCheck, ThinkingMode, String, String) -> CheckOutcome): ModelProbe =
        object : ModelProbe {
            override fun target(
                provider: String,
                model: String,
            ) = ModelTarget(provider, model)

            override fun run(
                check: ProbeCheck,
                thinking: ThinkingMode,
                provider: String,
                model: String,
            ): CheckOutcome = handler(check, thinking, provider, model)
        }
}
