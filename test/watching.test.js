// The rules behind a film that stops, the audio list and the words of a failure.

const test = require('node:test')
const assert = require('node:assert/strict')
const { errorKind } = require('../src/playback-trouble')
const { audioRows, findTrack, serverSubtitles } = require('../shell/audio-tracks')

test('media3 says which it was: 2xxx is the connection, 3xxx and up is the film', () => {
  assert.equal(errorKind({ code: 2001, up: true }), 'link')
  assert.equal(errorKind({ code: 2004, up: true }), 'link')
  assert.equal(errorKind({ code: 3003, up: false }), 'film', 'a container it cannot read, even if the link fell over too')
  assert.equal(errorKind({ code: 4003, up: true, lostMsAgo: 1000 }), 'film', 'a chip that refused is a chip that refused')
})

test('without a code the connection itself is the evidence', () => {
  assert.equal(errorKind({ up: false }), 'link')
  assert.equal(errorKind({ up: true, lostMsAgo: 20000 }), 'link', 'it came back before anyone asked')
  assert.equal(errorKind({ up: true, lostMsAgo: 600000 }), 'film', 'ten minutes ago is another story')
  assert.equal(errorKind({ up: true }), 'film')
  assert.equal(errorKind({ code: 1000, up: false }), 'link', 'media3 says unspecified, so look at the link')
})

const EN = { id: '1', label: 'English', language: 'en' }
const FR = { id: '2', label: 'French', language: 'fr' }
const CO = { id: '3', label: 'English', language: 'en' }

test('Android: the playing track is marked, its title and channels are said, and one it cannot decode is left out', () => {
  const rows = audioRows({
    tracks: [EN, FR, CO],
    formats: [
      { id: '1', label: null, channels: 6, supported: true, selected: false },
      { id: '2', label: null, channels: 2, supported: false, selected: false },
      { id: '3', label: 'Commentary', channels: 2, supported: true, selected: true }
    ]
  })
  assert.deepEqual(rows.map((r) => [r.label, r.on]), [['English · 5.1', false], ['English · Commentary · Stereo', true]])
  assert.equal(rows[1].track, CO, 'the player gets its own object back')
})

test('iPhone: the label is already complete and the current track comes from the player', () => {
  const a = { label: 'English (Stereo)', language: 'en' }
  const b = { label: 'Deutsch (Stereo)', language: 'de' }
  assert.deepEqual(audioRows({ tracks: [a, b], current: { ...b } }).map((r) => [r.label, r.on]), [['English (Stereo)', false], ['Deutsch (Stereo)', true]])
})

test('two tracks with the same words are numbered, and a track with none is still a row', () => {
  const rows = audioRows({ tracks: [EN, CO, { id: '9', label: 'Unknown', language: null }] })
  assert.deepEqual(rows.map((r) => r.label), ['English 1', 'English 2', 'Audio'])
})

test('a choice is found again after the film was loaded anew', () => {
  assert.equal(findTrack([{ ...EN }, { ...FR }], FR).id, '2')
  assert.equal(findTrack([EN], FR), null)
  assert.equal(findTrack([EN], null), null)
})

test('WHAT THE PERSON READS IS A SENTENCE, whatever the program said', async () => {
  const { plainProblem, isNotAnswering } = await import('../src/ui/problems.js')
  for (const m of ['could not reach the host', 'host timed out', 'connection closed', 'connect timed out', 'Download failed: channel closed']) {
    assert.ok(isNotAnswering(m), m)
  }
  assert.equal(isNotAnswering('no such item'), false)
  // The app's own refusals are already sentences.
  const own = 'You chose not to play films from this library over a relay. You can change that in Settings, under Connection.'
  assert.equal(plainProblem(own), own)
  assert.equal(plainProblem('that television is not answering'), 'That television is not answering.')
  assert.equal(plainProblem('samsung q60 is not answering. Switch it on and try again.'), 'Samsung q60 is not answering. Switch it on and try again.')
  // And nothing of ours leaks through as itself.
  for (const m of ['unknown method: x.y', "TypeError: Cannot read properties of undefined (reading 'id')", 'c.foo is not a function', 'EACCES: permission denied, open /data/x', 'roku 500', '', null]) {
    assert.equal(plainProblem(m), 'Something went wrong. Try again in a moment.', String(m))
  }
})

test('a text track the player lists itself is not listed twice', () => {
  const text = { id: 'a', external: false }
  const other = { id: 'b', external: false }
  const file = { id: 'c', external: true }
  const picture = { id: 'd', external: false, burnable: true }
  assert.deepEqual(serverSubtitles([text, file], [{ id: '3' }]), [file])
  assert.deepEqual(serverSubtitles([text, file], []), [text, file], 'a converted film: the player lists none')
  assert.deepEqual(serverSubtitles([text, other, file], [{ id: '3' }]), [text, other, file], 'the player left one out')
  assert.deepEqual(serverSubtitles([text, picture], [{ id: '3' }, { id: '4' }]), [picture])
})
