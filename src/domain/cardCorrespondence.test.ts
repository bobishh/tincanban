import { expect, it } from "vitest"
import { groupCardCorrespondence } from "./cardCorrespondence"

function analyze(text: string) {
  const result = groupCardCorrespondence([{ anchor: "narrative", title: "Description", text }])
  return { markdown: result.visibleText.get("narrative") ?? text, messages: result.messages, deliveries: result.deliveries }
}

it("groups imported messages by their stable source and retains surrounding authored Markdown", () => {
  const first = [
    "Opening note", "", "### Email: Interview", "", "From: recruiter@example.test",
    "Date: 2026-10-12", "", "Pick a time.", "",
    "[reflux-email:abc_123]: #", "[reflux-delivery:retry-1]: #", "",
    "An authored follow-up", "", "### Email: Confirmation", "",
    "From: recruiter@example.test", "Date: 2026-10-13", "", "Confirmed.", "",
    "[reflux-email:def_456]: #", "", "Closing note",
  ].join("\n")
  const result = analyze(first)
  expect(result.markdown).toContain("Opening note")
  expect(result.markdown).toContain("An authored follow-up")
  expect(result.markdown).toContain("Closing note")
  expect(result.markdown).not.toContain("Pick a time.")
  expect(result.messages).toEqual([
    { id: "email:abc_123", title: "Interview", from: "recruiter@example.test", date: "2026-10-12", text: "Pick a time." },
    { id: "email:def_456", title: "Confirmation", from: "recruiter@example.test", date: "2026-10-13", text: "Confirmed." },
  ])
  expect(result.deliveries).toBe(1)
  expect(analyze("### Email: authored title\n\nNo headers.").messages).toEqual([])
})

it("leaves fenced Markdown and malformed legacy headings readable", () => {
  const markdown = ["\x60\x60\x60", "### Email: Example", "", "From: example", "Date: Unknown", "", "sample", "[reflux-email:sample]: #", "\x60\x60\x60"].join("\n")
  expect(analyze(markdown)).toEqual({ markdown, messages: [], deliveries: 0 })
})


it("deduplicates emails and deliveries across description and configured fields", () => {
  const text = "### Email: Confirmation\n\nFrom: team@example.test\nDate: 2026-11-14\n\nSaved.\n\n[reflux-email:abc]: #\n[reflux-delivery:once]: #"
  const grouped = groupCardCorrespondence([
    { anchor: "narrative", title: "Description", text },
    { anchor: "some-field", title: "Imported", text: `Manual notes\n\n${text}` },
    { anchor: "source", title: "Source text", text: "Saved." },
  ])
  expect(grouped.messages).toHaveLength(1)
  expect(grouped.deliveries).toBe(1)
  expect(grouped.original).toHaveLength(3)
  expect(grouped.visibleText.get("source")).toBe("")
  expect(grouped.visibleText.get("some-field")).toBe("Manual notes")
})

it("shows a corroborated legacy intake once and preserves a standalone unmarked email", () => {
  const body = "Your application arrived."
  const envelope = `### Email: Received\n\nFrom: team@example.test\nDate: 2026-11-17T10:13:03.000Z\n\n${body}`
  const description = { anchor: "narrative", title: "Description", text: envelope }
  const notes = { anchor: "notes", title: "Notes", text: envelope }
  const source = { anchor: "source", title: "Source text", text: body }
  const manual = { anchor: "manual", title: "Manual notes", text: envelope.replace(body, "My follow-up.") }
  const grouped = groupCardCorrespondence([description, notes, source, manual])
  expect(grouped.messages).toEqual([expect.objectContaining({ title: "Received", text: body })])
  expect(grouped.original).toEqual([description, notes, source])
  expect([...grouped.visibleText]).toEqual([["narrative", ""], ["notes", ""], ["source", ""]])
  expect(groupCardCorrespondence([description]).visibleText.size).toBe(0)
})
