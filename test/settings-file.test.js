'use strict'

// library.json holds the film database key: only the account that runs the host may read it.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { PearCinemaHost } = require('../host/server')

const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8)

test('the settings file is private, also one an earlier version wrote', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-settings-'))
  const file = path.join(dir, 'library.json')

  fs.writeFileSync(file, JSON.stringify({ name: 'Old', tmdb: { key: 'k', enabled: true } }))
  fs.chmodSync(file, 0o644)
  const host = new PearCinemaHost({ dataDir: dir })
  t.after(async () => { await host.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  assert.equal(mode(file), '600', 'corrected at the start')
  assert.equal(host.libraryName, 'Old')
  assert.deepEqual(host.metadataSettings(), { enabled: true, hasKey: true })

  fs.unlinkSync(file)
  host.saveMetadata({ key: 'k2', enabled: true })
  assert.equal(mode(file), '600', 'and a new one')
})

test('a system that cannot change the file still starts the host', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-settings-'))
  fs.writeFileSync(path.join(dir, 'library.json'), '{"name":"Kept"}')
  t.mock.method(fs, 'chmodSync', () => { throw Object.assign(new Error('no'), { code: 'EPERM' }) })
  const host = new PearCinemaHost({ dataDir: dir })
  t.after(async () => { await host.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  assert.equal(host.libraryName, 'Kept')
})
