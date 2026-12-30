'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

test('the service starts from the AppImage where the sandbox is blocked (Ubuntu)', { skip: process.platform !== 'linux' }, () => {
  // installer/linux/unshare says why: Node stops on the --no-sandbox the start script adds.
  const { build } = require('../desktop/package.json')
  assert.ok(build.linux.extraResources.some((r) => r.from === 'installer/linux/unshare' && r.to === '../unshare'), 'packed next to the app')
  const file = path.join(__dirname, '..', 'desktop', 'installer', 'linux', 'unshare')
  assert.ok(fs.statSync(file).mode & 0o100, 'executable')
  const run = spawnSync(file, ['-Ur', 'false'], { env: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: '1' } })
  assert.equal(run.status, 0)
})

test('the .deb sets up the sandbox helper, also without a known user', () => {
  const postinst = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'installer', 'linux', 'postinst.sh'), 'utf8')
  const at = postinst.indexOf('chmod 4755 "$INSTALL_ROOT/chrome-sandbox"')
  assert.ok(at > 0 && at < postinst.indexOf('exit 0'))
})
