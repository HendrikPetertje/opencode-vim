// TSX keeps this module on the host's Solid and OpenTUI runtime under the plugin loader.
import type { Context } from "@opencode/plugin/tui/context"
import type { VimClipboard } from "../clipboard"
import type { EditorContext } from "../vim/editor"
import { charToDisplay, displayToChar } from "../vim/map"
import type { VimeeAdapter } from "../vim/vimee"
import type { Candidate, createCommandLine } from "./bar"
import {
  EX_COMMANDS,
  ExError,
  completeCandidates,
  lineAt,
  lineSpan,
  parseEx,
  sortLines,
  substitute,
  type ExRange,
  type Span,
} from "./ex"

type CommandLine = ReturnType<typeof createCommandLine>
type Selection = Span & { linewise: boolean }

const EX_DESCRIPTIONS: Record<string, string> = {
  substitute: "s/pattern/replacement/flags",
  delete: "Delete the lines or selection",
  yank: "Copy the lines or selection",
  sort: "Sort lines: ! reverse, u unique, i ignore case, n numeric",
  send: "Submit only this text, keep the rest as a draft",
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const RANGE_PREFIX = /^\s*(?:'<,'>|%|\d+(?:,(?:\d+|\$))?)?\s*/

export function createExRunner(options: {
  context: Context
  cmdline: CommandLine
  editor: EditorContext
  vimee: VimeeAdapter
  clipboard: VimClipboard
  /** Restores the cursor style after leaving visual mode. */
  refresh: () => void
}) {
  const { context, cmdline, editor, vimee, clipboard } = options

  function slashCommands() {
    return context.keymap.commands().filter((command) => command.id && command.slash)
  }

  function serverCommands() {
    try {
      return context.data.location.command.list() ?? []
    } catch {
      return []
    }
  }

  function names(rangeGiven: boolean): Candidate[] {
    const builtin = EX_COMMANDS.map((name) => ({ name, description: EX_DESCRIPTIONS[name] }))
    if (rangeGiven) return builtin
    const opencode = slashCommands().flatMap((command) =>
      [command.slash!.name, ...(command.slash!.aliases ?? [])].map((name) => ({
        name,
        description: command.description ?? command.title,
      })),
    )
    const server = serverCommands().map((command) => ({ name: command.name, description: command.description }))
    return [...builtin, ...opencode, ...server].sort((left, right) => left.name.localeCompare(right.name))
  }

  function complete(before: string) {
    const prefix = RANGE_PREFIX.exec(before)?.[0] ?? ""
    const token = before.slice(prefix.length)
    if (!/^[\w-]*$/.test(token)) return
    const candidates = completeCandidates(token, names(prefix.trim().length > 0))
    return { start: prefix.length, candidates }
  }

  function currentSelection(): Selection | undefined {
    const range = vimee.visualSelection()
    const text = editor.input()?.plainText
    if (!range || text === undefined) return
    const method = editor.widthMethod
    let start = displayToChar(text, range.start, method)
    let end = displayToChar(text, range.end, method)
    if (range.linewise) {
      start = text.lastIndexOf("\n", start - 1) + 1
      const newline = text.indexOf("\n", end)
      end = newline === -1 ? text.length : newline
    } else {
      const segment = graphemes.segment(text).containing(end)
      end = segment ? segment.index + segment.segment.length : end
    }
    return { start, end, linewise: range.linewise }
  }

  function open(visual: boolean) {
    const selection = visual ? currentSelection() : undefined
    const leaveVisual = () => {
      if (!selection) return
      vimee.suspend()
      options.refresh()
    }
    cmdline.open({
      prefix: ":",
      initial: selection ? "'<,'>" : "",
      history: "ex",
      complete,
      onSubmit(line) {
        leaveVisual()
        if (!line.trim()) return
        void run(line, selection).catch((error) => {
          cmdline.flash(error instanceof Error ? error.message : String(error), true)
        })
      },
      onCancel: leaveVisual,
    })
  }

  async function run(line: string, selection: Selection | undefined) {
    const command = parseEx(line, !!selection)
    if (command.type === "opencode") return runOpencode(command.name, command.args)
    const input = editor.input()
    if (!input) throw new ExError("No prompt to edit")
    const text = input.plainText
    const cursor = displayToChar(text, input.cursorOffset, editor.widthMethod)

    if (command.type === "goto") {
      setCursor(lineSpan(text, command.line, command.line).start)
      return
    }

    const span = resolveSpan(command.range, text, cursor, selection)
    const linewise = command.range !== "visual" || !!selection?.linewise
    const body = text.slice(span.start, span.end)

    switch (command.type) {
      case "substitute": {
        const result = substitute(text, span, command.pattern, command.replacement)
        if (!result.count) throw new ExError(`Pattern not found: ${command.pattern.source}`)
        replace(result.text, result.cursor)
        cmdline.flash(`${result.count} substitution${result.count === 1 ? "" : "s"}`)
        return
      }
      case "delete": {
        const removed = linewise ? expandToNewline(text, span) : span
        yank(body + (linewise ? "\n" : ""))
        replace(text.slice(0, removed.start) + text.slice(removed.end), removed.start)
        return
      }
      case "yank":
        yank(body + (linewise ? "\n" : ""))
        cmdline.flash(`Yanked ${body.split("\n").length} line${body.includes("\n") ? "s" : ""}`)
        return
      case "sort":
        replace(text.slice(0, span.start) + sortLines(body, command) + text.slice(span.end), span.start)
        return
      case "filter": {
        const output = await filter(command.command, body)
        const next = body.endsWith("\n") ? output : output.replace(/\n$/, "")
        const latest = editor.input()?.plainText
        if (latest !== text) throw new ExError("Prompt changed while the command ran")
        replace(text.slice(0, span.start) + next + text.slice(span.end), span.start)
        return
      }
      case "send": {
        if (!body.trim()) throw new ExError("Nothing to send")
        const removed = linewise ? expandToNewline(text, span) : span
        const rest = text.slice(0, removed.start) + text.slice(removed.end)
        submitText(body, rest)
        return
      }
    }
  }

  function resolveSpan(range: ExRange, text: string, cursor: number, selection: Selection | undefined): Span {
    if (range === "visual") {
      if (!selection) throw new ExError("No visual selection")
      return selection
    }
    if (range === "all") return { start: 0, end: text.length }
    if (range === "line") {
      const line = lineAt(text, cursor)
      return lineSpan(text, line, line)
    }
    return lineSpan(text, range.from, range.to)
  }

  function expandToNewline(text: string, span: Span): Span {
    if (text[span.end] === "\n") return { start: span.start, end: span.end + 1 }
    if (span.start > 0 && text[span.start - 1] === "\n") return { start: span.start - 1, end: span.end }
    return span
  }

  function replace(next: string, cursor: number) {
    editor.setText(next)
    setCursor(cursor)
  }

  function setCursor(charOffset: number) {
    const input = editor.input()
    if (!input) return
    input.cursorOffset = charToDisplay(input.plainText, charOffset, editor.widthMethod)
    editor.requestRender()
  }

  function yank(text: string) {
    vimee.setRegister(text)
    void clipboard.write(text)
  }

  async function filter(command: string, stdin: string) {
    const child = Bun.spawn(["sh", "-c", command], {
      cwd: context.location?.directory ?? process.cwd(),
      stdin: new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (code !== 0) throw new ExError(stderr.trim().split("\n")[0] || `Command exited with ${code}`)
    return stdout
  }

  /** Submits `text` as the prompt, then puts `draft` back once the host has cleared the input. */
  function submitText(text: string, draft: string) {
    editor.setText(text)
    editor.submit()
    if (!draft.trim()) return
    setTimeout(() => {
      const input = editor.input()
      if (input && !input.plainText) editor.setText(draft)
    }, 50)
  }

  function runOpencode(name: string, args: string) {
    const command = slashCommands().find(
      (item) => item.slash!.name === name || item.slash!.aliases?.includes(name),
    )
    if (command) {
      context.keymap.dispatch(command.id!, command.slash!.arguments ? args : undefined)
      return
    }
    if (serverCommands().some((item) => item.name === name)) {
      submitText(`/${name}${args ? ` ${args}` : ""}`, editor.input()?.plainText ?? "")
      return
    }
    throw new ExError(`Not an editor command: ${name}`)
  }

  return { open }
}
