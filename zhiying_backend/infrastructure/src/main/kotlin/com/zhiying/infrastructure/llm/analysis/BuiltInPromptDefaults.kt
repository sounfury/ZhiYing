// 汇集四处内置系统提示与原版本常量，供后台默认值及任务快照使用。
package com.zhiying.infrastructure.llm.analysis

import com.zhiying.application.llm.PromptDefaults
import com.zhiying.application.llm.PromptDefinition
import com.zhiying.infrastructure.config.ZhiYingProperties
import com.zhiying.infrastructure.llm.v2.V2Prompts
import org.springframework.stereotype.Component

@Component
class BuiltInPromptDefaults(private val properties: ZhiYingProperties) : PromptDefaults {
    override fun parameters(): Map<String, Long> =
        mapOf(
            "chunk_max_chars" to properties.reading.chunkMaxChars.toLong(),
            "min_groups" to properties.affiliations.minGroups.toLong(),
            "max_groups" to properties.affiliations.maxGroups.toLong(),
        )

    override fun values(): Map<String, PromptDefinition> =
        mapOf(
            "reading" to PromptDefinition(V2Prompts.stage1System, V2Prompts.READING_VERSION),
            "entity" to PromptDefinition(V2Prompts.stage2System, V2Prompts.ENTITY_VERSION),
            "reconcile" to PromptDefinition(V2Prompts.stage3ReconcileSystem, V2Prompts.RECONCILE_VERSION),
            "affiliation" to PromptDefinition(V2Prompts.stage3FactionSystem, V2Prompts.AFFILIATION_VERSION),
        )
}
