export type CardEmail = { id: string; title: string; from: string; date: string; text: string }

const heading = /^### Email: (\S.*)$/
const emailMarker = /^\[reflux-email:([\w-]+)\]: #$/
const deliveryMarker = /^\[reflux-delivery:([\w:-]+)\]: #$/

function parseCardCorrespondence(source: string) {
  const lines = source.split(/\r?\n/)
  const messages = new Map<string, CardEmail>()
  const deliveries = new Set<string>()
  const markdown: string[] = []
  let fence = ""
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const fenceStart = /^ {0,3}([\x60~]{3,})/.exec(line)?.[1]
    if (fenceStart && (!fence || fenceStart.startsWith(fence))) {
      fence = fence ? "" : fenceStart
      markdown.push(line)
      continue
    }
    if (!fence) {
      const receipt = deliveryMarker.exec(line)?.[1]
      if (receipt) { deliveries.add(receipt); continue }
      const parsed = importedEmail(lines, index)
      if (parsed) {
        messages.set(parsed.message.id, parsed.message)
        index = parsed.end
        continue
      }
    }
    markdown.push(line)
  }
  return { markdown: markdown.join("\n").trim(), messages: [...messages.values()], deliveries }
}

export type CardTextSource = { anchor: string; title: string; text: string }

export function groupCardCorrespondence(sources: CardTextSource[]) {
  const messages = new Map<string, CardEmail>()
  const deliveries = new Set<string>()
  const visibleText = new Map<string, string>()
  const remaining = sources.map(source => {
    let text = source.text
    if (text.includes("[reflux-")) {
      const result = parseCardCorrespondence(text)
      if (result.messages.length || result.deliveries.size) {
        text = result.markdown
        visibleText.set(source.anchor, text)
        for (const message of result.messages) messages.set(message.id, message)
        for (const delivery of result.deliveries) deliveries.add(delivery)
      }
    }
    return { source, text, normalized: comparable(text) }
  })
  const bodies = new Set([...messages.values()].map(message => comparable(message.text)).filter(Boolean))
  const envelopes = new Set([...messages.values()].map(message =>
    comparable(`### Email: ${message.title} From: ${message.from} Date: ${message.date} ${message.text}`)))
  const copies = new Map<string, number>()
  for (const { normalized } of remaining) copies.set(normalized, (copies.get(normalized) ?? 0) + 1)
  for (const { source, text, normalized } of remaining) {
    if (envelopes.has(normalized)) continue
    const letter = readLegacyEmail(text, normalized, copies)
    if (!letter) continue
    const id = `legacy-email:${source.anchor}`
    messages.set(id, { id, ...letter })
    envelopes.add(normalized)
    bodies.add(comparable(letter.text))
  }
  for (const { source, normalized } of remaining) {
    if (!envelopes.has(normalized) && (source.anchor === "narrative" || !bodies.has(normalized))) continue
    visibleText.set(source.anchor, "")
  }
  const original = sources.filter(source => visibleText.has(source.anchor))
  return { messages: [...messages.values()], deliveries: deliveries.size, original, visibleText }
}

function comparable(text: string) { return text.trim().replace(/\s+/g, " ") }

function readLegacyEmail(text: string, normalized: string, copies: Map<string, number>) {
  const candidate = text.trim()
  if (!candidate.startsWith("### Email: ") || candidate.includes("[reflux-")) return
  const lines = candidate.split(/\r?\n/)
  const header = emailHeader(lines, 0)
  if (!header || lines[4] !== "") return
  const body = lines.slice(5).join("\n").trim()
  if (!body || ((copies.get(normalized) ?? 0) < 2 && !copies.has(comparable(body)))) return
  return { ...header, text: body }
}

function emailHeader(lines: string[], start: number) {
  const title = heading.exec(lines[start]!)?.[1]
  const from = /^From: (.*)$/.exec(lines[start + 2] ?? "")?.[1]
  const date = /^Date: (.*)$/.exec(lines[start + 3] ?? "")?.[1]
  if (!title || lines[start + 1] !== "" || from === undefined || !date) return
  return { title, from, date }
}

function importedEmail(lines: string[], start: number) {
  const header = emailHeader(lines, start)
  if (!header) return
  const content = start + 5
  for (let end = content; end < lines.length; end++) {
    const line = lines[end]!
    if (heading.test(line) || deliveryMarker.test(line)) return
    const key = emailMarker.exec(line)?.[1]
    if (key) return { end, message: { id: `email:${key}`, ...header, text: lines.slice(content, end).join("\n").trim() } }
  }
}
