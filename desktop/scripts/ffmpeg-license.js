// The license file that ships beside each bundled ffmpeg: which build it is, where its
// source is and the license text.
//
// Version and license are read out of the binary itself, so the source link belongs to the
// build in this package also after fetch-ffmpeg.sh has brought a newer one. Read rather
// than run, because one computer packs for all systems.

const fs = require('fs')
const path = require('path')

const LICENSE_FILE = 'FFMPEG-LICENSE.txt'
const TEXTS = path.join(__dirname, '..', 'licenses')
// Version 3 of the LGPL is a set of additions to the GPL, so it comes with both.
const LICENSE_TEXTS = { 2.1: ['LGPL-2.1.txt'], 3: ['LGPL-3.0.txt', 'GPL-3.0.txt'] }

// The Mac binaries come from a release we build ourselves (build-ffmpeg-mac.sh).
function macVersion () {
  const script = fs.readFileSync(path.join(__dirname, 'build-ffmpeg-mac.sh'), 'utf8')
  return script.match(/^FF_VER="([\d.]+)"$/m)[1]
}

function describe (platform, binary) {
  const license = binary.match(/libavutil license: LGPL version (3|2\.1) or later\0/)?.[1]
  if (!license) throw new Error(`the ffmpeg for ${platform} is not an LGPL build`)

  if (platform.startsWith('darwin-')) {
    const version = macVersion()
    if (!binary.includes(`\0${version}\0`)) throw new Error(`the ffmpeg for ${platform} is not version ${version}, which build-ffmpeg-mac.sh names`)
    return { version, license, source: [`https://ffmpeg.org/releases/ffmpeg-${version}.tar.xz`] }
  }

  // BtbN's builds: n8.1.2-50-g1a748fe2cd-20260829 is 50 commits after 8.1.2, built that day.
  const m = binary.match(/\0(n[\d.]+)(?:-\d+-g([0-9a-f]+))?-(\d{4})(\d\d)(\d\d)\0/)
  if (!m) throw new Error(`cannot tell which version the ffmpeg for ${platform} is`)
  return {
    version: m[0].replaceAll('\0', ''),
    license,
    source: [
      `https://github.com/FFmpeg/FFmpeg/tree/${m[2] || m[1]}`,
      'The other libraries inside it, with their sources, are in the build scripts of that day:',
      `https://github.com/BtbN/FFmpeg-Builds/commits/master/?until=${m[3]}-${m[4]}-${m[5]}`
    ]
  }
}

function licenseText (platform, binary) {
  const { version, license, source } = describe(platform, binary)
  return [
    'PearCinema uses FFmpeg to read and convert films. FFmpeg is free software under the',
    `GNU Lesser General Public License, version ${license} or later. The programs ffmpeg and ffprobe`,
    'in this folder are separate from PearCinema, and you may replace them with your own.',
    '',
    `Version: ${version}`,
    'Source:',
    ...source,
    '',
    ...LICENSE_TEXTS[license].flatMap((f) => ['-'.repeat(80), '', fs.readFileSync(path.join(TEXTS, f), 'utf8')])
  ].join('\n')
}

// Throws when the binary is not one we may ship, so the package is not built.
function writeLicense (dir, platform) {
  const exe = path.join(dir, platform.startsWith('win32-') ? 'ffmpeg.exe' : 'ffmpeg')
  fs.writeFileSync(path.join(dir, LICENSE_FILE), licenseText(platform, fs.readFileSync(exe, 'latin1')))
}

module.exports = { writeLicense, licenseText, describe, LICENSE_FILE }
