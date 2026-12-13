'use strict'

// The merged, deduplicated library index (proposal 2026-08-16-merged-libraries,
// phase 1). Given each paired host's FULL catalog tagged with its libraryId,
// produce ONE blended, deduped index the worklet serves browse/search/sort from
// in memory. Adapted from PearTune's worklet/merge.js, which shipped and holds;
// the vocabulary is films, not tracks, and the copy pick is device-aware.
//
// Everything here is PURE (no fs, no network), because the dedup is LOSSY and
// its keying is the part that most needs exhaustive unit tests: a remake
// sharing a title must not silently collapse with the original unless it also
// shares the year, and a punctuation variant of the same film must.
//
// A merged entity keeps EVERY host copy (`copies[]`, primary first) so playback
// can fail over to another host when the primary is offline. itemId is a
// one-way hash, so the owning libraryId travels on every copy; nothing routes
// without it.

// --- normalization + dedup keys ---------------------------------------------

// Fold a title to its dedup form: lowercase, strip accents, drop a bracketed
// edition qualifier ("(Director's Cut)", "[Extended Edition]", "(Remastered)"),
// punctuation to space, drop a leading article, collapse whitespace.
function norm (s) {
  if (s == null) return ''
  let x = String(s).toLowerCase()
  x = x.normalize('NFKD').replace(/[̀-ͯ]/g, '')
  x = x.replace(/[([][^)\]]*(cut|extended|remaster|edition|version|anniversary|unrated|theatrical|imax)[^)\]]*[)\]]/gi, ' ')
  x = x.replace(/[^a-z0-9]+/g, ' ').trim()
  x = x.replace(/^(the|a|an) /, '')
  return x.replace(/\s+/g, ' ').trim()
}

// A film is its title and year. Two rips of the same film share both; a remake
// differs in year. Null years key as 0 - two undated copies of one title merge,
// which is the right default for a personal library.
function movieKey (m) {
  return [norm(m.title), Number(m.year) || 0].join('|')
}

// A show is its name. Years are NOT in the key: the folder adapter only knows a
// year when the folder name carries one, so "Dark (2017)" on one host and
// "Dark" on the other must still be one show.
function seriesKey (s) {
  return norm(s.title != null ? s.title : s.name)
}

// An episode is its show and its slot. Unnumbered episodes (a box set with no
// S01E01 in the names) fall back to their own title so they never collapse
// into one "episode null of season null".
function episodeKey (e) {
  const sk = norm(e.seriesTitle)
  const sn = e.seasonNumber
  const en = e.episodeNumber
  if (sn == null && en == null) return [sk, 't', norm(e.title)].join('|')
  return [sk, Number(sn) || 0, Number(en) || 0].join('|')
}

// --- merge primitives --------------------------------------------------------

// Group tagged entities by dedup key. Each group keeps its members in
// first-seen order and a chosen `primary` whose display fields win. better(a,
// b) returns true when a should replace b as primary; default keeps the first
// seen, i.e. the first-added host.
function groupByKey (entities, keyFn, better) {
  const byKey = new Map()
  for (const e of entities) {
    const k = keyFn(e)
    let g = byKey.get(k)
    if (!g) { g = { key: k, primary: e, copies: [e] }; byKey.set(k, g); continue }
    g.copies.push(e)
    if (better && better(e, g.primary)) g.primary = e
  }
  return byKey
}

// copies[] with the PRIMARY first, so bestCopy() and any "on 2 servers" UI
// read primary as the head and the rest as fallbacks in first-seen order.
function orderedCopies (group, copyOf) {
  const p = copyOf(group.primary)
  const rest = group.copies.filter((e) => e !== group.primary).map(copyOf)
  return [p, ...rest]
}

// A better film copy to be PRIMARY: one with a poster beats one without, then
// the larger file (a rough quality proxy). Only about which copy's display
// fields and default stream win; every copy stays reachable.
function betterItem (a, b) {
  const artA = !!a.artId
  const artB = !!b.artId
  if (artA !== artB) return artA
  return (Number(a.media?.size) || 0) > (Number(b.media?.size) || 0)
}

function itemCopy (x) {
  return {
    libraryId: x.libraryId,
    id: x.id,
    artId: x.artId || null,
    size: Number(x.media?.size) || 0,
    videoCodec: x.media?.videoCodec || null,
    container: x.media?.container || null
  }
}

function idCopy (x) {
  return { libraryId: x.libraryId, id: x.id, artId: x.artId || null }
}

// --- per-type merges ---------------------------------------------------------

// A YEAR-LESS RIP OF A DATED FILM (Tim's live find, 2026-08-17: his real
// Arrival is `Blurays/Arrival.mkv`, no year anywhere, so it keyed apart from
// a dated copy of the same film). A title-only match is allowed ONLY when:
//
//   1. exactly ONE dated group carries the title - a remake pair keeps its
//      ambiguity, and a year-less copy must never guess between Nosferatu
//      1922 and Nosferatu 2024;
//   2. BOTH runtimes are known and agree within max(90s, 3%) - runtime is
//      the fingerprint the filename lost, and it is what keeps a 20-second
//      test clip named Arrival out of the real film's entry.
//
// Mutates the group map in place, folding matching year-less groups into
// their dated sibling before the entities are emitted.
// The one runtime tolerance in this file, because two passes now ask the same
// question and they must not drift apart: 90 seconds, or 3% on a long film.
function sameLength (a, b) {
  const x = Number(a) || 0
  const y = Number(b) || 0
  if (!x || !y) return false
  return Math.abs(x - y) <= Math.max(90, 0.03 * Math.max(x, y))
}

// TWO HALVES OF ONE FILM ARE NOT TWO COPIES OF IT, and until this pass they were.
// Found on Tim's real library, 2026-08-21: `The Two Towers (ext ) - Pt 1.mkv` and
// `- Pt 2.mkv` both matched the same TMDB record, so both arrived carrying the title
// "The Lord of the Rings: The Two Towers" and the year 2002 - one key, one entry, two
// copies, and the second half unreachable behind the first. Which half played was
// whatever copy-picking chose.
//
// WHY IT ONLY BIT SOMETIMES, and why it would have got WORSE: Fellowship and Return of
// the King are split the same way but matched no record, kept their raw filenames and
// stayed two distinct titles. So the bug needed a SUCCESSFUL metadata match to appear,
// which means better metadata makes it more common, not less.
//
// THE FILENAME IS NOT AVAILABLE HERE - host paths deliberately never travel to the
// phone - so the part markers that make this obvious to a human are not in reach. What
// is in reach is the runtime, which reconcileYearless already trusts as a film's
// fingerprint: two rips of one film agree within a couple of minutes, two halves do not
// (Pt 1 is 6343s against an entry claiming 7732s).
//
// A copy with NO runtime stays with the first cluster rather than becoming an entry of
// its own: unknown is not evidence of difference, and splitting on it would turn one
// film into two on any host that does not report a duration.
//
// The extended-cut case falls out of this and is a fix rather than a side effect: a
// theatrical and an extended cut sharing a title and a year are also two different
// things, and today one of them is equally unreachable.
function splitByLength (groups) {
  for (const [key, g] of [...groups]) {
    if (g.copies.length < 2) continue

    const clusters = []
    const unknown = []
    for (const e of g.copies) {
      const own = Number(e.runtime) || 0
      if (!own) { unknown.push(e); continue }
      const home = clusters.find((c) => sameLength(c.runtime, own))
      if (home) home.members.push(e)
      else clusters.push({ runtime: own, members: [e] })
    }
    if (unknown.length) {
      if (clusters.length) clusters[0].members.push(...unknown)
      else clusters.push({ runtime: 0, members: unknown })
    }
    if (clusters.length < 2) continue

    // The cluster holding the current primary keeps the original key and its place, so
    // a shelf does not reshuffle because a second half was rescued.
    const first = clusters.findIndex((c) => c.members.includes(g.primary))
    const ordered = [clusters[first], ...clusters.filter((_, i) => i !== first)]

    groups.delete(key)
    ordered.forEach((c, i) => {
      const k = i === 0 ? key : `${key}|~${i}`
      let primary = c.members[0]
      for (const e of c.members) if (betterItem(e, primary)) primary = e
      groups.set(k, { key: k, primary, copies: c.members })
    })
  }
}

// THE HALVES THE RUNTIME SPLIT CANNOT SEE. A film cut in two is very often cut
// down the middle, so `- Pt 1` and `- Pt 2` can agree on length to the second and
// sail straight through splitByLength as one entry with the second half hidden
// behind the first - the same bug, minus the only evidence that pass has.
//
// The filename knows. A folder source reads `- Pt 1`, `CD2`, `(Part 2)` off the
// name and carries a `part`, so where two copies in one group disagree about which
// half they are, they are two films regardless of what they weigh.
//
// RUN AFTER splitByLength, NEVER BEFORE, and the order is load-bearing: a group
// already split correctly by length has one part per cluster and this is a no-op,
// whereas splitting by part first would let the length pass cut the SAME halves
// again along a host that reports no part at all, and turn two entries into three.
//
// A copy with no part stays with the first cluster, for the reason the length pass
// gives: silence is not evidence of difference, and a Jellyfin source never speaks
// here at all.
function splitByPart (groups) {
  for (const [key, g] of [...groups]) {
    if (g.copies.length < 2) continue
    const parts = new Set(g.copies.map((e) => e.part).filter((p) => p != null))
    if (parts.size < 2) continue

    const clusters = []
    const unknown = []
    for (const e of g.copies) {
      if (e.part == null) { unknown.push(e); continue }
      const home = clusters.find((c) => c.part === e.part)
      if (home) home.members.push(e)
      else clusters.push({ part: e.part, members: [e] })
    }
    if (unknown.length) {
      if (clusters.length) clusters[0].members.push(...unknown)
      else clusters.push({ part: null, members: unknown })
    }
    if (clusters.length < 2) continue

    const first = clusters.findIndex((c) => c.members.includes(g.primary))
    const ordered = [clusters[first], ...clusters.filter((_, i) => i !== first)]

    groups.delete(key)
    ordered.forEach((c, i) => {
      const k = i === 0 ? key : `${key}|#${c.part}`
      let primary = c.members[0]
      for (const e of c.members) if (betterItem(e, primary)) primary = e
      groups.set(k, { key: k, primary, copies: c.members })
    })
  }
}

function reconcileYearless (groups) {
  const byTitle = new Map()
  for (const g of groups.values()) {
    const title = g.key.slice(0, g.key.lastIndexOf('|'))
    if (!byTitle.has(title)) byTitle.set(title, [])
    byTitle.get(title).push(g)
  }
  for (const bucket of byTitle.values()) {
    const yearless = bucket.filter((g) => g.key.endsWith('|0'))
    const dated = bucket.filter((g) => !g.key.endsWith('|0'))
    if (!yearless.length || dated.length !== 1) continue
    const target = dated[0]
    for (const g of yearless) {
      if (!sameLength(g.primary.runtime, target.primary.runtime)) continue
      for (const e of g.copies) {
        target.copies.push(e)
        if (betterItem(e, target.primary)) target.primary = e
      }
      groups.delete(g.key)
    }
  }
}

function mergeMovies (movies) {
  const out = []
  const groups = groupByKey(movies, movieKey, betterItem)
  reconcileYearless(groups)
  // AFTER the fold, not before: a year-less rip is gathered into its dated sibling
  // above, and it has to face the same length question as everything else.
  splitByLength(groups)
  splitByPart(groups)
  for (const g of groups.values()) {
    const p = g.primary
    out.push({
      type: 'movie',
      id: p.id,
      key: g.key,
      libraryId: p.libraryId,
      title: p.title,
      // The KNOWN year wins the display even when a year-less copy won
      // primary - the reconcile above is what makes this reachable.
      year: p.year ?? g.copies.find((c) => c.year != null)?.year ?? null,
      // Same rule for the half: the copy that KNOWS which half it is speaks for
      // the entry, because a server source alongside a folder one knows nothing
      // about halves and would otherwise erase the label by winning primary.
      part: p.part ?? g.copies.find((c) => c.part != null)?.part ?? null,
      runtime: p.runtime ?? null,
      overview: p.overview ?? null,
      genres: p.genres || [],
      artId: p.artId || null,
      media: p.media || null,
      // The NEWEST arrival across copies, so the merged Recently Added shelf
      // reflects when a film most recently landed on ANY host.
      addedAt: Math.max(0, ...g.copies.map((c) => Number(c.addedAt) || 0)) || null,
      copies: orderedCopies(g, itemCopy)
    })
  }
  return out
}

function mergeSeries (series) {
  // The most complete copy wins primary (most episodes), a decent proxy for
  // the fuller library. Counts are recomputed from merged episodes in
  // buildIndex, because a spanning series is the UNION, not either host's max.
  const better = (a, b) => (Number(a.episodeCount) || 0) > (Number(b.episodeCount) || 0)
  const out = []
  for (const g of groupByKey(series, seriesKey, better).values()) {
    const p = g.primary
    out.push({
      type: 'series',
      id: p.id,
      key: g.key,
      libraryId: p.libraryId,
      title: p.title,
      year: p.year ?? null,
      overview: p.overview ?? null,
      genres: p.genres || [],
      artId: p.artId || null,
      seasonCount: Number(p.seasonCount) || 0,
      episodeCount: Number(p.episodeCount) || 0,
      copies: orderedCopies(g, idCopy)
    })
  }
  return out
}

function mergeEpisodes (episodes) {
  const out = []
  for (const g of groupByKey(episodes, episodeKey, betterItem).values()) {
    const p = g.primary
    out.push({
      type: 'episode',
      id: p.id,
      key: g.key,
      libraryId: p.libraryId,
      seriesId: p.seriesId,
      seasonId: p.seasonId,
      seriesTitle: p.seriesTitle ?? null,
      seriesKey: norm(p.seriesTitle),
      seasonNumber: p.seasonNumber ?? null,
      episodeNumber: p.episodeNumber ?? null,
      seasonTitle: p.seasonTitle ?? null,
      title: p.title,
      year: p.year ?? null,
      runtime: p.runtime ?? null,
      overview: p.overview ?? null,
      artId: p.artId || null,
      media: p.media || null,
      addedAt: Math.max(0, ...g.copies.map((c) => Number(c.addedAt) || 0)) || null,
      copies: orderedCopies(g, itemCopy)
    })
  }
  return out
}

// --- the index ---------------------------------------------------------------

// Build the merged index from per-host catalogs. Each catalog is
// { libraryId, movies, series, episodes } (any list may be missing). Series
// counts are recomputed from the DEDUPED episode set so a show spanning two
// hosts reports the union - season 1 on the Umbrel plus season 2 on the Mac is
// two seasons, which neither host alone would say.
function buildIndex (catalogs) {
  const list = Array.isArray(catalogs) ? catalogs : []
  const tag = (arr, libraryId) => (Array.isArray(arr) ? arr : []).map((x) => ({ ...x, libraryId }))
  const collect = (field) => list.flatMap((c) => tag(c && c[field], c && c.libraryId))

  const movies = mergeMovies(collect('movies'))
  const series = mergeSeries(collect('series'))
  const episodes = mergeEpisodes(collect('episodes'))

  const bySeries = new Map()
  for (const e of episodes) {
    let s = bySeries.get(e.seriesKey)
    if (!s) { s = { seasons: new Set(), episodes: 0 }; bySeries.set(e.seriesKey, s) }
    s.seasons.add(e.seasonNumber == null ? `t:${e.seasonTitle || ''}` : e.seasonNumber)
    s.episodes++
  }
  for (const s of series) {
    const agg = bySeries.get(s.key)
    if (agg) {
      s.seasonCount = agg.seasons.size
      s.episodeCount = agg.episodes
    }
  }

  return { movies, series, episodes }
}

// --- the merged tree ---------------------------------------------------------

// Synthetic season ids for the merged tree: a season that spans hosts has no
// single real id, so the merged view mints one the list handler can parse
// back. Kept ugly-prefixed so a real host id can never collide.
function mergedSeasonId (seriesKeyStr, seasonNumber, seasonTitle) {
  const slot = seasonNumber == null ? `t:${seasonTitle || ''}` : String(seasonNumber)
  return `_m|${seriesKeyStr}|${slot}`
}

function parseMergedSeasonId (id) {
  const s = String(id || '')
  if (!s.startsWith('_m|')) return null
  const rest = s.slice(3)
  const cut = rest.lastIndexOf('|')
  if (cut < 0) return null
  const seriesKeyStr = rest.slice(0, cut)
  const slot = rest.slice(cut + 1)
  if (slot.startsWith('t:')) return { seriesKey: seriesKeyStr, seasonNumber: null, seasonTitle: slot.slice(2) || null }
  return { seriesKey: seriesKeyStr, seasonNumber: Number(slot), seasonTitle: null }
}

// The season rows for one merged series, derived from the deduped episodes -
// the union across hosts, ordered specials-first-numerically then titled sets.
function seasonsFor (index, seriesKeyStr, libraryId = null) {
  const eps = filterByLibrary(index.episodes, libraryId).filter((e) => e.seriesKey === seriesKeyStr)
  const groups = new Map()
  for (const e of eps) {
    const slot = e.seasonNumber == null ? `t:${e.seasonTitle || ''}` : e.seasonNumber
    let g = groups.get(slot)
    if (!g) {
      g = {
        type: 'season',
        id: mergedSeasonId(seriesKeyStr, e.seasonNumber, e.seasonTitle),
        seriesId: e.seriesId,
        seriesTitle: e.seriesTitle,
        number: e.seasonNumber ?? null,
        title: e.seasonNumber == null
          ? (e.seasonTitle || 'Season')
          : (e.seasonNumber === 0 ? 'Specials' : `Season ${e.seasonNumber}`),
        artId: e.artId || null,
        episodeCount: 0
      }
      groups.set(slot, g)
    }
    g.episodeCount++
    if (!g.artId && e.artId) g.artId = e.artId
  }
  return [...groups.values()].sort((a, b) => {
    const an = a.number ?? Infinity
    const bn = b.number ?? Infinity
    if (an !== bn) return an - bn
    return String(a.title).localeCompare(String(b.title))
  })
}

// The episodes of one merged season, in airing order across hosts.
function episodesFor (index, seriesKeyStr, seasonNumber, seasonTitle, libraryId = null) {
  return filterByLibrary(index.episodes, libraryId)
    .filter((e) => e.seriesKey === seriesKeyStr &&
      (seasonNumber == null
        ? e.seasonNumber == null && (e.seasonTitle || '') === (seasonTitle || '')
        : e.seasonNumber === seasonNumber))
    .sort((a, b) => (Number(a.episodeNumber) || 0) - (Number(b.episodeNumber) || 0) ||
      String(a.title).localeCompare(String(b.title)))
}

// Every episode of a merged series in watch order - the sibling walk's
// universe. Seasons interleave across hosts (the spanning-series wrinkle);
// unnumbered sets sort after numbered seasons, alphabetically within.
function seriesRun (index, seriesKeyStr, libraryId = null) {
  const eps = filterByLibrary(index.episodes, libraryId).filter((e) => e.seriesKey === seriesKeyStr)
  return eps.sort((a, b) => {
    const an = a.seasonNumber ?? Infinity
    const bn = b.seasonNumber ?? Infinity
    if (an !== bn) return an - bn
    const at = a.seasonNumber == null ? String(a.seasonTitle || '') : ''
    const bt = b.seasonNumber == null ? String(b.seasonTitle || '') : ''
    if (at !== bt) return at.localeCompare(bt)
    return (Number(a.episodeNumber) || 0) - (Number(b.episodeNumber) || 0) ||
      String(a.title).localeCompare(String(b.title))
  })
}

// --- serve helpers -----------------------------------------------------------

// Sort merged items by a field (new array). Text sorts by normalized form so
// "The Lion King" and "Lion King" order together.
function sortItems (items, key, order = 'asc') {
  const dir = order === 'desc' ? -1 : 1
  const val = (x) => {
    switch (key) {
      case 'year': return Number(x.year) || 0
      case 'added': return Number(x.addedAt) || 0
      case 'runtime': return Number(x.runtime) || 0
      case 'title':
      case 'name':
      default: return norm(x.title != null ? x.title : x.name)
    }
  }
  return [...(items || [])].sort((a, b) => {
    const av = val(a)
    const bv = val(b)
    return av < bv ? -dir : av > bv ? dir : 0
  })
}

// Narrow the merged list to items with a copy on `libraryId`. '_all'/falsy is
// the whole blend. This is why the per-host view is free: it is the merged
// index filtered.
// THE CHIP, applied. `null` and `_all` mean the blend, and everything else narrows
// to the entries one library actually holds.
//
// EVERY LIST THE CHIP IS SET OVER HAS TO USE THIS, and for a while three did not:
// a show's seasons, its episodes and search went to the whole index (found walking
// the app as a guest, 2026-08-22). Filtered to a friend's library, their show grew
// two seasons off somebody else's host and a search returned hundreds of episodes
// that library has never heard of - under their name, which is what made it read as
// a fact about their collection rather than a bug.
function filterByLibrary (items, libraryId) {
  if (!libraryId || libraryId === '_all') return items || []
  return (items || []).filter(
    (x) => (Array.isArray(x.copies) && x.copies.some((c) => c.libraryId === libraryId)) || x.libraryId === libraryId
  )
}

// Search the merged index: normalized substring match, title-prefix hits
// first, then shows by name, both alphabetical inside their band.
function searchIndex (index, q, limit = 60, libraryId = null) {
  const needle = norm(q)
  if (!needle) return { movies: [], series: [], episodes: [] }
  const score = (title) => {
    const t = norm(title)
    if (!t.includes(needle)) return -1
    return t.startsWith(needle) ? 0 : 1
  }
  const pick = (arr, titleOf) => arr
    .map((x) => ({ x, s: score(titleOf(x)) }))
    .filter((r) => r.s >= 0)
    .sort((a, b) => a.s - b.s || norm(titleOf(a.x)).localeCompare(norm(titleOf(b.x))))
    .slice(0, limit)
    .map((r) => r.x)
  return {
    movies: pick(filterByLibrary(index.movies, libraryId), (m) => m.title),
    series: pick(filterByLibrary(index.series, libraryId), (s) => s.title),
    episodes: pick(filterByLibrary(index.episodes, libraryId), (e) => `${e.seriesTitle || ''} ${e.title}`)
  }
}

// THE CONTINUE SHELF, folded the way every other list is.
//
// Each host answers with its OWN rows, so the same film half-watched on two libraries
// arrived as two cards - Tim's shelf carried "Josee, the Tiger and the Fish" and
// "Josee The Tiger And The Fish" as separate entries, which is the merge working
// everywhere except here (found walking the app as a guest, 2026-08-22). And the chip
// was ignored, so a friend's library showed four films of mine and none of theirs.
//
// Both are one operation: map each row onto the merged entry that owns its id, keep
// the freshest position per entry, and hand back the MERGED item so the card opens the
// same thing the grid would.
//
// A row whose id the index does not know - an index still building, a film removed
// since - keeps its own identity rather than vanishing. A shelf that silently drops a
// place somebody had is worse than one that shows it twice.
function collapseResume (rows, index = null, libraryId = null) {
  const owner = new Map()
  for (const list of [index?.movies, index?.episodes]) {
    for (const entry of list || []) {
      for (const c of entry.copies || []) owner.set(c.id, entry)
    }
  }

  const byKey = new Map()
  for (const r of filterByLibrary(rows || [], libraryId)) {
    if (!r) continue
    const entry = owner.get(r.id) || null
    const key = entry ? entry.key : `${r.libraryId || ''}|${r.id}`
    const at = Number(r.resume?.playedAt) || 0
    const held = byKey.get(key)
    if (held && (Number(held.row.resume?.playedAt) || 0) >= at) continue
    byKey.set(key, { row: r, entry })
  }

  return [...byKey.values()]
    .map(({ row, entry }) => (entry ? { ...entry, resume: row.resume } : row))
    .sort((a, b) => (Number(b.resume?.playedAt) || 0) - (Number(a.resume?.playedAt) || 0))
}

// --- requests across a blended library (phase 2) -----------------------------
//
// In merged mode a request is filed with EVERY connected host - none of them
// has the film, so any of their owners might add it. Each host keeps its own
// row, so the requester's list would show the same ask twice with different
// statuses. Collapse to ONE row per ask carrying the BEST status - if any host
// added it, the film is coming - plus which libraries it went to. The OWNER's
// queue folds the same rows the opposite way (`pendingWins`): that view is a
// to-do list, and an ask still pending on ANY library you own is still work.
// Straight from PearTune's shipped shape; the key drops artist because a film
// request is its kind and its name.
const REQUEST_STATUS_RANK = { added: 3, pending: 2, declined: 1 }
const REQUEST_STATUS_RANK_PENDING_FIRST = { pending: 3, added: 2, declined: 1 }

function collapseRequests (rows, { pendingWins = false } = {}) {
  const rank = pendingWins ? REQUEST_STATUS_RANK_PENDING_FIRST : REQUEST_STATUS_RANK
  const byKey = new Map()
  for (const r of rows || []) {
    if (!r) continue
    const key = `${r.kind}|${norm(r.name)}`
    let g = byKey.get(key)
    // `refs` carries every per-host (libraryId, id, status) this ask lives on,
    // so REMOVE can delete it everywhere and RESOLVE can fan out to just the
    // ones still pending.
    if (!g) { g = { ...r, libraries: [], refs: [], _rank: 0 }; byKey.set(key, g) }
    const n = rank[r.status] || 0
    if (n > g._rank) { g._rank = n; g.status = r.status; g.resolvedAt = r.resolvedAt || null }
    if (r.libraryName && !g.libraries.includes(r.libraryName)) g.libraries.push(r.libraryName)
    if (r.libraryId && r.id) g.refs.push({ libraryId: r.libraryId, id: r.id, status: r.status })
    g.createdAt = Math.max(g.createdAt || 0, r.createdAt || 0)
    g.count = Math.max(g.count || 1, r.count || 1)
  }
  return [...byKey.values()]
    .map(({ _rank, ...r }) => r)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
}

// The inverse of the collapse: which per-host copies an action should reach.
// Resolve targets only the ones still pending - an "added" fan-out must never
// rewrite a copy another owner already declined. A row with no refs (an old
// shape, or a single-host read) falls back to its own id.
function requestTargets ({ refs, id, libraryId } = {}, { pendingOnly = true, fallbackLibraryId = null } = {}) {
  if (Array.isArray(refs) && refs.length) {
    return refs
      .filter((r) => r && r.libraryId && r.id && (!pendingOnly || !r.status || r.status === 'pending'))
      .map((r) => ({ libraryId: r.libraryId, id: r.id }))
  }
  const lib = libraryId || fallbackLibraryId
  return id && lib ? [{ libraryId: lib, id }] : []
}

// WHICH COPIES OF AN ASK ARE STALE, given the collapsed list a requester sees.
//
// An ask is filed with every reachable host, and only the host that ANSWERS writes
// anything down. Hosts do not talk to each other, so the requesting device is the
// only party holding every copy - which it does, as `refs`. These are the copies it
// should close (proposal 2026-08-22-the-requester-closes-the-ask).
//
// TWO RULES, both narrowing:
//
//   - ONLY `added` TRAVELS. A decline is one owner's answer about their own
//     library; another owner may still want to add the film, so a declined ask is
//     left pending everywhere else. requestTargets applies the same rule from the
//     other end, refusing to rewrite a copy somebody already declined.
//   - REFS ONLY, and at least two of them. One ref is a single-host ask with
//     nothing to reconcile, and requestTargets' fallback would otherwise hand back
//     the very copy that just answered.
function answeredElsewhere (items) {
  const out = []
  for (const it of items || []) {
    if (it?.status !== 'added') continue
    if (!Array.isArray(it.refs) || it.refs.length < 2) continue
    for (const t of requestTargets(it, { pendingOnly: true })) out.push(t)
  }
  return out
}

// --- the copy pick -----------------------------------------------------------

// The best copy to STREAM, device-aware (proposal §5). `connected` is a Set of
// reachable libraryIds; omit to take the primary. `prefer` is the person's
// filter chip and outranks everything reachable - PearTune learned that
// filtering must scope where the bytes come from, not just what you see.
// `rank` is an optional callback (copy) => number, higher is better, supplied
// by the caller who knows this device's declared codecs and refusals - a copy
// that direct-plays here outranks one that needs the host's engine.
function bestCopy (entity, connected, prefer, rank) {
  if (!entity) return null
  const copies = Array.isArray(entity.copies) && entity.copies.length
    ? entity.copies
    : (entity.libraryId ? [{ libraryId: entity.libraryId, id: entity.id, artId: entity.artId }] : [])
  if (!copies.length) return null
  if (!connected) return copies[0]
  if (prefer) {
    const p = copies.find((c) => c.libraryId === prefer && connected.has(c.libraryId))
    if (p) return p
  }
  const reachable = copies.filter((c) => connected.has(c.libraryId))
  if (!reachable.length) return copies[0]
  if (!rank) return reachable[0]
  // Stable: equal ranks keep first-seen (primary-first) order.
  return reachable
    .map((c, i) => ({ c, i, r: Number(rank(c)) || 0 }))
    .sort((a, b) => b.r - a.r || a.i - b.i)[0].c
}

module.exports = {
  norm,
  movieKey,
  seriesKey,
  episodeKey,
  mergeMovies,
  mergeSeries,
  mergeEpisodes,
  buildIndex,
  mergedSeasonId,
  parseMergedSeasonId,
  seasonsFor,
  episodesFor,
  seriesRun,
  sortItems,
  filterByLibrary,
  searchIndex,
  bestCopy,
  collapseRequests,
  requestTargets,
  answeredElsewhere,
  collapseResume
}
