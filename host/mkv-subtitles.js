// ONE SUBTITLE TRACK OUT OF A MATROSKA FILM, WITHOUT READING THE FILM.
//
// ffmpeg reads the whole file to collect one text track, because the lines sit between
// the picture and the sound from start to end. Measured 2026-12-30 on a 5.6 GB film:
// 5,628 MB read.
//
// The file's index (Cues) names the exact place of every line. This reads the index and
// those places, and puts the lines into a tiny Matroska file of their own. ffmpeg turns
// that into WebVTT, so the formats stay its business. Same film: 1.3 MB read, and the
// text is the same byte for byte.
//
// NEVER HALF A TRACK. An index that leaves lines out would lose them without a word, so
// only the two writers known to list every line are trusted, a file that says how many
// lines it holds has to agree, and anything unexpected answers null. The caller then
// reads the whole film as before.

const ebml = require('./keyframes')
const { children, childValue, uintAt, EL } = ebml

const CLUSTER = 0x1F43B675
const TIMESTAMP = 0xE7
const BLOCK_GROUP = 0xA0
const BLOCK = 0xA1
const SIMPLE_BLOCK = 0xA3
const CUE_CLUSTER_POSITION = 0xF1
const CUE_RELATIVE_POSITION = 0xF0
const VIDEO = 1
const AUDIO = 2
const SUBTITLE = 17
const TRACK_UID = 0x73C5
const WRITING_APP = 0x5741
const MUXING_APP = 0x4D80
const TAGS = 0x1254C367
const TAG = 0x7373
const TARGETS = 0x63C0
const TAG_TRACK_UID = 0x63C5
const SIMPLE_TAG = 0x67C8
const TAG_NAME = 0x45A3
const TAG_STRING = 0x4487

const TRUSTED = /^(mkvmerge|Lavf)/

// More lines than any film has, and more text than any track holds.
const MAX_LINES = 50_000
const MAX_BYTES = 16 * 1024 * 1024
const MAX_LINE = 1024 * 1024

// How many elements at the start are looked at for the moment the film begins.
const FIRST_ELEMENTS = 400

function element (id, body) {
  const size = Buffer.alloc(8, 0)
  size[0] = 0x01
  size.writeUIntBE(body.length, 2, 6)
  return Buffer.concat([Buffer.from(id.toString(16), 'hex'), size, body])
}

function text (buf, id) {
  for (const c of children(buf)) {
    if (c.id === id) return buf.toString('utf8', c.dataStart, c.dataStart + c.size).replace(/\0+$/, '')
  }
  return ''
}

// The subtitle tracks in the file's own order, which is how `-map 0:s:N` counts them.
function subtitleTrack (tracks, index) {
  let n = 0
  for (const entry of children(tracks)) {
    if (entry.id !== EL.TRACK_ENTRY) continue
    if (childValue(tracks, entry, EL.TRACK_TYPE) !== SUBTITLE) continue
    if (n++ !== index) continue
    return {
      number: childValue(tracks, entry, EL.TRACK_NUMBER),
      uid: uidIn(tracks, entry, TRACK_UID),
      entry: tracks.subarray(entry.dataStart, entry.dataStart + entry.size)
    }
  }
  return null
}

// A track's uid is 64 bits, which is more than a number holds exactly.
function uidIn (buf, h, id) {
  for (const c of children(buf, h.dataStart, h.dataStart + h.size)) {
    if (c.id === id) return buf.toString('hex', c.dataStart, c.dataStart + c.size).replace(/^(00)+/, '')
  }
  return null
}

function places (cues, track) {
  const out = []
  for (const point of children(cues)) {
    if (point.id !== EL.CUE_POINT) continue
    for (const c of children(cues, point.dataStart, point.dataStart + point.size)) {
      if (c.id !== EL.CUE_TRACK_POSITIONS || childValue(cues, c, EL.CUE_TRACK) !== track) continue
      const cluster = childValue(cues, c, CUE_CLUSTER_POSITION)
      const at = childValue(cues, c, CUE_RELATIVE_POSITION)
      if (cluster === null || at === null) return null
      out.push({ cluster, at })
    }
  }
  return out.sort((a, b) => a.cluster - b.cluster || a.at - b.at)
}

// How many lines the file says this track has, or null when it does not say.
function statedLines (tags, uid) {
  for (const tag of children(tags)) {
    if (tag.id !== TAG) continue
    let mine = false
    let lines = null
    for (const c of children(tags, tag.dataStart, tag.dataStart + tag.size)) {
      if (c.id === TARGETS) mine = uidIn(tags, c, TAG_TRACK_UID) === uid
      if (c.id !== SIMPLE_TAG) continue
      const body = tags.subarray(c.dataStart, c.dataStart + c.size)
      if (/^NUMBER_OF_FRAMES/.test(text(body, TAG_NAME))) lines = Number(text(body, TAG_STRING))
    }
    if (mine && Number.isInteger(lines)) return lines
  }
  return null
}

// Whose block this is, and how far into its cluster it plays.
function blockHead (buf, at) {
  const first = buf[at]
  const bytes = first & 0x80 ? 1 : first & 0x40 ? 2 : 0
  if (!bytes || at + bytes + 2 > buf.length) return null
  return {
    track: bytes === 1 ? first & 0x7F : ((first & 0x3F) << 8) | buf[at + 1],
    ticks: buf.readInt16BE(at + bytes)
  }
}

function blockIn (buf, h) {
  if (h.id === SIMPLE_BLOCK) return blockHead(buf, h.dataStart)
  if (h.id !== BLOCK_GROUP) return null
  // A block's own header is enough, so the group may be longer than what was read.
  const b = ebml.headerAt(buf, h.dataStart)
  return b && b.id === BLOCK ? blockHead(buf, b.dataStart) : null
}

// Where the film's clock starts, in ticks. ffmpeg counts from the first picture or sound,
// or from a text line that comes less than a second before it.
async function firstTick (src, segment, tracks, second) {
  const type = new Map()
  for (const t of children(tracks)) {
    if (t.id === EL.TRACK_ENTRY) type.set(childValue(tracks, t, EL.TRACK_NUMBER), childValue(tracks, t, EL.TRACK_TYPE))
  }
  const media = [...type.keys()].filter((n) => type.get(n) === VIDEO || type.get(n) === AUDIO)
  const first = new Map()
  let base = 0
  let pos = segment.dataStart
  for (let n = 0; n < FIRST_ELEMENTS && media.some((t) => !first.has(t)); n++) {
    const buf = await src.read(pos, 32)
    const e = ebml.headerAt(buf, 0)
    if (!e) break
    if (e.id === TIMESTAMP) base = uintAt(buf, e.dataStart, e.size)
    const block = blockIn(buf, e)
    if (block && !first.has(block.track)) first.set(block.track, base + block.ticks)
    // Into a cluster, past everything else.
    pos += e.id === CLUSTER ? e.dataStart : e.dataStart + e.size
  }
  const at = media.filter((t) => first.has(t)).map((t) => first.get(t))
  if (!at.length) return null
  const start = Math.min(...at)
  const text = Math.min(...[...first].filter(([t]) => !media.includes(t)).map(([, tick]) => tick))
  return start - text < second ? Math.min(start, text) : start
}

async function read (src, index) {
  const header = await ebml.headerIn(src, 0)
  if (!header) return null
  const segment = await ebml.headerIn(src, header.dataStart + header.size)
  if (!segment || segment.id !== EL.SEGMENT) return null

  const found = await ebml.findElements(src, segment, src.size, [[TAGS, 'tags']])
  if (!found.cues || !found.tracks || !found.info) return null

  const info = await ebml.elementBody(src, found.info)
  if (!TRUSTED.test(text(info, WRITING_APP)) && !TRUSTED.test(text(info, MUXING_APP))) return null

  const tracks = await ebml.elementBody(src, found.tracks)
  const track = subtitleTrack(tracks, index)
  if (!track || track.number === null) return null

  const lines = places(await ebml.elementBody(src, found.cues), track.number)
  if (!lines || !lines.length || lines.length > MAX_LINES) return null
  if (found.tags) {
    const stated = statedLines(await ebml.elementBody(src, found.tags), track.uid)
    if (stated !== null && stated !== lines.length) return null
  }

  const tick = (ebml.valueIn(info, EL.TIMESTAMP_SCALE) || 1_000_000) / 1e9
  const start = await firstTick(src, segment, tracks, 1 / tick)
  if (start === null) return null

  const out = []
  let total = 0
  let cluster = null
  for (const line of lines) {
    if (cluster?.position !== line.cluster) {
      const at = segment.dataStart + line.cluster
      const head = await src.read(at, 64)
      const h = ebml.headerAt(head, 0)
      if (!h || h.id !== CLUSTER) return null
      let stamp = null
      for (let p = h.dataStart, c; (c = ebml.headerAt(head, p)); p = c.dataStart + c.size) {
        if (c.id === TIMESTAMP) { stamp = head.subarray(p, c.dataStart + c.size); break }
      }
      if (!stamp) return null
      cluster = { position: line.cluster, dataStart: at + h.dataStart, stamp }
    }
    let buf = await src.read(cluster.dataStart + line.at, 1024)
    const h = ebml.headerAt(buf, 0)
    if (!h || h.size > MAX_LINE || blockIn(buf, h)?.track !== track.number) return null
    const size = h.dataStart + h.size
    if (size > buf.length) buf = await src.read(cluster.dataStart + line.at, size)
    if (buf.length < size) return null
    total += size
    if (total > MAX_BYTES) return null
    out.push(element(CLUSTER, Buffer.concat([cluster.stamp, buf.subarray(0, size)])))
  }

  return {
    lines: out.length,
    startSec: start * tick,
    file: Buffer.concat([
      await src.read(0, header.dataStart + header.size),
      element(EL.SEGMENT, Buffer.concat([
        element(EL.INFO, info),
        element(EL.TRACKS, element(EL.TRACK_ENTRY, track.entry)),
        ...out
      ]))
    ])
  }
}

// { file, lines, startSec } for the Nth subtitle track, or null for "read it all".
async function subtitleOnly (input, index) {
  const src = await ebml.openSource(input)
  if (!src) return null
  try {
    return await read(src, index)
  } catch {
    return null
  } finally {
    await src.close?.()
  }
}

module.exports = { subtitleOnly }
