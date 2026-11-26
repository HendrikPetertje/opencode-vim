import type { TranscriptRange } from "../transcript-items"

/** `/!term` searches every loaded transcript item, `/term` only what is on screen. */
export const WHOLE_TRANSCRIPT_MARK = "!"

export type SearchQuery = { term: string; whole: boolean; pattern: RegExp }

export function parseSearch(input: string): SearchQuery | undefined {
  const whole = input.startsWith(WHOLE_TRANSCRIPT_MARK)
  const term = whole ? input.slice(WHOLE_TRANSCRIPT_MARK.length) : input
  if (!term) return
  // Smartcase: an uppercase letter makes the search case-sensitive.
  const flags = /[A-Z]/.test(term) ? "g" : "gi"
  let pattern: RegExp
  try {
    pattern = new RegExp(term, flags)
  } catch {
    pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags)
  }
  return { term, whole, pattern }
}

export type CellMatch = { y: number; x: number; length: number }

export function findCellMatches(rows: Array<{ y: number; x: number; text: string }>, pattern: RegExp) {
  const matches: CellMatch[] = []
  for (const row of rows) {
    pattern.lastIndex = 0
    for (const match of row.text.matchAll(pattern)) {
      if (!match[0]) continue
      matches.push({ y: row.y, x: row.x + match.index, length: match[0].length })
    }
  }
  return matches
}

export function rangeText(range: TranscriptRange) {
  const parts = [range.author, range.text]
  const source = range.source as { type?: string; state?: unknown; input?: unknown; label?: unknown } | undefined
  if (source && source.type === "tool") {
    try {
      parts.push(JSON.stringify(source))
    } catch {}
  }
  return parts.join("\n")
}

export function matchingRanges(ranges: readonly TranscriptRange[], pattern: RegExp) {
  return ranges.filter((range) => {
    pattern.lastIndex = 0
    return pattern.test(rangeText(range))
  })
}

/** Steps through matches that are counted from the newest (last) one. */
export function stepFromEnd(fromEnd: number, total: number, direction: "older" | "newer") {
  if (!total) return 0
  const next = fromEnd + (direction === "older" ? 1 : -1)
  return ((next % total) + total) % total
}
