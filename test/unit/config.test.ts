import { expect, test } from "bun:test"
import { createVimConfig } from "../../src/vim/config"

test("modeIndicator defaults to full and ignores invalid values", () => {
  expect(createVimConfig({}).modeIndicator).toBe("full")
  expect(createVimConfig({ vim: { modeIndicator: "none" } }).modeIndicator).toBe("none")
  expect(createVimConfig({ modeIndicator: "full" }).modeIndicator).toBe("full")
  expect(createVimConfig({ modeIndicator: "invalid" }).modeIndicator).toBe("full")
})

test("completion options are grouped and fall back to defaults", () => {
  expect(createVimConfig({}).completion).toEqual({ enabled: true, minWidth: 24, maxWidth: 64 })
  expect(createVimConfig({ completion: { enabled: false, minWidth: 30 } }).completion).toEqual({
    enabled: false,
    minWidth: 30,
    maxWidth: 64,
  })
  expect(createVimConfig({ completion: { enabled: "no", maxWidth: "wide" } }).completion).toEqual({
    enabled: true,
    minWidth: 24,
    maxWidth: 64,
  })
})
