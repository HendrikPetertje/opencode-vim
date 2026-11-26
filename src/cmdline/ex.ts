export type ExRange = "visual" | "all" | "line" | { from: number; to: number }

export type ExCommand =
  | { type: "goto"; line: number }
  | { type: "substitute"; range: ExRange; pattern: RegExp; replacement: string; global: boolean }
  | { type: "delete"; range: ExRange }
  | { type: "yank"; range: ExRange }
  | { type: "sort"; range: ExRange; reverse: boolean; unique: boolean; ignoreCase: boolean; numeric: boolean }
  | { type: "filter"; range: ExRange; command: string }
  | { type: "send"; range: ExRange }
  | { type: "opencode"; name: string; args: string }

export const EX_COMMANDS = ["substitute", "delete", "yank", "sort", "send"]

export class ExError extends Error {}

export function parseEx(line: string, hasVisual: boolean): ExCommand {
  let rest = line.trimStart()
  let range: ExRange | undefined
  if (rest.startsWith("'<,'>")) {
    if (!hasVisual) throw new ExError("No visual selection")
    range = "visual"
    rest = rest.slice(5)
  } else if (rest.startsWith("%")) {
    range = "all"
    rest = rest.slice(1)
  } else {
    const numbers = /^(\d+)(?:,(\d+|\$))?/.exec(rest)
    if (numbers) {
      const from = Number(numbers[1])
      const to = numbers[2] === "$" ? Infinity : numbers[2] ? Number(numbers[2]) : from
      rest = rest.slice(numbers[0].length)
      if (!rest.trim()) return { type: "goto", line: from }
      range = { from: Math.min(from, to), to: Math.max(from, to) }
    }
  }
  rest = rest.trimStart()
  const target = range ?? (hasVisual ? "visual" : "line")

  if (rest.startsWith("!")) {
    const command = rest.slice(1).trim()
    if (!command) throw new ExError("Missing shell command")
    return { type: "filter", range: target, command }
  }

  const name = /^[A-Za-z][\w-]*/.exec(rest)?.[0] ?? ""
  const after = rest.slice(name.length)

  if (/^s(u(b(s(t(i(t(u(te?)?)?)?)?)?)?)?)?$/.test(name) && /^[^\w\s"|\\]/.test(after)) {
    return { type: "substitute", range: target, ...parseSubstitute(after) }
  }
  const bang = after.startsWith("!")
  const args = (bang ? after.slice(1) : after).trim()
  if (name === "d" || name === "de" || name === "del" || name === "delete") return { type: "delete", range: target }
  if (name === "y" || name === "ya" || name === "yank") return { type: "yank", range: target }
  if (name === "sor" || name === "sort") {
    if (/[^iun\s]/.test(args)) throw new ExError(`Invalid sort flags: ${args}`)
    return {
      type: "sort",
      range: target,
      reverse: bang,
      unique: args.includes("u"),
      ignoreCase: args.includes("i"),
      numeric: args.includes("n"),
    }
  }
  if (name === "send") return { type: "send", range: target }
  if (range) throw new ExError(`Not an editor command: ${rest || line}`)
  if (!name) throw new ExError(`Not an editor command: ${line}`)
  return { type: "opencode", name, args: after.trim() }
}

export function parseSubstitute(input: string) {
  const delimiter = input[0]!
  const parts: string[] = []
  let current = ""
  let index = 1
  for (; index < input.length && parts.length < 2; index++) {
    const char = input[index]!
    if (char === "\\" && input[index + 1] === delimiter) {
      current += delimiter
      index++
    } else if (char === "\\") {
      current += char + (input[index + 1] ?? "")
      index++
    } else if (char === delimiter) {
      parts.push(current)
      current = ""
    } else current += char
  }
  if (parts.length < 2) {
    parts.push(current)
    current = ""
  } else current = input.slice(index)
  const [source, replacement = ""] = parts
  const flags = current.trim()
  if (/[^gi]/.test(flags)) throw new ExError(`Invalid substitute flags: ${flags}`)
  if (!source) throw new ExError("Empty search pattern")
  let pattern: RegExp
  try {
    pattern = new RegExp(source, `${flags.includes("g") ? "g" : ""}${flags.includes("i") ? "i" : ""}`)
  } catch (error) {
    throw new ExError(error instanceof Error ? error.message : String(error))
  }
  return { pattern, replacement: convertReplacement(replacement), global: flags.includes("g") }
}

/** Vim replacements use & and \1; JS uses $& and $1. */
export function convertReplacement(input: string) {
  let output = ""
  for (let index = 0; index < input.length; index++) {
    const char = input[index]!
    if (char === "$") output += "$$"
    else if (char === "&") output += "$&"
    else if (char === "\\") {
      const next = input[++index]
      if (next === undefined) output += "\\"
      else if (/[0-9]/.test(next)) output += next === "0" ? "$&" : `$${next}`
      else if (next === "n" || next === "r") output += "\n"
      else if (next === "t") output += "\t"
      else output += next === "$" ? "$$" : next
    } else output += char
  }
  return output
}

/** Character span [start, end) in `text`. */
export type Span = { start: number; end: number }

export function lineSpan(text: string, from: number, to: number): Span {
  const lines = text.split("\n")
  const first = Math.max(1, Math.min(from, lines.length))
  const last = Math.max(first, Math.min(to, lines.length))
  let start = 0
  for (let index = 0; index < first - 1; index++) start += lines[index]!.length + 1
  let end = start
  for (let index = first - 1; index < last; index++) end += lines[index]!.length + (index < last - 1 ? 1 : 0)
  return { start, end }
}

export function lineAt(text: string, offset: number) {
  return text.slice(0, offset).split("\n").length
}

export function substitute(text: string, span: Span, pattern: RegExp, replacement: string) {
  const lines = text.slice(span.start, span.end).split("\n")
  let count = 0
  let lastLine = -1
  const replaced = lines.map((line, index) => {
    pattern.lastIndex = 0
    if (!pattern.test(line)) return line
    pattern.lastIndex = 0
    lastLine = index
    return line.replace(pattern, (...args) => {
      count++
      const match = args[0] as string
      const groupsAt = typeof args.at(-1) === "object" ? args.length - 3 : args.length - 2
      const groups = args.slice(1, groupsAt) as Array<string | undefined>
      return replacement.replace(/\$(\$|&|\d)/g, (_, token: string) =>
        token === "$" ? "$" : token === "&" ? match : (groups[Number(token) - 1] ?? ""),
      )
    })
  })
  const body = replaced.join("\n")
  const next = text.slice(0, span.start) + body + text.slice(span.end)
  const cursor =
    lastLine < 0 ? span.start : span.start + replaced.slice(0, lastLine).reduce((sum, line) => sum + line.length + 1, 0)
  return { text: next, count, cursor }
}

export function sortLines(
  input: string,
  options: { reverse: boolean; unique: boolean; ignoreCase: boolean; numeric: boolean },
) {
  let lines = input.split("\n")
  const key = (line: string) => (options.ignoreCase ? line.toLowerCase() : line)
  if (options.numeric) {
    const number = (line: string) => {
      const match = /-?\d+/.exec(line)
      return match ? Number(match[0]) : -Infinity
    }
    lines.sort((left, right) => number(left) - number(right))
  } else lines.sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0))
  if (options.unique) lines = lines.filter((line, index) => index === 0 || key(line) !== key(lines[index - 1]!))
  if (options.reverse) lines.reverse()
  return lines.join("\n")
}

export function completeCandidates<Item extends { name: string }>(prefix: string, items: readonly Item[]) {
  const seen = new Set<string>()
  return items.filter((item) => {
    if (!item.name.startsWith(prefix) || seen.has(item.name)) return false
    seen.add(item.name)
    return true
  })
}
