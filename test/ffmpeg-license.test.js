'use strict'

// What ships beside each bundled ffmpeg. The version comes out of the binary, so the source
// link cannot point at another build than the one in the package.

const test = require('node:test')
const assert = require('node:assert/strict')
const { licenseText, describe } = require('../desktop/scripts/ffmpeg-license')

const LGPL3 = '\0libavutil license: LGPL version 3 or later\0'
const LGPL2 = '\0libavutil license: LGPL version 2.1 or later\0'

test('Linux and Windows: the source is the commit the build was made from', () => {
  const next = describe('win32-x64', LGPL3 + '\0n8.1.4-7-gabcdef0123-20270131\0')
  assert.equal(next.version, 'n8.1.4-7-gabcdef0123-20270131')
  assert.equal(next.source[0], 'https://github.com/FFmpeg/FFmpeg/tree/abcdef0123')
  assert.match(next.source[2], /until=2027-01-31$/)
  assert.equal(describe('linux-x64', LGPL3 + '\0n8.1.4-20270131\0').source[0], 'https://github.com/FFmpeg/FFmpeg/tree/n8.1.4', 'a build of the release itself')

  const text = licenseText('linux-x64', LGPL3 + '\0n8.1.4-7-gabcdef0123-20270131\0')
  assert.match(text, /GNU LESSER GENERAL PUBLIC LICENSE\s+Version 3/)
  assert.match(text, /GNU GENERAL PUBLIC LICENSE\s+Version 3/, 'which the LGPL 3 builds on')
})

test('Mac: the source is the release we build, with the license that one has', () => {
  const text = licenseText('darwin-arm64', LGPL2 + '\x007.1\0')
  assert.match(text, /ffmpeg\.org\/releases\/ffmpeg-7\.1\.tar\.xz/)
  assert.match(text, /GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1/)
  assert.throws(() => describe('darwin-arm64', LGPL2 + '\x006.0\0'), /not version 7\.1/, 'an old binary under a new version')
})

test('a build we may not ship stops the packaging', () => {
  assert.throws(() => describe('linux-x64', '\0libavutil license: GPL version 3 or later\0\0n8.1.4-20270131\0'), /not an LGPL build/)
  assert.throws(() => describe('linux-x64', LGPL3), /which version/)
})
