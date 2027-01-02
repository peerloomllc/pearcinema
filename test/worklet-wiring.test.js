// THE WORKLET'S WIRING, pinned at the source.
//
// `src/bare.js` is a top-level script with side effects and `Bare` globals: it cannot
// be required outside the Bare runtime, so nothing in it can be called from a test.
// Every rule worth testing therefore lives beside it - `merge.js`, `capabilities.js`,
// `relay.js` - and what is left here is the WIRING: which rule is called where.
//
// That is exactly where two of this repo's bugs have been. The library chip was never
// wrong, it was three lists that were never given it; the person's name was never
// wrong, it was sent to one library out of five. Both read as logic bugs and were
// neither. So these assertions are deliberately about CALL SITES, and each one names
// the failure it would have caught.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'bare.js'), 'utf8')

// The body of one method on the worklet's table, from its key to the next one.
function method (name) {
  const at = src.indexOf(`'${name}':`)
  assert.ok(at > 0, `${name} is gone from the worklet's method table`)
  const rest = src.slice(at + name.length)
  const end = rest.search(/\n {2}'[a-z][a-zA-Z.]*':/)
  return rest.slice(0, end === -1 ? 2000 : end)
}

test('YOUR NAME REACHES EVERY LIBRARY, not just the active one', () => {
  // A friend paired with somebody else's library arrived as `label: "device"` with no
  // claimed name, so the owner could not tell who they had let in (2026-08-22).
  const body = method('identity.set')
  assert.match(body, /writeSettings\(/, 'the name is kept locally, or a later pairing has nothing to introduce')
  assert.match(body, /hostsState\.hosts\.map/, 'and it is offered to every paired library')
})

test('AND A LIBRARY PAIRED LATER IS TOLD TOO', () => {
  const body = method('pair')
  assert.match(body, /readSettings\(\)\.identity/, 'pairing reads the name this device already goes by')
  assert.match(body, /identity\.set/, 'and introduces itself with it')

  // WITH A FALLBACK, because otherwise this shipped and changed nothing: the name
  // lives on each HOST, so a phone that has never edited its own has nothing to
  // introduce, and every phone in the field is in that state. Caught by pairing a
  // guest on the TCL minutes after building it - the friend's library still filed it
  // as "device".
  assert.match(body, /borrowIdentity\(\)/, 'a phone with no name of its own asks a library that knows')
  assert.match(src, /async function borrowIdentity/, 'and the helper is real')
  assert.match(method('identity.get'), /writeSettings\(/, 'and identity.get caches it, so the ask happens once')
})

test('the Continue shelf is folded and scoped, rather than concatenated', () => {
  // One film half-watched on two libraries used to be two cards, and the chip was
  // ignored entirely.
  const body = method('resume.list')
  assert.match(body, /merge\.collapseResume\(rows, mergedIndex, libraryFilter\(\)\)/)
  assert.match(body, /libraryId: h\.libraryId/, 'rows carry the library that answered, or nothing can be folded')
})

test('A RE-PAIR CLEARS A REVOKE, or the phone refuses a library that just took it back', () => {
  // connectedLib throws for a revoked library BEFORE it dials, so nothing that happens on
  // a connection can ever clear the verdict - the dial does not happen. Pairing is the
  // way back in, so pairing is what has to clear it. Without this a phone that was once
  // revoked pairs again, is granted by the host, and still tells itself the library is
  // not shared with it (found on the Simulator against a real host, 2026-08-27).
  const pair = src.slice(src.indexOf("'pair': async"), src.indexOf("'hosts.setActive'"))
  assert.match(pair, /clearRevoked\(paired\.libraryId\)/,
    'pair must clear any revoke standing against the library it just joined')
  // The CALL, not the word: the comment above it names connectedLib too.
  assert.ok(
    pair.indexOf('clearRevoked(paired.libraryId)') < pair.indexOf('connectedLib(paired.libraryId)'),
    'and clear it BEFORE the identity introduction, which goes through connectedLib and would throw'
  )
})

test('THE REVOKE GATE SITS IN FRONT OF THE CACHE, not behind it', () => {
  // A cached film is served off disk with no host in the path, which is the point of a
  // cache and exactly wrong for a library that has said no. Both seams matter: the shim
  // route (what the player asks for) and stream.url (what the app asks for).
  const extra = src.slice(src.indexOf('extra: async (req, res)'), src.indexOf('itemMeta:'))
  assert.match(extra, /revoke\.blocked\(/, 'the shim must refuse a revoked library its bytes')

  const stream = src.slice(src.indexOf("'stream.url': async"), src.indexOf("'art.base'"))
  const gate = stream.indexOf('revokedLibs.has(owner)')
  const cacheHit = stream.indexOf('cache.has(String(itemId))')
  assert.ok(gate > 0, 'stream.url must refuse a revoked library')
  assert.ok(gate < cacheHit, 'and refuse it BEFORE answering from the cache')
})

test('A SILENT FILM IS RETRIED WITHOUT ITS SOUND CODEC, and the whole session describes the device that way', () => {
  // Field report 2026-08-29: an x265 MKV on Android, picture and no sound. ExoPlayer
  // raises no error for a soundtrack it cannot decode, so the shell's player:silent is
  // the signal and stream.url takes deviceRefusedAudio the way it took the video one.
  const body = method('stream.url')
  assert.match(body, /deviceRefusedAudio = false/, 'stream.url takes the audio refusal')
  assert.match(body, /refusedAudio\.set\(itemId, badAudio\)/, 'and remembers the codec per item')
  assert.match(body, /!deviceRefusedAudio && !burnSubtitleId && cache\.has/, 'a downloaded copy does not swallow the retry')
  assert.match(body, /wantsPlaylist\(verdict\?\.mode, PLATFORM, audioVerdict\)/, 'the transport sees the audio verdict')
  assert.match(body, /audioVerdict === undefined/, 'and an older host that sends none has it inferred')
  assert.match(body, /caps\.soundRebuilt\(item\?\.media, sending\)/, 'from the file and this device, by the host\'s own rule')
  const at = src.indexOf('function capsFor (itemId)')
  assert.ok(at > 0)
  const capsFor = src.slice(at, at + 900)
  assert.match(capsFor, /refusedAudio\.get\(itemId\)/, 'the playlist and segment calls describe the device the same way')
  assert.match(capsFor, /caps\.withoutAudio\(/)
})

test('A REFUSED H.264 FILE DOES NOT PENALIZE EVERY H.264 COPY IN THE MERGED LIBRARY', () => {
  const at = src.indexOf('function copyRank ()')
  assert.ok(at > 0)
  const body = src.slice(at, at + 400)
  assert.match(body, /codec !== 'h264' && \[\.\.\.refusedVideo\.values\(\)\]\.includes\(codec\)/)
})

test('THE PICKER LEARNS WHICH ROKU IS WAITING ON ITS CHANNEL, from every library', () => {
  const body = method('cast.list')
  assert.match(body, /needsChannel: \[\]/, 'the merged answer has the list')
  assert.match(body, /out\.needsChannel\.push\(\{ \.\.\.n, libraryId: h\.libraryId/, 'each Roku is named with the library that found it')
})

test('A NARROWED PERSON GETS A FRESH CATALOGUE, not the one built before the narrowing', () => {
  // Found on the TCL against the real Umbrel library, 2026-08-30: the host narrowed the
  // live connection and refused every hidden film, but the phone's merged index had been
  // built before it, so the grid went on drawing 240 films that could no longer open.
  const at = src.indexOf('c.onPush = (m) => {')
  assert.ok(at > 0, 'the push handler is still there')
  const body = src.slice(at, at + 1800)
  assert.match(body, /grant:changed/, 'a grant change is noticed')
  assert.match(body, /buildSoon\('grant', libraryId\)/, 'and rebuilds that library\'s catalogue')
})

test('A LIBRARY COMING BACK REBUILDS THE CATALOGUE, because it may have narrowed us', () => {
  // TCL against the real Umbrel library, 2026-08-30: pairing through a window that named
  // one folder left the grid drawing the previous narrowing's films until something forced
  // a rebuild. Unreachable throughout - the host refused each one - but a list that lies
  // is its own bug.
  const at = src.indexOf("emit('host:connected'")
  assert.ok(at > 0)
  const body = src.slice(at, at + 1200)
  assert.match(body, /buildSoon\('host-online'\)/, 'a host we have never heard from still rebuilds')
  assert.match(body, /buildSoon\('host-reconnect', libraryId\)/, 'and so does one we have')
})

test('A CHANGE IN ONE LIBRARY RE-READS ONE LIBRARY, not all of them', () => {
  // Measured on the TCL against three hosts and 2,742 episodes (2026-08-30): adding a
  // folder to somebody took 10 to 16 seconds to reach the phone, because a grant change
  // re-drained every library's whole catalogue. The push says which library changed.
  assert.match(src, /let lastCatalogs = new Map\(\)/, 'each library\'s last catalogue is kept')
  assert.match(src, /async function buildMerged \(reason, only = null\)/)
  assert.match(src, /buildSoon\('grant', libraryId\)/, 'a grant change names its library')
  assert.match(src, /buildSoon\('host-reconnect', libraryId\)/, 'and so does a reconnect')
  // Two different libraries inside one debounce window fall back to reading everything.
  const at = src.indexOf('function buildSoon (reason, only = null)')
  const body = src.slice(at, at + 600)
  assert.match(body, /buildOnly = buildOnly === only \? only : null/)
  // And the timer is cleared when it fires, or a spent id reads as "a build is pending"
  // and every later change re-reads everything (seen on the TCL, 2026-08-30).
  assert.match(body, /buildTimer = null/)
  // A library that goes away must not be served from the cache.
  assert.match(src, /lastCatalogs\.delete\(libraryId\)/)
})

test('NO PATH INTO A DOWNLOAD SKIPS THE GUEST RULE', () => {
  const at = src.indexOf('async function startDownload (itemId)')
  const body = src.slice(at, src.indexOf('\nasync function', at + 10))
  // A film watched to the end is already on the phone, so keeping it is only a pin.
  const pin = body.indexOf('cache.setPinned(itemId, true)')
  const kept = body.indexOf('await refuseGuest(await clientForId(itemId))')
  assert.ok(kept > 0 && kept < pin, 'asked before a cached film is kept')
  const fetched = body.indexOf('await refuseGuest(c)')
  assert.ok(fetched > pin && fetched < body.indexOf('media.decide'), 'and before a new one is fetched')
})

test('A STOPPED FILM IS EXPLAINED BY THE CONNECTION IT CAME OVER', () => {
  const body = method('stream.check')
  assert.match(body, /cache\.has\(id\)/, 'a film kept on the phone has no connection to blame')
  assert.match(body, /linkAlive\(streamLib\)/, 'the library that was serving it is asked, not the active one')
  assert.match(method('stream.url'), /streamLib = libraryForId\(itemId\)/)
  // A phone that lost its wifi keeps a connection that looks open. Left alone, every
  // reconnect would wait on it.
  const at = src.indexOf('async function linkAlive')
  assert.match(src.slice(at, at + 900), /c\.close\(\)/)
  // An iPhone gives no error code, so each way film data can fail to arrive is noted.
  assert.ok((src.match(/dataLostAt = Date\.now\(\)/g) || []).length >= 5)
})

test('A REMOVED LIBRARY IS GONE, from the shelf, the disk and the next start', () => {
  const body = method('hosts.remove')
  assert.match(body, /cache\.removeLibrary\(leaving\.libraryId\)/, 'its downloads')
  assert.match(body, /delete dlMeta\[id\]/, 'and their titles')
  assert.match(body, /emit\('download:removed'/, 'and the page hears it')
  assert.match(body, /libraryFilter\(\) === leaving\.libraryId/, 'a shelf narrowed to it is widened')
  assert.match(body, /setRelayConsent\(leaving\.libraryId, 'ask'\)/)
  const kept = body.indexOf('saveCatalogs(rest)')
  assert.ok(kept > 0 && kept < body.indexOf("buildSoon('removed')"), 'the kept list is written before the rebuild, which has to reach every other library')
  assert.match(src, /JSON\.parse\(fs\.readFileSync\(CATALOGS_FILE, 'utf8'\)\)\.filter\(\(c\) => hostRow\(c\.libraryId\)\)/, 'and a start only reads libraries this phone has')
})
