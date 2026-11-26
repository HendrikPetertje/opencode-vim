/** @jsxImportSource @opentui/solid */
import type { Context } from "@opencode/plugin/tui/context"
import type { KeyEvent, OptimizedBuffer, RGBA } from "@opentui/core"
import { createSignal } from "solid-js"
import { keyNotation } from "../vim/keys"
import type { CompletionConfig } from "../vim/config"

export type Candidate = { name: string; description?: string }

export type CommandLineOptions = {
  prefix: string
  initial?: string
  history: string
  /** Completion candidates for the text before the cursor, or undefined when nothing completes there. */
  complete?: (text: string) => { start: number; candidates: Candidate[] } | undefined
  onChange?: (text: string) => void
  onSubmit: (text: string) => void
  onCancel?: () => void
}

type Menu = { start: number; end: number; typed: string; candidates: Candidate[]; index: number }

const HISTORY_LIMIT = 100
const MESSAGE_MS = 2500
const MENU_ROWS = 10

export function createCommandLine(context: Context, size: CompletionConfig) {
  const [options, setOptions] = createSignal<CommandLineOptions>()
  const [text, setText] = createSignal("")
  const [cursor, setCursor] = createSignal(0)
  const [menu, setMenu] = createSignal<Menu>()
  const [message, setMessage] = createSignal<{ text: string; error: boolean }>()
  const [histories, setHistories] = context.storage.memory("cmdline-history", {
    initial: {} as Record<string, string[]>,
  })
  let historyIndex = -1
  let historyPrefix = ""
  let messageTimer: ReturnType<typeof setTimeout> | undefined

  function open(next: CommandLineOptions) {
    const initial = next.initial ?? ""
    setOptions(next)
    setMessage(undefined)
    historyIndex = -1
    update(initial, initial.length, false)
  }

  function close() {
    if (!options()) return
    setOptions(undefined)
    setMenu(undefined)
    context.renderer.requestRender()
  }

  function flash(textValue: string, error = false) {
    if (messageTimer) clearTimeout(messageTimer)
    setMessage({ text: textValue, error })
    messageTimer = setTimeout(() => {
      messageTimer = undefined
      setMessage(undefined)
      context.renderer.requestRender()
    }, MESSAGE_MS)
    context.renderer.requestRender()
  }

  function refreshMenu(value: string, position: number) {
    const found = options()?.complete?.(value.slice(0, position))
    // Hide the menu once the only candidate is exactly what was typed.
    const typed = found ? value.slice(found.start, position) : ""
    if (!found?.candidates.length || (found.candidates.length === 1 && found.candidates[0]!.name === typed)) {
      setMenu(undefined)
      return
    }
    setMenu({ start: found.start, end: position, typed, candidates: found.candidates, index: -1 })
  }

  function update(value: string, position: number, notify = true) {
    const next = Math.max(0, Math.min(position, value.length))
    setText(value)
    setCursor(next)
    refreshMenu(value, next)
    if (notify) options()?.onChange?.(value)
    context.renderer.requestRender()
  }

  function remember(key: string, value: string) {
    if (!value.trim()) return
    setHistories((draft) => {
      const list = (draft[key] ?? []).filter((item) => item !== value)
      list.push(value)
      draft[key] = list.slice(-HISTORY_LIMIT)
    })
  }

  function browse(direction: 1 | -1) {
    const current = options()
    if (!current) return
    const list = histories[current.history] ?? []
    if (historyIndex === -1) historyPrefix = text()
    let index = historyIndex === -1 ? list.length : historyIndex
    while (true) {
      index += direction
      if (index < 0) return
      if (index >= list.length) {
        historyIndex = -1
        update(historyPrefix, historyPrefix.length)
        return
      }
      if (list[index]!.startsWith(historyPrefix)) break
    }
    historyIndex = index
    const value = list[index]!
    update(value, value.length)
  }

  function cycle(direction: 1 | -1) {
    const current = options()
    const state = menu()
    if (!current || !state) return
    // The slot past the last candidate restores what was typed, like Vim's wildmenu.
    const slots = state.candidates.length + 1
    const index = ((((state.index + 1 + direction) % slots) + slots) % slots) - 1
    const insert = index === -1 ? state.typed : state.candidates[index]!.name
    const value = text().slice(0, state.start) + insert + text().slice(state.end)
    const end = state.start + insert.length
    setText(value)
    setCursor(end)
    setMenu({ ...state, end, index })
    current.onChange?.(value)
    context.renderer.requestRender()
  }

  function handle(event: KeyEvent) {
    const current = options()
    if (!current) return false
    event.preventDefault()
    event.stopPropagation()
    const key = keyNotation(event)
    const value = text()
    const position = cursor()
    if (key === "<Esc>" || key === "<C-[>" || key === "<C-c>") {
      close()
      current.onCancel?.()
      return true
    }
    if (key === "<CR>" || key === "<C-j>" || key === "<C-m>") {
      close()
      remember(current.history, value)
      current.onSubmit(value)
      return true
    }
    if (key === "<Tab>" || key === "<C-n>") {
      cycle(event.shift ? -1 : 1)
      return true
    }
    if (key === "<C-p>" || event.name === "backtab") {
      cycle(-1)
      return true
    }
    if (key === "<BS>" || key === "<C-h>") {
      if (!value) {
        close()
        current.onCancel?.()
        return true
      }
      if (position > 0) update(value.slice(0, position - 1) + value.slice(position), position - 1)
      return true
    }
    if (key === "<Del>") update(value.slice(0, position) + value.slice(position + 1), position)
    else if (key === "<Left>" || key === "<C-b>") update(value, position - 1, false)
    else if (key === "<Right>" || key === "<C-f>") update(value, position + 1, false)
    else if (key === "<Home>" || key === "<C-a>") update(value, 0, false)
    else if (key === "<End>" || key === "<C-e>") update(value, value.length, false)
    else if (key === "<Up>") browse(-1)
    else if (key === "<Down>") browse(1)
    else if (key === "<C-u>") update(value.slice(position), 0)
    else if (key === "<C-w>") {
      const start = value.slice(0, position).replace(/(\w+|[^\w\s]+)\s*$/, "").length
      update(value.slice(0, start) + value.slice(position), start)
    } else {
      const typed = event.sequence
      if (!event.ctrl && !event.meta && typed && !/[\x00-\x1f\x7f]/.test(typed))
        update(value.slice(0, position) + typed + value.slice(position), position + typed.length)
    }
    return true
  }

  function insert(value: string) {
    if (!options()) return
    const single = value.replace(/\r?\n/g, " ")
    update(text().slice(0, cursor()) + single + text().slice(cursor()), cursor() + single.length)
  }

  /** Paints the line over the bottom row of the frame, with the completion menu above it. */
  function draw(buffer: OptimizedBuffer) {
    const current = options()
    const notice = message()
    if (!current && !notice) return
    const theme = context.theme
    const width = buffer.width
    const y = buffer.height - 1
    if (width < 4 || y < 0) return
    buffer.fillRect(0, y, width, 1, theme.background.base)
    if (!current) {
      const color = notice!.error ? theme.text.feedback.error.base : theme.text.feedback.info.base
      buffer.drawText(notice!.text.slice(0, width - 2), 1, y, color, theme.background.base)
      return
    }

    const line = current.prefix + text()
    const caret = current.prefix.length + cursor()
    const room = width - 2
    // Scroll horizontally so the cursor stays visible on long lines.
    const scroll = Math.max(0, caret - room + 1)
    buffer.drawText(line.slice(scroll, scroll + room), 1, y, theme.text.base, theme.background.base)
    buffer.drawText(line[caret] ?? " ", 1 + caret - scroll, y, theme.background.base, theme.text.base)

    const state = menu()
    if (!size.enabled || !state) return
    const first = Math.max(0, Math.min(state.index - MENU_ROWS + 1, state.candidates.length - MENU_ROWS))
    const rows = state.candidates.slice(first, first + MENU_ROWS)
    const more = state.candidates.length > MENU_ROWS ? `${state.candidates.length} matches · Tab` : ""
    const description = state.candidates[Math.max(0, state.index)]?.description?.trim() ?? ""
    const natural = Math.max(...rows.map((row) => row.name.length), more.length, description.length) + 4
    const boxWidth = Math.min(width, Math.max(Math.min(size.minWidth, size.maxWidth), Math.min(natural, size.maxWidth)))
    const inner = Math.max(1, boxWidth - 4)
    const left = Math.max(0, Math.min(width - boxWidth, 1 + current.prefix.length + state.start - scroll - 2))

    let row = y - 1
    const paint = (value: string, fg: RGBA, bg: RGBA) => {
      if (row < 0) return
      buffer.fillRect(left, row, boxWidth, 1, bg)
      buffer.drawText(value.slice(0, inner), left + 2, row, fg, bg)
      row--
    }
    if (more) paint(more, theme.text.faint, theme.background.raised.high)
    for (let index = rows.length - 1; index >= 0; index--) {
      const active = first + index === state.index
      paint(
        rows[index]!.name,
        active ? theme.text.feedback.info.base : theme.text.base,
        active ? theme.background.raised.max : theme.background.raised.high,
      )
    }
    const lines = wrapWords(description, inner)
    for (let index = lines.length - 1; index >= 0; index--)
      paint(lines[index]!, theme.text.muted, theme.background.raised.base)
  }

  context.renderer.addPostProcessFn(draw)
  return {
    active: () => !!options(),
    prefix: () => options()?.prefix,
    open,
    close,
    flash,
    handle,
    insert,
    dispose() {
      if (messageTimer) clearTimeout(messageTimer)
      context.renderer.removePostProcessFn(draw)
      setOptions(undefined)
    },
  }
}

export function wrapWords(value: string, width: number) {
  const lines: string[] = []
  for (const paragraph of value.split("\n")) {
    let line = ""
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      for (let chunk = word; chunk; chunk = chunk.slice(width)) {
        const piece = chunk.slice(0, width)
        if (!line) line = piece
        else if (line.length + 1 + piece.length <= width) line += ` ${piece}`
        else {
          lines.push(line)
          line = piece
        }
        if (chunk.length <= width) break
      }
    }
    if (line) lines.push(line)
  }
  return lines
}
