import { expect, test } from "bun:test"
import {
  ExError,
  completeCandidates,
  convertReplacement,
  lineSpan,
  parseEx,
  sortLines,
  substitute,
} from "../../src/cmdline/ex"
import { findCellMatches, parseSearch, stepFromEnd } from "../../src/cmdline/search"

function sub(line: string, text: string, hasVisual = false, span = { start: 0, end: text.length }) {
  const command = parseEx(line, hasVisual)
  if (command.type !== "substitute") throw new Error(`expected substitute, got ${command.type}`)
  return substitute(text, span, command.pattern, command.replacement)
}

test("parses ranges and opencode commands", () => {
  expect(parseEx("models", false)).toEqual({ type: "opencode", name: "models", args: "" })
  expect(parseEx("q", false)).toEqual({ type: "opencode", name: "q", args: "" })
  expect(parseEx("review some args", false)).toEqual({ type: "opencode", name: "review", args: "some args" })
  expect(parseEx("12", false)).toEqual({ type: "goto", line: 12 })
  expect(parseEx("'<,'>d", true)).toEqual({ type: "delete", range: "visual" })
  expect(parseEx("%y", false)).toEqual({ type: "yank", range: "all" })
  expect(parseEx("2,4d", false)).toEqual({ type: "delete", range: { from: 2, to: 4 } })
  expect(parseEx("'<,'>!tr a-z A-Z", true)).toEqual({ type: "filter", range: "visual", command: "tr a-z A-Z" })
  expect(parseEx("'<,'>sort! u", true)).toMatchObject({ type: "sort", reverse: true, unique: true })
  expect(parseEx("'<,'>send", true)).toEqual({ type: "send", range: "visual" })
})

test("rejects invalid input", () => {
  expect(() => parseEx("'<,'>d", false)).toThrow(ExError)
  expect(() => parseEx("%models", false)).toThrow("Not an editor command")
  expect(() => parseEx("s/(/x/", false)).toThrow(ExError)
  expect(() => parseEx("s/a/b/z", false)).toThrow("Invalid substitute flags")
})

test("substitutes on the current line, a range or everything", () => {
  const text = "foo foo\nbar foo\nfoo"
  expect(sub("%s/foo/x/", text).text).toBe("x foo\nbar x\nx")
  expect(sub("%s/foo/x/g", text)).toEqual({ text: "x x\nbar x\nx", count: 4, cursor: 10 })
  expect(sub("s/foo/x/g", text, false, lineSpan(text, 2, 2)).text).toBe("foo foo\nbar x\nfoo")
  expect(sub("%s/FOO/y/gi", text).count).toBe(4)
  expect(sub("%s/nope/y/", text).count).toBe(0)
})

test("supports vim replacement tokens and other delimiters", () => {
  expect(sub("s/(\\w+) (\\w+)/\\2 \\1/", "hello world").text).toBe("world hello")
  expect(sub("s/o/[&]/g", "foo").text).toBe("f[o][o]")
  expect(sub("s#a/b#c#", "a/b").text).toBe("c")
  expect(sub("s/a\\/b/c/", "a/b").text).toBe("c")
  expect(sub("s/x/$1 \\&/", "x").text).toBe("$1 &")
  expect(sub("s/, /\\n/g", "a, b").text).toBe("a\nb")
  expect(convertReplacement("\\0")).toBe("$&")
})

test("substitutes only inside a character selection", () => {
  expect(sub("'<,'>s/a/b/g", "aaaa", true, { start: 1, end: 3 }).text).toBe("abba")
})

test("sorts lines", () => {
  const options = { reverse: false, unique: false, ignoreCase: false, numeric: false }
  expect(sortLines("b\na\nc", options)).toBe("a\nb\nc")
  expect(sortLines("b\na\nb", { ...options, unique: true, reverse: true })).toBe("b\na")
  expect(sortLines("x10\nx9\nx1", { ...options, numeric: true })).toBe("x1\nx9\nx10")
})

test("line spans exclude the trailing newline", () => {
  expect(lineSpan("a\nbb\nc", 2, 2)).toEqual({ start: 2, end: 4 })
  expect(lineSpan("a\nbb\nc", 1, Infinity)).toEqual({ start: 0, end: 6 })
})

test("completes unique prefix matches", () => {
  const items = ["models", "mode", "exit", "models"].map((name) => ({ name }))
  expect(completeCandidates("mo", items).map((item) => item.name)).toEqual(["models", "mode"])
})

test("search queries use smartcase and fall back to literal text", () => {
  expect(parseSearch("")).toBeUndefined()
  expect(parseSearch("!foo")).toMatchObject({ term: "foo", whole: true })
  expect(parseSearch("foo")!.pattern.flags).toContain("i")
  expect(parseSearch("Foo")!.pattern.flags).not.toContain("i")
  expect(parseSearch("a(")!.pattern.source).toBe("a\\(")
})

test("finds cell matches and steps from the newest one", () => {
  const matches = findCellMatches(
    [
      { y: 1, x: 2, text: "foo bar foo" },
      { y: 2, x: 2, text: "nothing" },
    ],
    parseSearch("foo")!.pattern,
  )
  expect(matches).toEqual([
    { y: 1, x: 2, length: 3 },
    { y: 1, x: 10, length: 3 },
  ])
  expect(stepFromEnd(0, 3, "older")).toBe(1)
  expect(stepFromEnd(2, 3, "older")).toBe(0)
  expect(stepFromEnd(0, 3, "newer")).toBe(2)
})

test("wraps descriptions on words and splits overlong words", async () => {
  const { wrapWords } = await import("../../src/cmdline/bar")
  expect(wrapWords("Set a goal for the current session", 12)).toEqual(["Set a goal", "for the", "current", "session"])
  expect(wrapWords("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"])
  expect(wrapWords("", 10)).toEqual([])
})
