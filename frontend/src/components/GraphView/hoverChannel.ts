/** 图谱悬停事件轻通道与浮卡坐标计算（纯 TS 模块，避免高频指针移动穿透 GraphView 状态树）。 */
import type { HoverInfo } from './useGraphInstance'

export type HoverChannel = {
  emit: (info: HoverInfo | null) => void
  subscribe: (listener: (info: HoverInfo | null) => void) => () => void
}

export function createHoverChannel(): HoverChannel {
  let listener: ((info: HoverInfo | null) => void) | null = null
  return {
    emit(info) {
      listener?.(info)
    },
    subscribe(next) {
      listener = next
      return () => {
        if (listener === next) listener = null
      }
    },
  }
}

const CARD_W = 240
const CARD_H = 120

/** 与 CSS 一致的小蜘蛛尺寸参数（供悬停层直接计算瞳孔朝向）。 */
export const SPIDER_LAYOUT = { size: 72, right: 76, downRatio: 0.38 } as const

/** 浮卡相对图容器的位置，靠右 / 靠下时翻到指针另一侧，不出画布。 */
export function hoverCardCoords(x: number, y: number, width: number, height: number): { left: number; top: number } {
  return {
    left: x + 16 + CARD_W > width ? Math.max(8, x - 16 - CARD_W) : x + 16,
    top: y + 16 + CARD_H > height ? Math.max(8, y - 16 - CARD_H) : y + 16,
  }
}
