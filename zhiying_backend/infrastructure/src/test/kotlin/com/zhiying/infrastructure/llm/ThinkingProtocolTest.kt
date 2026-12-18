// 思考参数协议解析、unfit 运行时自愈、探针降级与旧库 CHECK 约束迁移测试。
package com.zhiying.infrastructure.llm

import com.sun.net.httpserver.HttpServer
import com.zaxxer.hikari.HikariDataSource
import com.zhiying.application.diagnostics.CheckOutcome
import com.zhiying.application.diagnostics.ProbeCheck
import com.zhiying.application.diagnostics.ThinkingMode
import com.zhiying.application.llm.ProviderDraft
import com.zhiying.application.llm.ThinkingStyle
import com.zhiying.infrastructure.config.ImportProperties
import com.zhiying.infrastructure.config.LlmProperties
import com.zhiying.infrastructure.config.ModelCallProperties
import com.zhiying.infrastructure.config.StorageProperties
import com.zhiying.infrastructure.config.ZhiYingProperties
import com.zhiying.infrastructure.persistence.SqliteModelProviderStore
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.ai.chat.model.ChatModel
import org.springframework.ai.chat.model.ChatResponse
import org.springframework.ai.chat.prompt.Prompt
import org.springframework.ai.openai.OpenAiChatOptions
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.net.InetSocketAddress
import java.nio.file.Path
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList

class ThinkingProtocolTest {
    private val protocol = ThinkingProtocol()

    @Test
    fun `auto resolves known direct hosts and standard relay fallback chains`() {
        assertEquals(
            listOf(ThinkingWire.DEEPSEEK, ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.AUTO, "https://api.deepseek.com/v1", "deepseek-chat"),
        )
        assertEquals(
            listOf(ThinkingWire.DEEPSEEK, ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.AUTO, "https://ark.cn-beijing.volces.com/api/v3", "doubao-seed"),
        )
        assertEquals(
            listOf(ThinkingWire.DEEPSEEK, ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.AUTO, "https://open.bigmodel.cn/api/paas/v4", "glm-5"),
        )
        assertEquals(
            listOf(ThinkingWire.ENABLE_THINKING, ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.AUTO, "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3-max"),
        )
        assertEquals(
            listOf(ThinkingWire.ENABLE_THINKING, ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.AUTO, "https://api.siliconflow.cn/v1", "Qwen/Qwen3-32B"),
        )
        assertEquals(
            listOf(ThinkingWire.REASONING_EFFORT, ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.AUTO, "https://api.openai.com/v1", "gpt-5"),
        )
        assertEquals(
            listOf(ThinkingWire.REASONING_EFFORT, ThinkingWire.DEEPSEEK, ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.AUTO, "http://127.0.0.1:3425/v1", "deepseek/deepseek-chat"),
        )
        assertEquals(
            listOf(ThinkingWire.REASONING_EFFORT, ThinkingWire.ENABLE_THINKING, ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.AUTO, "https://magpie.oci.sounfury.top/v1", "qwen3-max"),
        )
        assertEquals(
            listOf(ThinkingWire.REASONING_EFFORT, ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.AUTO, "http://127.0.0.1:3425/v1", "claude-sonnet-4-6"),
        )
        assertEquals(
            listOf(ThinkingWire.REASONING_EFFORT),
            protocol.rawCandidates(ThinkingStyle.REASONING_EFFORT, "https://api.deepseek.com/v1", "deepseek-chat"),
        )
        assertEquals(
            listOf(ThinkingWire.NONE),
            protocol.rawCandidates(ThinkingStyle.NONE, "https://api.deepseek.com/v1", "deepseek-chat"),
        )
    }

    @Test
    fun `unfit memory skips rejected wire and resets when provider version changes`() {
        val v1 = ProviderModel(noopChatModel, ThinkingStyle.AUTO, "p1", "http://127.0.0.1:3425/v1", "v1")
        val v2 = ProviderModel(noopChatModel, ThinkingStyle.AUTO, "p1", "http://127.0.0.1:3425/v1", "v2")

        assertEquals(
            listOf(ThinkingWire.REASONING_EFFORT, ThinkingWire.DEEPSEEK, ThinkingWire.NONE),
            protocol.candidates(v1, "deepseek-chat", false),
        )
        protocol.markUnfit(v1, "deepseek-chat", false, ThinkingWire.REASONING_EFFORT)
        assertEquals(
            listOf(ThinkingWire.DEEPSEEK, ThinkingWire.NONE),
            protocol.candidates(v1, "deepseek-chat", false),
        )
        assertEquals(
            listOf(ThinkingWire.REASONING_EFFORT, ThinkingWire.DEEPSEEK, ThinkingWire.NONE),
            protocol.candidates(v1, "deepseek-chat", true),
        )
        assertEquals(
            listOf(ThinkingWire.REASONING_EFFORT, ThinkingWire.DEEPSEEK, ThinkingWire.NONE),
            protocol.candidates(v2, "deepseek-chat", false),
        )
    }

    @Test
    fun `detects thinking parameter rejections without false positives`() {
        assertTrue(protocol.isParamRejection(400, "reasoning_effort", "Unsupported parameter", ThinkingWire.REASONING_EFFORT))
        assertTrue(
            protocol.isParamRejection(
                422,
                "",
                "gpt-4o does not support reasoning effort 'none'",
                ThinkingWire.REASONING_EFFORT,
            ),
        )
        assertTrue(
            protocol.isParamRejection(
                400,
                "",
                "GLM-5.3 always engages in thinking and cannot be disabled",
                ThinkingWire.DEEPSEEK,
            ),
        )
        assertTrue(
            protocol.isParamRejection(
                400,
                "",
                "parameter.enable_thinking must be set to false for non-streaming calls",
                ThinkingWire.ENABLE_THINKING,
            ),
        )
        assertTrue(protocol.isParamRejection(400, "", "该模型思考不可关闭", ThinkingWire.DEEPSEEK))

        assertFalse(protocol.isParamRejection(400, "model", "model 'foo' does not exist", ThinkingWire.REASONING_EFFORT))
        assertFalse(protocol.isParamRejection(400, "messages", "context_length_exceeded", ThinkingWire.DEEPSEEK))
        assertFalse(protocol.isParamRejection(401, "", "invalid api key reasoning_effort", ThinkingWire.REASONING_EFFORT))
        assertFalse(protocol.isParamRejection(500, "", "internal error thinking", ThinkingWire.DEEPSEEK))
        assertFalse(protocol.isParamRejection(400, "reasoning_effort", "unsupported", ThinkingWire.NONE))
    }

    @Test
    fun `apply populates expected OpenAiChatOptions fields`() {
        val effortOn = OpenAiChatOptions.builder().also { protocol.apply(it, ThinkingWire.REASONING_EFFORT, true) }.build()
        val effortOff = OpenAiChatOptions.builder().also { protocol.apply(it, ThinkingWire.REASONING_EFFORT, false) }.build()
        assertEquals("medium", effortOn.reasoningEffort)
        assertEquals("none", effortOff.reasoningEffort)

        val dsOn = OpenAiChatOptions.builder().also { protocol.apply(it, ThinkingWire.DEEPSEEK, true) }.build()
        assertEquals(mapOf("thinking" to mapOf("type" to "enabled")), dsOn.extraBody)

        val qwenOff = OpenAiChatOptions.builder().also { protocol.apply(it, ThinkingWire.ENABLE_THINKING, false) }.build()
        assertEquals(mapOf("enable_thinking" to false), qwenOff.extraBody)

        val none = OpenAiChatOptions.builder().also { protocol.apply(it, ThinkingWire.NONE, true) }.build()
        assertNull(none.reasoningEffort)
        assertNull(none.extraBody)
    }

    @Test
    fun `migrates legacy sqlite check constraint and probes downgrade then cache`(
        @TempDir tmp: Path,
    ) {
        val db = tmp.resolve("legacy.db")
        val ds =
            HikariDataSource().apply {
                jdbcUrl = "jdbc:sqlite:${db.toAbsolutePath()}"
                addDataSourceProperty("foreign_keys", "true")
            }
        val receivedBodies = CopyOnWriteArrayList<String>()
        val server = startDowngradingServer(receivedBodies)
        try {
            val jdbc = JdbcClient.create(ds)
            val tx = TransactionTemplate(DataSourceTransactionManager(ds))
            seedLegacyProviderTable(jdbc)

            val props = testProperties(tmp)
            val store = SqliteModelProviderStore(jdbc, props, tx)
            val existing = store.find("legacy-1")
            assertEquals(ThinkingStyle.DEEPSEEK, existing?.thinkingStyle)

            val url = "http://127.0.0.1:${server.address.port}/v1"
            store.save("relay-auto", ProviderDraft("Relay", url, "local-only-1", ThinkingStyle.AUTO), "admin-1")
            store.save("relay-effort", ProviderDraft("Std", url, "local-only-2", ThinkingStyle.REASONING_EFFORT), "admin-1")
            assertEquals(ThinkingStyle.AUTO, store.find("relay-auto")?.thinkingStyle)
            assertEquals(ThinkingStyle.REASONING_EFFORT, store.find("relay-effort")?.thinkingStyle)

            val chatModels = ProviderChatModels(store)
            val probe = SpringAiModelProbe(chatModels, props, protocol)

            val first = probe.run(ProbeCheck.CHAT, ThinkingMode.DISABLED, "relay-auto", "deepseek-chat")
            assertTrue(first is CheckOutcome.Passed, "首次探测应降级成功，实际：$first")
            assertTrue((first as CheckOutcome.Passed).detail.contains("thinking.type（自动降级）"))
            assertEquals(2, receivedBodies.size)
            assertTrue(receivedBodies[0].contains("\"reasoning_effort\""))
            assertTrue(receivedBodies[1].contains("\"thinking\""))

            val second = probe.run(ProbeCheck.CHAT, ThinkingMode.DISABLED, "relay-auto", "deepseek-chat")
            assertTrue(second is CheckOutcome.Passed)
            assertEquals(3, receivedBodies.size)
            assertFalse(receivedBodies[2].contains("\"reasoning_effort\""))
            assertTrue(receivedBodies[2].contains("\"thinking\""))
        } finally {
            server.stop(0)
            ds.close()
        }
    }

    private fun seedLegacyProviderTable(jdbc: JdbcClient) {
        jdbc.sql("CREATE TABLE accounts (id TEXT PRIMARY KEY, username TEXT NOT NULL)").update()
        jdbc.sql("INSERT INTO accounts (id, username) VALUES ('admin-1', 'admin')").update()
        jdbc
            .sql(
                "CREATE TABLE model_providers (" +
                    "id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL, " +
                    "api_key_cipher TEXT NOT NULL, key_hint TEXT NOT NULL, " +
                    "thinking_style TEXT NOT NULL CHECK (thinking_style IN ('DEEPSEEK', 'ENABLE_THINKING', 'NONE')), " +
                    "updated_at TEXT NOT NULL, updated_by TEXT NOT NULL REFERENCES accounts(id))",
            ).update()
        jdbc
            .sql(
                "INSERT INTO model_providers (id, name, base_url, api_key_cipher, key_hint, thinking_style, updated_at, updated_by) " +
                    "VALUES ('legacy-1', 'DeepSeek', 'https://api.deepseek.com/v1', 'cipher', '1234', 'DEEPSEEK', '2026-10-01T00:00:00Z', 'admin-1')",
            ).update()
    }

    private fun startDowngradingServer(receivedBodies: MutableList<String>): HttpServer =
        HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/v1/chat/completions") { exchange ->
                val reqBody = exchange.requestBody.readBytes().toString(Charsets.UTF_8)
                receivedBodies += reqBody
                if (reqBody.contains("\"reasoning_effort\"")) {
                    val err =
                        """{"error":{"message":"Unsupported parameter: 'reasoning_effort'","type":"invalid_request_error","param":"reasoning_effort"}}"""
                    val bytes = err.toByteArray(Charsets.UTF_8)
                    exchange.responseHeaders.add("Content-Type", "application/json")
                    exchange.sendResponseHeaders(400, bytes.size.toLong())
                    exchange.responseBody.use { it.write(bytes) }
                } else {
                    val code = Regex("不要添加其他内容：([a-f0-9-]+)").find(reqBody)?.groupValues?.get(1) ?: "ok"
                    val ok =
                        """{"id":"cmpl-1","object":"chat.completion","created":1,"model":"deepseek-chat","choices":[{"index":0,"message":{"role":"assistant","content":"$code"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}"""
                    val bytes = ok.toByteArray(Charsets.UTF_8)
                    exchange.responseHeaders.add("Content-Type", "application/json")
                    exchange.sendResponseHeaders(200, bytes.size.toLong())
                    exchange.responseBody.use { it.write(bytes) }
                }
            }
            start()
        }

    private fun testProperties(tmp: Path) =
        ZhiYingProperties(
            llm = LlmProperties(secretKey = "local-master-key"),
            storage = StorageProperties(tmp),
            import = ImportProperties(minChapterWords = 200, maxTitleLineLength = 40),
            modelCall = ModelCallProperties(probeTimeout = Duration.ofSeconds(10)),
        )

    private val noopChatModel =
        object : ChatModel {
            override fun call(prompt: Prompt): ChatResponse = error("unused")
        }
}
