'use strict'

// WHY DID THE FILM STOP? The player reports a lost connection and a film the
// phone cannot decode through the same error event, and they need opposite
// answers: reconnect and go on, or ask the library to convert.
//
// `code` is media3's PlaybackException code, Android only: 2000-2999 is reading
// the data, 3000 and up is what was in it (parsing, decoding, sound output).
// An iPhone gives a translated sentence instead, so there the connection itself
// is the evidence: it does not answer now, or film data failed to arrive a
// moment ago.
const JUST_LOST_MS = 90000

function errorKind ({ code = null, up = true, lostMsAgo = null } = {}) {
  if (Number.isFinite(code)) {
    if (code >= 2000 && code < 3000) return 'link'
    if (code >= 3000) return 'film'
  }
  if (!up) return 'link'
  return lostMsAgo != null && lostMsAgo >= 0 && lostMsAgo < JUST_LOST_MS ? 'link' : 'film'
}

module.exports = { errorKind, JUST_LOST_MS }
