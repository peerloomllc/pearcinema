// WHAT THE PERSON READS WHEN SOMETHING FAILS. The app's own refusals are already
// sentences and pass through. Everything else is a library's or a library
// module's vocabulary ("could not reach the host", "no such item"), and is put
// into words here or replaced by a plain one. The original always goes to the
// log, where a report can still find it.

const NOT_ANSWERING = 'Your library is not answering. Its computer may be asleep, switched off or off the internet. Try again in a moment.'
const PLAIN = 'Something went wrong. Try again in a moment.'

const KNOWN = [
  [/no longer shared with you/i, 'This library is no longer shared with you. Whoever runs it removed this device. You can remove it from Settings.'],
  [/could not reach the host|no answer from the host|connect(ion)? (timed out|failed|closed)|host timed out|not connected|channel closed|client closed|no library reachable|truncated stream|could not open media channel/i, NOT_ANSWERING],
  [/not paired with/i, 'This phone is not connected to that library. Pair with it again in Settings.'],
  [/no such item/i, 'That one is not in the library any more.'],
  [/no such subtitle|no subtitles/i, 'Those subtitles could not be loaded.'],
  [/owner only/i, 'Only an owner of this library can do that.'],
  [/no such request/i, 'That request is already gone.'],
  [/cannot be downloaded/i, 'This one cannot be downloaded.'],
  [/ENOSPC|no space left/i, 'There is not enough room left on this phone.'],
  [/download failed: *(incomplete|unknown)/i, 'The download stopped before the end. Try again.']
]

export function isNotAnswering (message) {
  return plainProblem(message) === NOT_ANSWERING
}

export function plainProblem (message) {
  const m = String(message || '').trim()
  for (const [re, words] of KNOWN) if (re.test(m)) return words
  // A lowercase sentence from the server about a television is still a sentence.
  const words = /television|\bTV\b|roku|is not answering/i.test(m) && !/\d{3}|not a (DLNA|Roku) target/.test(m)
  if (!/^[A-Z"“].*\s/.test(m) && !words) return PLAIN
  if (/^[A-Z][A-Za-z]*Error\b|\bis not a function\b|\bundefined\b|\b[A-Z]{2,}_[A-Z_]+\b|\bE[A-Z]{4,}\b/.test(m)) return PLAIN
  const said = m[0].toUpperCase() + m.slice(1)
  return /[.!?]$/.test(said) ? said : said + '.'
}
