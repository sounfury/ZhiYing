/** 图谱请求与分享链接共用的章节参数编码。 */
/** 章节聚焦：single = 仅第 to 章（from = to）；range = 第 from～to 章 */
export type ChapterMode = 'single' | 'range'

export type ChapterFocusParam = { mode: ChapterMode; from: number; to: number }

/** 图、导出与分享链接共用的章节聚焦查询参数 */
export function chapterFocusParams(focus: ChapterFocusParam): Record<string, string> {
  return focus.mode === 'single'
    ? { chapter_mode: 'single', chapter: String(focus.to) }
    : { chapter_mode: 'range', chapter_from: String(focus.from), chapter_to: String(focus.to) }
}
