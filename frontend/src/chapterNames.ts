/** 正文章节的显示名工具：「第一章」式中文序号、较短的原标题优先，章节条刻度与范围说明共用。 */
import type { ChapterBrief } from './api'

const DIGITS = '零一二三四五六七八九'

/** 1…999 → 中文数字（十一、二十、一百零五） */
export function cnNumber(n: number): string {
  if (n <= 0 || n >= 1000 || !Number.isInteger(n)) return String(n)
  const h = Math.floor(n / 100)
  const t = Math.floor((n % 100) / 10)
  const d = n % 10
  let s = ''
  if (h) s += DIGITS[h] + '百'
  if (t) s += (t === 1 && !h ? '' : DIGITS[t]) + '十'
  else if (h && d) s += '零'
  if (d) s += DIGITS[d]
  return s
}

const MAX_TITLE = 6

/**
 * 各章短名：所有正文标题都短（≤ 6 字、非「未知」）就用原标题，否则统一用「第 N 章」序号，
 * 避免一半标题一半序号混排。
 */
export function chapterShortNames(chapters: ChapterBrief[]): string[] {
  const titles = chapters.map((c) => (c.title ?? '').trim())
  const usable = titles.every((t) => t && t !== '未知' && [...t].length <= MAX_TITLE)
  return usable ? titles : chapters.map((_, i) => `第${cnNumber(i + 1)}章`)
}

/** 某章（chapter_id）的短名；不在正文里时退回原标题 */
export function chapterShortName(chapters: ChapterBrief[], chapterId: number): string {
  const i = chapters.findIndex((c) => c.chapter_id === chapterId)
  if (i < 0) return `第 ${chapterId} 段`
  return chapterShortNames(chapters)[i]
}

/** 识别到的分卷信息（至少两个连续命名卷时才启用按卷维度） */
export type ChapterVolume = {
  title: string
  from: number
  to: number
  startIndex: number
  endIndex: number
  chapterCount: number
  wordCount: number
}

/** 按连续相同 volume 聚合正文章节；少于 2 卷时返回空数组（不展示按卷维度） */
export function chapterVolumes(chapters: ChapterBrief[]): ChapterVolume[] {
  const volumes: ChapterVolume[] = []
  for (let i = 0; i < chapters.length; i++) {
    const c = chapters[i]
    const title = (c.volume ?? '').trim()
    if (!title) continue
    const last = volumes[volumes.length - 1]
    if (last && last.title === title && last.endIndex === i - 1) {
      last.to = c.chapter_id
      last.endIndex = i
      last.chapterCount += 1
      last.wordCount += c.word_count || 0
    } else {
      volumes.push({
        title,
        from: c.chapter_id,
        to: c.chapter_id,
        startIndex: i,
        endIndex: i,
        chapterCount: 1,
        wordCount: c.word_count || 0,
      })
    }
  }
  return volumes.length >= 2 ? volumes : []
}

/** 精确匹配起止章对应的卷 */
export function findVolume(volumes: ChapterVolume[], from: number, to: number): ChapterVolume | undefined {
  return volumes.find((v) => v.from === from && v.to === to)
}

/** 查找包含指定章的卷 */
export function volumeContaining(volumes: ChapterVolume[], chapterId: number): ChapterVolume | undefined {
  return volumes.find((v) => v.from <= chapterId && chapterId <= v.to)
}

/** 字数：不足一万写「8,520 字」，否则「2.7 万字」 */
export function formatWords(n: number): string {
  if (!n) return '0 字'
  return n < 10000 ? `${n.toLocaleString()} 字` : `${(n / 10000).toFixed(1)} 万字`
}
