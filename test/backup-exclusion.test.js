'use strict'

// The phone's folder stays out of every phone backup. android/ is generated here, so this
// holds the plugin against the folder the shell gives the worklet.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const B = require('../plugins/with-android-backup-exclusion')

test('Android: the folder the worklet uses is left out of the cloud backup and of the direct move', () => {
  const plugins = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8')).expo.plugins
  assert.ok(plugins.includes('./plugins/with-android-backup-exclusion'))

  const shell = fs.readFileSync(path.join(ROOT, 'app/index.tsx'), 'utf8')
  assert.ok(shell.includes(`const dataDir = docs.replace('file://', '') + '${B.DATA_FOLDER}'`))

  const exclude = `<exclude domain="file" path="${B.DATA_FOLDER}" />`
  const part = (tag) => B.DATA_EXTRACTION_RULES.match(new RegExp(`<${tag}>([\\s\\S]*)</${tag}>`))[1]
  assert.ok(part('cloud-backup').includes(exclude))
  assert.ok(part('device-transfer').includes(exclude))
  assert.ok(B.BACKUP_RULES.includes(exclude), 'Android 11 and lower')
})

test('iPhone: the folder is marked before the worklet writes in it', () => {
  const shell = fs.readFileSync(path.join(ROOT, 'app/index.tsx'), 'utf8')
  const flag = shell.indexOf('await excludeFromBackup(dataDir)')
  assert.ok(flag > 0 && flag < shell.indexOf('await worklet.start('))
})
