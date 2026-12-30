'use strict'

// The dashboard's own protections in the browser: no other site may show it in a frame,
// and it runs no script but the one it was built with. Copied from PearTune.

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

// The desktop app's ffmpeg, with its license beside it.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-ffmpeg-'))
fs.writeFileSync(path.join(DIR, 'FFMPEG-LICENSE.txt'), 'the license')
process.env.PEARCINEMA_FFMPEG = path.join(DIR, 'ffmpeg')
test.after(() => fs.rmSync(DIR, { recursive: true, force: true }))

const { startDashboard } = require('../host/ui/server')

const host = { log: () => {}, protocol: { app: 'pearcinema' }, blend: null, remote: null }

test('every answer carries the protections, and each page\'s own script is allowed', async (t) => {
  for (const password of ['', 'a-good-long-password']) {
    const dash = await startDashboard({ host, bind: '127.0.0.1', port: 0, password })
    t.after(() => dash.close())
    const base = `http://127.0.0.1:${dash.server.address().port}`
    for (const url of ['/', '/api/state', '/nothing-here']) {
      const res = await fetch(base + url)
      const csp = res.headers.get('content-security-policy')
      assert.match(csp, /frame-ancestors 'none'/, url)
      assert.match(csp, /default-src 'none'/, url)
      assert.match(csp, /media-src 'self'/, 'or no film plays')
      assert.doesNotMatch(csp.match(/script-src[^;]*/)[0], /unsafe/, url)
      assert.equal(res.headers.get('x-frame-options'), 'DENY')
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
      if (url !== '/') { await res.arrayBuffer(); continue }
      const scripts = [...(await res.text()).matchAll(/<script>([\s\S]*?)<\/script>/g)]
      assert.equal(scripts.length, 1, password ? 'the login page' : 'the dashboard')
      const hash = crypto.createHash('sha256').update(scripts[0][1]).digest('base64')
      assert.ok(csp.includes(`'sha256-${hash}'`), 'or the page stays blank')
    }
    const license = await fetch(base + '/ffmpeg-license')
    assert.equal(license.status, password ? 401 : 200, 'the license is behind the password, like the page that links to it')
    if (!password) assert.equal(await license.text(), 'the license')
  }
})
