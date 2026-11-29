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
  const original: CardTextSource[] = []
  const visibleText = new Map<string, string>()
  for (const source of sources) {
    if (!source.text.includes("[reflux-")) continue
    const result = parseCardCorrespondence(source.text)
    if (!result.messages.length && !result.deliveries.size) continue
    original.push(source)
    visibleText.set(source.anchor, result.markdown)
    for (const message of result.messages) messages.set(message.id, message)
    for (const delivery of result.deliveries) deliveries.add(delivery)
  }
  const comparable = (text: string) => text.trim().replace(/\s+/g, " ")
  const bodies = new Set([...messages.values()].map(message => comparable(message.text)).filter(Boolean))
  const envelopes = new Set([...messages.values()].map(message =>
    comparable(`### Email: ${message.title} From: ${message.from} Date: ${message.date} ${message.text}`)))
  for (const source of sources) {
    if (visibleText.has(source.anchor)) continue
    const text = comparable(source.text)
    if (!envelopes.has(text) && (source.anchor === "narrative" || !bodies.has(text))) continue
    original.push(source)
    visibleText.set(source.anchor, "")
  }
  return { messages: [...messages.values()], deliveries: deliveries.size, original, visibleText }
}

function importedEmail(lines: string[], start: number) {
  const title = heading.exec(lines[start]!)?.[1]
  const from = /^From: (.*)$/.exec(lines[start + 2] ?? "")?.[1]
  const date = /^Date: (.*)$/.exec(lines[start + 3] ?? "")?.[1]
  if (!title || lines[start + 1] !== "" || from === undefined || !date) return
  const content = start + 5
  for (let end = content; end < lines.length; end++) {
    const line = lines[end]!
    if (heading.test(line) || deliveryMarker.test(line)) return
    const key = emailMarker.exec(line)?.[1]
    if (key) return { end, message: { id: `email:${key}`, title, from, date, text: lines.slice(content, end).join("\n").trim() } }
  }
}
