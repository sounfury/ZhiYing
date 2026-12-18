// 书内人物的稳定标识。
package com.zhiying.domain.identity

/** 书内人物的稳定身份；独立于展示名，改名、补别名都不改变。 */
@JvmInline
value class PersonId(val value: String) {
    init {
        require(value.isNotBlank()) { "人物 ID 不能为空" }
    }
}
