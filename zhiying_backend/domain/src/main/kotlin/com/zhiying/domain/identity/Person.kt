// 书内人物身份与展示名、别名投影。
package com.zhiying.domain.identity

/** 性别：用于头像框配色；原文不明确时为未知，不猜测。 */
enum class Gender { MALE, FEMALE, UNKNOWN }

/** 重要度：用于区分节点大小。 */
enum class Importance { PROTAGONIST, SUPPORTING, MINOR }

/**
 * 书内人物身份。
 *
 * 人物 ID 独立于名称：补充正式名、增加别名都不改变身份及其关系归属。
 * 展示名与别名都由已成立的名称绑定投影而来，不另存第二份可写的名字列表。
 */
data class Person(
    val id: PersonId,
    val bindings: List<NameBinding>,
    val profile: String? = null,
    val gender: Gender = Gender.UNKNOWN,
    val importance: Importance? = null,
    val commonName: String? = null,
) {
    init {
        require(bindings.all { it.personId == id }) { "名称绑定必须指向本人物" }
        require(bindings.any { it.kind != NameKind.ALIAS }) { "人物至少要有正式名或稳定称呼" }
        require(commonName == null || (commonName.isNotBlank() && commonName == commonName.trim())) {
            "常用名不能为空，且须去除首尾空白"
        }
    }

    /** 图上主显示名：有正式名时用最早成立的正式名，否则用稳定称呼；绝不编造姓名。 */
    val displayName: String
        get() =
            (
                bindings.firstOrNull { it.kind == NameKind.FORMAL }
                    ?: bindings.first { it.kind == NameKind.STABLE_APPELLATION }
            ).name

    /** 图谱画布优先展示名：通过保护门禁的高频常用名优先，否则回退正式展示名。 */
    val graphName: String
        get() = commonName ?: displayName

    /** 别名：展示名以外的全部已成立名称，去重并保持成立顺序。 */
    val aliases: List<String>
        get() = bindings.map { it.name }.distinct().filterNot { it == displayName }

    /** 全部可用于检索候选的名称。 */
    val names: Set<String>
        get() = bindings.mapTo(linkedSetOf()) { it.name }
}
