// The film server keeps running when a drive, a disk or a slow reader lets it down.

process.env.PEARCINEMA_TRANSCODE = 'off'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { Readable } = require('stream')

const { startDashboard } = require('../host/ui/server')
const { RemoteDownloads } = require('../host/remote-downloads')

const until = async (what, ms = 5000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await what()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('waited too long')
}

const film = (size) => ({ id: 'x', type: 'movie', title: 'Nosferatu', media: { size, container: 'mp4', videoCodec: 'h264', audioCodec: 'aac' } })

async function dashboard (t, host) {
  const d = await startDashboard({
    host: { protocol: { app: 'pearcinema' }, libraryId: 'l', grants: {}, adapter: {}, ...host },
    bind: '127.0.0.1',
    port: 0
  })
  t.after(() => d.close())
  return d.port
}

// --- a drive that fails while it is being read --------------------------------

test('a read error ends that one response and nothing else', async (t) => {
  // Some bytes, then the error an unplugged drive gives.
  const failing = () => {
    let n = 0
    return new Readable({
      read () {
        if (n++ < 3) return this.push(Buffer.alloc(1000))
        this.destroy(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }))
      }
    })
  }
  const state = { size: 5e6 }
  const port = await dashboard(t, {
    adapter: { get: async () => film(state.size), art: async () => failing() },
    openStream: async () => failing()
  })
  const cutShort = (p) => new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      res.on('error', () => {})
      res.on('close', () => resolve(!res.complete))
      res.resume()
    }).on('error', () => resolve(true))
  })

  assert.equal(await cutShort('/api/art?id=x'), true, 'a poster')
  assert.equal(await cutShort('/api/stream?id=x'), true, 'a film')
  state.size = null
  assert.equal(await cutShort('/api/stream?id=x'), true, 'a film of unknown size')
})

// --- a friend's film, faster than it is watched --------------------------------

// A friend with `size` bytes on hand, where every byte says where it belongs.
function friend (size) {
  const asked = []
  const at = (i) => i % 251
  const pattern = Buffer.from(Uint8Array.from({ length: 65536 + 251 }, (_, i) => at(i)))
  const f = {
    asked,
    at,
    sent: 0,
    client: {
      streamTo ({ offset, length }, onchunk) {
        asked.push({ offset, length })
        let cancelled = false
        const p = (async () => {
          for (let off = offset; off < offset + length && !cancelled; off += 65536) {
            const n = Math.min(65536, offset + length - off)
            onchunk(pattern.subarray(off % 251, off % 251 + n))
            f.sent += n
            if (off / 65536 % 16 < 1) await new Promise((resolve) => setImmediate(resolve))
          }
          return { cancelled }
        })()
        p.cancel = () => { cancelled = true }
        return p
      }
    }
  }
  return f
}

const remoteHost = (size, client) => ({
  remote: { state: { hosts: [] }, row: () => ({}), call: async () => film(size), connected: async () => client }
})

test('a friend is not asked for more of a film than the browser has taken', async (t) => {
  const size = 40 * 1024 * 1024
  const f = friend(size)
  const port = await dashboard(t, remoteHost(size, f.client))

  const res = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/remote/abc/api/stream?id=x' }, resolve).on('error', reject)
  })
  // Not reading: a paused player that has buffered enough.
  await until(() => f.asked.length > 0)
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.ok(f.sent <= 16 * 1024 * 1024, `${f.sent} bytes held while nobody was reading`)

  let got = 0
  let wrong = 0
  res.on('data', (c) => {
    for (let i = 0; i < c.length; i += 997) if (c[i] !== f.at(got + i)) wrong++
    got += c.length
  })
  await new Promise((resolve) => res.on('close', resolve))
  assert.equal(got, size, 'and the whole film still arrives')
  assert.equal(wrong, 0, 'in order')
})

test('a range of a friend\'s film is exactly that range', async (t) => {
  const size = 20 * 1024 * 1024
  const f = friend(size)
  const port = await dashboard(t, remoteHost(size, f.client))
  const start = 1000
  const end = start + 9 * 1024 * 1024
  const res = await fetch(`http://127.0.0.1:${port}/remote/abc/api/stream?id=x`, { headers: { range: `bytes=${start}-${end}` } })
  const body = Buffer.from(await res.arrayBuffer())
  assert.equal(res.status, 206)
  assert.equal(body.length, end - start + 1)
  assert.equal(body[0], f.at(start))
  assert.equal(body.at(-1), f.at(end))
  assert.deepEqual(f.asked.map((a) => a.offset), [start, start + 8 * 1024 * 1024])
})

test('a friend who goes away mid-film cuts the response short rather than ending it', async (t) => {
  const port = await dashboard(t, remoteHost(1e6, {
    streamTo (p, onchunk) { onchunk(Buffer.alloc(1000)); return Promise.reject(new Error('channel closed')) }
  }))
  await assert.rejects(fetch(`http://127.0.0.1:${port}/remote/abc/api/stream?id=x`).then((r) => r.arrayBuffer()))
})

// --- keeping a friend's film on a full disk ------------------------------------

function keeping (t, { size = 9, verdict = 'direct' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearcinema-keep-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const state = { cancelled: 0, streams: 0 }
  // Sends everything at once, then waits to be told the transfer is over.
  const send = (onchunk) => {
    state.streams++
    let finish
    const p = new Promise((resolve) => { finish = resolve })
    onchunk(Buffer.alloc(9))
    if (!state.hold) finish({ total: 9 })
    p.cancel = () => { state.cancelled++; finish({ cancelled: true }) }
    return p
  }
  const d = new RemoteDownloads({
    dataDir,
    remote: {
      call: async (lib, m) => m === 'library.get' ? film(size) : m === 'media.decide' ? { mode: verdict } : {},
      connected: async () => ({ streamTo: (a, on) => send(on), request: (m, a, o) => send(o.onchunk) })
    }
  })
  return { d, state, files: () => fs.readdirSync(path.join(dataDir, 'downloads')) }
}

// Every write to a film from here on meets a full disk.
function fullDisk (t) {
  const real = fs.createWriteStream
  t.after(() => { fs.createWriteStream = real })
  const write = (fd, buf, off, len, pos, cb) => process.nextTick(cb, Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))
  fs.createWriteStream = (p, o) => real(p, { ...o, fs: { open: fs.open, close: fs.close, write } })
}

for (const verdict of ['direct', 'transcode']) {
  test(`a disk that fills up stops the download and says so (${verdict})`, async (t) => {
    const { d, state, files } = keeping(t, { verdict })
    fullDisk(t)
    state.hold = true
    await d.start('lib', 'x')
    await until(() => d.list()[0]?.error)

    assert.equal(state.cancelled, 1, 'the friend stops sending')
    assert.deepEqual(d.list(), [{
      itemId: 'x', lib: 'lib', title: 'Nosferatu', downloading: false, error: 'There is not enough space on this computer, so the download stopped.'
    }])
    await until(() => files().length === 0)
    assert.equal(d.row('x'), null, 'and it is not a kept film')

    d.remove('x')
    assert.deepEqual(d.list(), [])
  })
}

test('a disk that fills on the very last bytes is not a finished download', async (t) => {
  const { d, files } = keeping(t)
  fullDisk(t)
  await d.start('lib', 'x')
  await until(() => d.list()[0]?.error)
  await until(() => files().length === 0)
  assert.equal(d.row('x'), null)
})

test('a list that cannot be saved does not stop the host or lose what was kept', async (t) => {
  const { d, files } = keeping(t)
  await d.start('lib', 'first')
  await until(() => d.row('first'))

  const real = fs.writeFileSync
  t.after(() => { fs.writeFileSync = real })
  fs.writeFileSync = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }) }
  await d.start('lib', 'x')
  await until(() => d.list().find((r) => r.error))
  fs.writeFileSync = real

  assert.equal(d.row('x'), null)
  assert.deepEqual(files().sort(), ['downloads.json', 'first.mp4'])
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(d.metaFile, 'utf8'))), ['first'])
})

test('a film bigger than the free space is refused before it starts', async (t) => {
  const { d, state } = keeping(t, { size: 1e18 })
  await assert.rejects(d.start('lib', 'x'), /There is not enough space on this computer\. This needs 1000000000\.0 GB and /)
  assert.equal(state.streams, 0)
  assert.deepEqual(d.list(), [])
})

test('trying again clears the old message', async (t) => {
  const { d } = keeping(t)
  d.failed.set('x', { lib: 'lib', title: 'Nosferatu', error: 'stopped' })
  await d.start('lib', 'x')
  await until(() => d.row('x'))
  assert.equal(d.list().length, 1)
  assert.equal(d.list()[0].error, undefined)
})
