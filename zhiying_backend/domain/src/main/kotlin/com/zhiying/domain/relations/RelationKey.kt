// 关系记录按规范键汇总，时间线按无序人物对汇总。
package com.zhiying.domain.relations

import com.zhiying.domain.identity.PersonId

/** 无序人物对，规范顺序按 ID 排列，用作人物对级别规则的键。 */
@ConsistentCopyVisibility
data class PersonPair private constructor(val first: PersonId, val second: PersonId) {
    companion object {
        /** 由两个不同的人物生成规范人物对。 */
        fun of(a: PersonId, b: PersonId): PersonPair {
            require(a != b) { "人物对必须是两个不同的人物" }
            return if (a.value <= b.value) PersonPair(a, b) else PersonPair(b, a)
        }
    }
}

/**
 * 关系事实的汇总键 (人物 A, 人物 B, 类型)。
 *
 * 只能由 [RelationType.keyFor] 创建，从而保证端点顺序已按类型方向归一：
 * 同一事实只有一个键，A → B 与 B → A 的有向关系不会被合成同一条。
 */
@ConsistentCopyVisibility
data class RelationKey internal constructor(
    val first: PersonId,
    val second: PersonId,
    val type: RelationTypeId,
)
