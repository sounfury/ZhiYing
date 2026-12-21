/**
 * 图区常驻小蜘蛛（看板）：挂在右上角，眼睛通过 CSS 变量跟踪悬停位置（零重渲染），久不操作就打盹；
 * 每次换图后小跳一下；加载慢时沿丝降下来等着；点它冒一句小提示。纯陪伴，不影响图的交互。
 */
import { memo, useEffect, useRef, useState, type RefObject } from 'react'
import { Spider } from '../Spider'

/** 多久没动静就打盹 */
const DOZE_MS = 60_000
/** 清醒期间节流重置打盹计时，避免 1000Hz pointermove 反复 clearTimeout/setTimeout */
const WAKE_THROTTLE_MS = 5_000
const SAY_MS = 3200
const LINES = [
  '双击人物，只看他的关系圈',
  '单章或区间时，按 ← → 翻章',
  '按 / 搜索人物',
  '这张网是我织的',
  '别戳，在数人头',
  '今天也在认真结网',
]

interface Props {
  /** 加载已经慢到需要提示 */
  down: boolean
  /** 每换一次图加一，用来触发小跳 */
  hop: number
  /** 外层容器引用，供悬停层直接写 --spider-gaze-x / --spider-gaze-y */
  wrapRef?: RefObject<HTMLDivElement | null>
}

export const GraphSpider = memo(function GraphSpider({ down, hop, wrapRef }: Props) {
  const [asleep, setAsleep] = useState(false)
  const asleepRef = useRef(false)
  asleepRef.current = asleep
  const [say, setSay] = useState<string | null>(null)
  const said = useRef(0)

  useEffect(() => {
    let lastWake = performance.now()
    let t = window.setTimeout(() => setAsleep(true), DOZE_MS)
    const wake = () => {
      const now = performance.now()
      if (asleepRef.current) {
        asleepRef.current = false
        setAsleep(false)
      } else if (now - lastWake < WAKE_THROTTLE_MS) {
        return
      }
      lastWake = now
      window.clearTimeout(t)
      t = window.setTimeout(() => setAsleep(true), DOZE_MS)
    }
    window.addEventListener('pointermove', wake, { passive: true })
    window.addEventListener('keydown', wake)
    return () => {
      window.clearTimeout(t)
      window.removeEventListener('pointermove', wake)
      window.removeEventListener('keydown', wake)
    }
  }, [])

  useEffect(() => {
    if (!say) return
    const t = window.setTimeout(() => setSay(null), SAY_MS)
    return () => window.clearTimeout(t)
  }, [say])

  const text = down ? '正在铺开人物图…' : say

  return (
    <div ref={wrapRef} className={`gspider${down ? ' down' : ''}`}>
      <span className="gspider-silk" />
      <div className="gspider-drop">
        <button
          type="button"
          className="gspider-body"
          aria-label="小蜘蛛：点一下看小提示"
          onClick={() => setSay(LINES[said.current++ % LINES.length])}
        >
          <span key={hop} className="gspider-hop">
            <Spider asleep={asleep && !down} />
          </span>
          {asleep && !down && (
            <span className="gspider-z" aria-hidden="true">
              z
            </span>
          )}
          {text && (
            <span key={text} className="gspider-say" role="status">
              {text}
            </span>
          )}
        </button>
      </div>
    </div>
  )
})
