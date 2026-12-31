'use strict'

// The rows of the player's audio list.
//
// `tracks` is expo-video's availableAudioTracks, the objects it wants back when
// one is chosen. `formats` is what modules/decoder-probe read off ExoPlayer:
// which one is playing, which ones this phone can decode, the channels and the
// title the file gives the track. Null on an iPhone, where `current` names the
// one playing and the label is already complete ("English (Stereo)").

function channelName (n) {
  if (n === 1) return 'Mono'
  if (n === 2) return 'Stereo'
  if (n === 6) return '5.1'
  if (n === 8) return '7.1'
  return null
}

const same = (a, b) => !!a && !!b && a.id === b.id && a.label === b.label && a.language === b.language

function audioRows ({ tracks = [], formats = null, current = null } = {}) {
  const rows = []
  for (const track of tracks || []) {
    const f = formats ? formats.find((x) => x.id === track.id) : null
    if (f && !f.supported) continue
    const name = track.label && track.label !== 'Unknown' ? track.label : null
    const label = [name, f?.label && f.label !== name ? f.label : null, channelName(f?.channels)].filter(Boolean).join(' · ')
    rows.push({ track, label: label || 'Audio', on: f ? !!f.selected : same(track, current) })
  }
  // Two tracks can carry the same words. Number those, or the list offers the
  // same choice twice.
  const total = {}
  const seen = {}
  for (const r of rows) total[r.label] = (total[r.label] || 0) + 1
  return rows.map((r) => {
    if (total[r.label] < 2) return r
    seen[r.label] = (seen[r.label] || 0) + 1
    return { ...r, label: `${r.label} ${seen[r.label]}` }
  })
}

// The same track in a freshly loaded copy of the same film: the objects are new,
// so it is found again by what it says about itself.
const findTrack = (tracks, wanted) => (tracks || []).find((t) => same(t, wanted)) || null

// The server's subtitle list without what the player lists itself. A film played as it is
// brings its own text tracks, and the player shows those at once. It leaves out a track it
// knows no language for, so nothing is dropped unless it lists at least as many.
function serverSubtitles (listed, own) {
  const inFilm = listed.filter((t) => !t.external)
  if (!inFilm.length || (own || []).length < inFilm.length) return listed
  return listed.filter((t) => t.external || t.burnable)
}

module.exports = { audioRows, findTrack, serverSubtitles }
