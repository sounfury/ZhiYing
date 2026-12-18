// V2 分析的并发、切块、实体批量与整任务预算。
package com.zhiying.application.analyze.run

import com.zhiying.application.v2.V2Config

data class AnalysisSettings(
    val pipeline: V2Config,
    val maxRequests: Long = 0,
    val maxTokens: Long = 0,
)
