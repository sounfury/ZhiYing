// 书内关系类型库与称谓方向匹配。
package com.zhiying.domain.relations

/**
 * 本书可用的关系类型库：内置类型 + 本书登记的新类型。
 *
 * 库内 ID 与名称（含同义名）都唯一，保证按名称的确定性匹配至多命中一个类型。
 */
class RelationTypeLibrary private constructor(private val typesById: Map<RelationTypeId, RelationType>) {

    /** 全部类型。 */
    val types: Collection<RelationType> get() = typesById.values

    /** 按 ID 取类型；未知 ID 返回 null。 */
    operator fun get(id: RelationTypeId): RelationType? = typesById[id]

    /** 命中反向称呼时需要对调人物两端。 */
    fun match(name: String): TypeMatch? {
        val key = name.trim()
        val type = types.firstOrNull { key in it.allNames } ?: return null
        return TypeMatch(type, if (key in type.names) Orientation.AS_OBSERVED else Orientation.REVERSED)
    }

    /** 登记一个本书新类型，返回新的类型库；ID 或任一名称与已有类型冲突时报错。 */
    fun register(type: RelationType): RelationTypeLibrary {
        require(type.origin == TypeOrigin.BOOK) { "只能登记本书新类型" }
        return of(types + type)
    }

    companion object {
        /** 由一组类型建立类型库，校验 ID 与名称唯一。 */
        fun of(types: Collection<RelationType>): RelationTypeLibrary {
            requireUnique(types.map { it.id.value }, "类型 ID")
            requireUnique(types.flatMap { it.allNames }, "类型名称")
            return RelationTypeLibrary(types.associateBy { it.id })
        }
    }
}

/** 原文称谓相对关系规范方向的顺序。 */
enum class Orientation { AS_OBSERVED, REVERSED }

/** 名称匹配结果：命中的类型，以及观察顺序与类型规范方向的对应关系。 */
data class TypeMatch(val type: RelationType, val orientation: Orientation)

/** 校验值不重复，重复时在错误信息中列出重复项。 */
private fun requireUnique(values: List<String>, what: String) {
    val duplicates = values.groupingBy { it }.eachCount().filterValues { it > 1 }.keys
    require(duplicates.isEmpty()) { "$what 重复: $duplicates" }
}
