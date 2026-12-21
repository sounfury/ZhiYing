/**
 * 图谱悬停浮层：独立承接 120Hz 指针移动事件，将 HoverCard 与小蜘蛛瞳孔与 GraphView 主树解耦。
 * 仅在悬停目标切换（进入/离开节点或连线）时触发一次轻渲染；同目标内移动直接改写 transform 与 CSS 变量（零重渲染）。
 */
import { memo, useEffect, useRef, useState, type RefObject } from 'react'
import { GraphSpider } from './GraphSpider'
import { hoverCardCoords, SPIDER_LAYOUT, type HoverChannel } from './hoverChannel'
import { HoverCard } from './legend'
import type { HoverInfo } from './useGraphInstance'

const GAZE_PX = 2

function hoverTargetKey(info: HoverInfo | null): string {
  if (!info) return ''
  return info.kind === 'node' ? `n:${info.node.person_id}` : `e:${info.edge.person_a}|${info.edge.person_b}`
}

type Props = {
  channel: HoverChannel
  wrapRef: RefObject<HTMLDivElement | null>
  down: boolean
  hop: number
  nameOf: (id: string) => string
  singleChapter: boolean
  generationOf?: Record<string, number> | null
}

export const GraphHoverLayer = memo(function GraphHoverLayer({
  channel,
  wrapRef,
  down,
  hop,
  nameOf,
  singleChapter,
  generationOf,
}: Props) {
  const [hover, setHover] = useState<HoverInfo | null>(null)
  const targetKeyRef = useRef('')
  const cardRef = useRef<HTMLDivElement | null>(null)
  const spiderRef = useRef<HTMLDivElement | null>(null)
  const sizeRef = useRef({ width: 800, height: 600 })
  const downRef = useRef(down)
  downRef.current = down

  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const sync = () => {
      sizeRef.current = { width: wrap.clientWidth || 800, height: wrap.clientHeight || 600 }
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(wrap)
    return () => ro.disconnect()
  }, [wrapRef])

  useEffect(() => {
    const applyGaze = (info: HoverInfo | null) => {
      const el = spiderRef.current
      if (!el) return
      if (!info) {
        el.style.setProperty('--spider-gaze-x', '0px')
        el.style.setProperty('--spider-gaze-y', '0px')
        return
      }
      const { width, height } = sizeRef.current
      const eyeX = width - SPIDER_LAYOUT.right - SPIDER_LAYOUT.size / 2
      const eyeY = (downRef.current ? height * SPIDER_LAYOUT.downRatio : 0) + SPIDER_LAYOUT.size * 0.45
      const dx = info.x - eyeX
      const dy = info.y - eyeY
      const len = Math.hypot(dx, dy)
      if (len > 1) {
        el.style.setProperty('--spider-gaze-x', `${((dx / len) * GAZE_PX).toFixed(2)}px`)
        el.style.setProperty('--spider-gaze-y', `${((dy / len) * GAZE_PX).toFixed(2)}px`)
      }
    }

    return channel.subscribe((info) => {
      applyGaze(info)
      const nextKey = hoverTargetKey(info)
      if (nextKey === targetKeyRef.current) {
        if (info && cardRef.current) {
          const { width, height } = sizeRef.current
          const { left, top } = hoverCardCoords(info.x, info.y, width, height)
          cardRef.current.style.transform = `translate3d(${left}px, ${top}px, 0)`
        }
        return
      }
      targetKeyRef.current = nextKey
      setHover(info)
    })
  }, [channel])

  return (
    <>
      <GraphSpider wrapRef={spiderRef} down={down} hop={hop} />
      {hover && (
        <HoverCard
          cardRef={cardRef}
          info={hover}
          width={sizeRef.current.width}
          height={sizeRef.current.height}
          nameOf={nameOf}
          singleChapter={singleChapter}
          generationOf={generationOf}
        />
      )}
    </>
  )
})
