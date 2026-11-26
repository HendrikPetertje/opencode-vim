/** @jsxImportSource @opentui/solid */
import type { Context } from "@opencode/plugin/tui/context"
import { BoxRenderable, type KeyEvent, type OptimizedBuffer } from "@opentui/core"
import { createEffect, createSignal, onCleanup, onMount, untrack } from "solid-js"
import type { VimConfig } from "../vim/config"
import { YANK_FLASH_MS } from "../vim/vimee"
import { Reader } from "../readers"
import { createSessionKeymaps, pageCommand, sessionModeKey } from "./session-keys"
import { createTranscriptSelection } from "../transcript"
import type { TranscriptItem } from "../transcript-items"
import type { VimClipboard } from "../clipboard"
import type { createCommandLine } from "../cmdline/bar"
import { findCellMatches, matchingRanges, parseSearch, stepFromEnd, type SearchQuery } from "../cmdline/search"

export const SESSION_MODE = "opencode-vim.session"

type CommandLine = ReturnType<typeof createCommandLine>

export function createSessionMode(context: Context, config: VimConfig, clipboard: VimClipboard, cmdline: CommandLine) {
  const mappings = createSessionKeymaps(config, false)
  const [active, setActive] = createSignal(false)
  const [reading, setReading] = createSignal<TranscriptItem>()
  const [notice, setNotice] = createSignal("")
  const [search, setSearch] = createSignal<SearchQuery>()
  const [searchCount, setSearchCount] = createSignal({ index: 0, total: 0 })
  let searchFromEnd = 0
  let searchIDs: string[] = []
  const positions = new Map<string, number>()
  let sessionID = ""
  let selectedID: string | undefined
  let prompt: Context["renderer"]["currentFocusedEditor"] = null
  let focusTarget: BoxRenderable | undefined
  let transcript: ReturnType<typeof createTranscriptSelection> | undefined
  let popMode: (() => void) | undefined
  let prefix = ""
  let count = ""
  let disposed = false
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let yankTimer: ReturnType<typeof setTimeout> | undefined
  let yankID: string | undefined

  context.keymap.layer(() => ({
    mode: SESSION_MODE,
    bindings: ["agent.cycle", "agent.cycle.reverse"],
  }))

  function selected() {
    return transcript?.get(selectedID)
  }

  function clearYankFlash() {
    if (yankTimer) clearTimeout(yankTimer)
    yankTimer = undefined
    if (!yankID) return
    yankID = undefined
    context.renderer.requestRender()
  }

  function close(restoreFocus = true) {
    if (!active()) return
    clearYankFlash()
    clearSearch()
    if (cmdline.prefix() === "/") cmdline.close()
    if (reading()) context.ui.dialog.clear()
    setActive(false)
    context.renderer.removePostProcessFn(draw)
    popMode?.()
    popMode = undefined
    focusTarget?.destroy()
    focusTarget = undefined
    transcript = undefined
    const route = context.ui.router.current()
    if (
      restoreFocus &&
      context.keymap.mode.current() === "base" &&
      route.type === "session" &&
      route.sessionID === sessionID &&
      prompt &&
      !prompt.isDestroyed
    )
      prompt.focus()
    prompt = null
    context.renderer.requestRender()
  }

  function enter() {
    const route = context.ui.router.current()
    if (route.type !== "session") return false
    sessionID = route.sessionID
    prompt = context.renderer.currentFocusedEditor
    prefix = count = ""
    positions.clear()
    setNotice("")
    popMode = context.keymap.mode.push(SESSION_MODE)
    transcript = createTranscriptSelection(context, sessionID, (id) => {
      selectedID = id
    })
    setActive(true)
    prompt?.blur()
    // Dialogs remember their previous focus, even after they close. Own that
    // target so destroying it on exit prevents a later refocus from stealing input.
    focusTarget = new BoxRenderable(context.renderer, {
      id: "vim-session-focus",
      position: "absolute",
      width: 0,
      height: 0,
      focusable: true,
    })
    context.renderer.root.add(focusTarget)
    focusTarget.focus()
    transcript.latest()
    context.renderer.addPostProcessFn(draw)
    context.renderer.requestRender()
    return true
  }

  const draw: Parameters<Context["renderer"]["addPostProcessFn"]>[0] = (buffer) => {
    if (!active() || reading() || context.keymap.mode.current() !== SESSION_MODE) return
    transcript?.draw(buffer, yankID)
    drawSearch(buffer)
  }

  function clearSearch() {
    setSearch(undefined)
    setSearchCount({ index: 0, total: 0 })
    searchFromEnd = 0
    searchIDs = []
  }

  function applySearch(input: string, jump: boolean) {
    const query = parseSearch(input)
    setSearch(query)
    searchFromEnd = 0
    searchIDs = []
    if (!query) {
      setSearchCount({ index: 0, total: 0 })
      return
    }
    if (query.whole) {
      const ranges = transcript?.view()?.ranges ?? []
      searchIDs = matchingRanges(ranges, query.pattern).map((range) => range.id)
      setSearchCount({ index: searchIDs.length, total: searchIDs.length })
      if (jump && searchIDs.length) transcript?.select(searchIDs.at(-1)!)
    }
    context.renderer.requestRender()
  }

  function stepSearch(direction: "older" | "newer") {
    const query = search()
    if (!query) return
    const total = query.whole ? searchIDs.length : searchCount().total
    if (!total) {
      cmdline.flash(`Pattern not found: ${query.term}`, true)
      return
    }
    searchFromEnd = stepFromEnd(searchFromEnd, total, direction)
    if (query.whole) {
      transcript?.select(searchIDs[total - 1 - searchFromEnd]!)
      setSearchCount({ index: total - searchFromEnd, total })
    }
    context.renderer.requestRender()
  }

  function openSearch() {
    const previous = search()
    const previousFromEnd = searchFromEnd
    cmdline.open({
      prefix: "/",
      history: "search",
      onChange: (text) => applySearch(text, true),
      onSubmit(text) {
        if (!text) {
          clearSearch()
          return
        }
        applySearch(text, true)
        const query = search()
        if (query?.whole && !searchIDs.length) cmdline.flash(`Pattern not found: ${query.term}`, true)
      },
      onCancel() {
        if (previous) applySearch((previous.whole ? "!" : "") + previous.term, false)
        else clearSearch()
        searchFromEnd = previousFromEnd
        context.renderer.requestRender()
      },
    })
  }

  function drawSearch(buffer: OptimizedBuffer) {
    const query = search()
    if (!query) return
    const view = transcript?.view()
    if (!view) return
    const viewport = view.scroll.viewport
    const left = Math.max(0, viewport.x)
    const right = Math.min(buffer.width, viewport.x + viewport.width)
    const top = Math.max(0, viewport.y)
    const bottom = Math.min(buffer.height, viewport.y + viewport.height)
    const colors = buffer.buffers
    const rows = []
    for (let y = top; y < bottom; y++) {
      let text = ""
      for (let x = left; x < right; x++) {
        const code = colors.char[y * buffer.width + x] ?? 0
        // Grapheme-pool IDs and wide-character continuations get a placeholder so columns stay aligned.
        const plain = (code >= 32 && code < 0xd800) || (code >= 0xe000 && code < 0x10000)
        text += plain ? String.fromCharCode(code) : "\u0000"
      }
      rows.push({ y, x: left, text })
    }
    const matches = findCellMatches(rows, query.pattern)
    if (!query.whole) {
      if (searchFromEnd >= matches.length) searchFromEnd = 0
      const count = { index: matches.length ? matches.length - searchFromEnd : 0, total: matches.length }
      const previous = searchCount()
      if (previous.index !== count.index || previous.total !== count.total) queueMicrotask(() => setSearchCount(count))
    }
    const current = query.whole ? -1 : matches.length - 1 - searchFromEnd
    const foreground = context.theme.background.base.buffer
    const highlight = context.theme.text.feedback.warning.base.buffer
    const focus = context.theme.text.feedback.success.base.buffer
    matches.forEach((match, index) => {
      for (let x = match.x; x < match.x + match.length; x++) {
        const offset = (match.y * buffer.width + x) * 4
        colors.fg.set(foreground, offset)
        colors.bg.set(index === current ? focus : highlight, offset)
      }
    })
  }

  async function copy(text: string) {
    const copied = await clipboard.write(text)
    if (disposed) return
    if (noticeTimer) clearTimeout(noticeTimer)
    setNotice(copied ? "Copied" : "Yanked · clipboard unavailable")
    noticeTimer = setTimeout(() => setNotice(""), 1500)
  }

  function openMessage(message: TranscriptItem) {
    focusTarget?.focus()
    setReading(message)
    context.ui.dialog.show(
      () => (
        <Reader
          context={context}
          config={config}
          sessionID={sessionID}
          message={message}
          offset={positions.get(message.id) ?? 0}
          copy={copy}
          notice={notice}
          remember={(offset) => positions.set(message.id, offset)}
          back={() => context.ui.dialog.clear()}
          close={close}
        />
      ),
      () => {
        setReading(undefined)
        setNotice("")
      },
    )
  }

  const onKey = (event: KeyEvent) => {
    if (!active() || reading() || cmdline.active()) return
    const key = sessionModeKey(context, event, config.sessionKey, SESSION_MODE, mappings.accepts)
    if (!key) return
    if (mappings.resolve(key) === "passthrough") return
    event.preventDefault()
    event.stopPropagation()
    clearYankFlash()
    setNotice("")
    if ((key === "<Esc>" || key === "<C-[>") && search()) {
      clearSearch()
      context.renderer.requestRender()
      return
    }
    if (key === config.sessionKey || key === "<Esc>" || key === "<C-[>") {
      close()
      return
    }
    if (!prefix && !count && (key === "/" || event.sequence === "/")) {
      openSearch()
      return
    }
    if (!prefix && search() && (key === "n" || key === "N")) {
      stepSearch(key === "n" ? "older" : "newer")
      return
    }
    if (/^[0-9]$/.test(key) && (count || key !== "0")) {
      count = (count + key).slice(0, 6)
      return
    }
    const amount = Number(count) || 1
    count = ""
    const previous = prefix
    prefix = ""
    let command = pageCommand(key)
    if (key === "j" || key === "<Down>") {
      transcript?.move("next", amount)
      return
    } else if (key === "k" || key === "<Up>") {
      transcript?.move("previous", amount)
      return
    } else if (key === "G") {
      transcript?.latest()
      return
    } else if (key === "g" && previous === "g") command = "session.first"
    else if (key === "y" && previous === "y") {
      const message = selected()
      if (message) {
        yankID = message.id
        yankTimer = setTimeout(clearYankFlash, YANK_FLASH_MS)
        context.renderer.requestRender()
        void copy(message.text)
      }
    } else if (key === "g" || key === "y") prefix = key
    else if (key === "<CR>") {
      transcript?.sync()
      if (transcript?.toggle()) return
      const message = selected()
      if (message) openMessage(message)
    }
    if (command) {
      transcript?.followViewport()
      for (let index = 0; index < amount; index++) context.keymap.dispatch(command)
    }
  }

  createEffect(() => {
    const route = context.ui.router.current()
    if (active() && (route.type !== "session" || route.sessionID !== sessionID)) untrack(close)
  })
  const onFocus = () =>
    untrack(() => {
      const focused = context.renderer.currentFocusedRenderable
      // Dialog disposal briefly focuses the saved prompt before restoring our
      // target. Both belong to the session pane, so neither is a pane switch.
      if (
        active() &&
        !reading() &&
        context.keymap.mode.current() === SESSION_MODE &&
        focused &&
        focused !== focusTarget &&
        focused !== prompt
      )
        close(false)
    })
  onMount(() => {
    context.renderer.keyInput.prependListener("keypress", onKey)
    context.renderer.on("focused_renderable", onFocus)
  })
  onCleanup(() => {
    disposed = true
    close()
    if (noticeTimer) clearTimeout(noticeTimer)
    context.renderer.keyInput.off("keypress", onKey)
    context.renderer.off("focused_renderable", onFocus)
  })

  return {
    active,
    enter,
    close,
    Status() {
      const text = () => {
        if (notice()) return notice()
        const query = search()
        if (query) {
          const { index, total } = searchCount()
          const label = `${query.whole ? "/!" : "/"}${query.term}`
          return total ? `${label} [${index}/${total}] · n older · N newer · Esc clear` : `${label} · no matches`
        }
        return `SESSION · / search · Enter open · yy copy · ${config.sessionKey} prompt`
      }
      return (
        <text fg={context.theme.text.feedback.info.base} flexShrink={0} wrapMode="none">
          {text()}
        </text>
      )
    },
  }
}
