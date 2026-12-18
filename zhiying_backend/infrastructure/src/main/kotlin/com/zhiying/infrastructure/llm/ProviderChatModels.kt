// 按后台服务商构建并缓存对话模型，提供思考参数写法与实时模型列表查询。
package com.zhiying.infrastructure.llm

import com.zhiying.application.error.AppException
import com.zhiying.application.error.ErrorCode
import com.zhiying.application.llm.ModelCatalog
import com.zhiying.application.llm.ProviderConnectionPinner
import com.zhiying.application.llm.ThinkingStyle
import com.zhiying.infrastructure.persistence.SqliteModelProviderStore
import org.springframework.ai.chat.model.ChatModel
import org.springframework.ai.openai.OpenAiChatModel
import org.springframework.ai.openai.OpenAiChatOptions
import org.springframework.stereotype.Component
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.Collections

/** 一个服务商的对话模型与连接元数据（含版本，服务商改地址后自愈缓存自动失效）。 */
class ProviderModel(
    val chatModel: ChatModel,
    val thinkingStyle: ThinkingStyle,
    val providerId: String = "",
    val baseUrl: String = "",
    val version: String = "",
)

@Component
class ProviderChatModels(
    private val store: SqliteModelProviderStore,
) : ModelCatalog,
    ProviderConnectionPinner {
    private val pinned: MutableMap<String, ProviderModel> =
        Collections.synchronizedMap(
            object : LinkedHashMap<String, ProviderModel>(MAX_PINNED_VERSIONS, 0.75f, true) {
                override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, ProviderModel>): Boolean = size > MAX_PINNED_VERSIONS
            },
        )
    private val http = HttpClient.newBuilder().connectTimeout(TIMEOUT).build()

    /** 任务启动时冻结服务商连接实例并返回版本号，运行期间改配置不影响在途任务。 */
    override fun pin(providerId: String): String {
        val connection = store.connection(providerId) ?: throw AppException(ErrorCode.NOT_FOUND, "模型服务商不存在")
        getOrBuild(providerId, connection)
        return connection.version
    }

    /** 取服务商的对话模型；带 [version] 时优先返回冻结的连接实例，后台改配置后按新连接重建。 */
    fun of(
        providerId: String,
        version: String? = null,
    ): ProviderModel {
        if (version != null) {
            pinned[cacheKey(providerId, version)]?.let { return it }
        }
        val connection = store.connection(providerId) ?: throw AppException(ErrorCode.NOT_FOUND, "模型服务商不存在")
        return getOrBuild(providerId, connection)
    }

    private fun getOrBuild(
        providerId: String,
        connection: com.zhiying.infrastructure.persistence.ProviderConnection,
    ): ProviderModel =
        pinned.computeIfAbsent(cacheKey(providerId, connection.version)) {
            val options =
                OpenAiChatOptions
                    .builder()
                    .baseUrl(connection.baseUrl)
                    .apiKey(connection.apiKey)
                    .maxRetries(0)
                    .build()
            ProviderModel(
                OpenAiChatModel.builder().options(options).build(),
                connection.thinkingStyle,
                providerId,
                connection.baseUrl,
                connection.version,
            )
        }

    private fun cacheKey(
        providerId: String,
        version: String,
    ): String = "$providerId@$version"

    /** 请求 OpenAI 兼容的 `GET {baseUrl}/models`，返回模型 ID。 */
    override fun models(providerId: String): List<String> {
        val connection = store.connection(providerId) ?: throw AppException(ErrorCode.NOT_FOUND, "模型服务商不存在")
        val baseUrl = connection.baseUrl
        val apiKey = connection.apiKey
        val request =
            HttpRequest
                .newBuilder(URI.create(baseUrl.trimEnd('/') + "/models"))
                .header("Authorization", "Bearer $apiKey")
                .timeout(TIMEOUT)
                .GET()
                .build()
        val response =
            try {
                http.send(request, HttpResponse.BodyHandlers.ofString())
            } catch (e: Exception) {
                throw AppException(ErrorCode.INVALID_ARGUMENT, "无法连接服务商，可手动填写模型名", e)
            }
        if (response.statusCode() != HTTP_OK) {
            throw AppException(ErrorCode.INVALID_ARGUMENT, "服务商返回 ${response.statusCode()}，可手动填写模型名")
        }
        return LlmJson.mapper
            .readTree(response.body())
            .path("data")
            .mapNotNull { it.path("id").asString(null) }
    }

    private companion object {
        val TIMEOUT: Duration = Duration.ofSeconds(15)
        const val HTTP_OK = 200
        const val MAX_PINNED_VERSIONS = 64
    }
}
