// SUBTITLES READ OUT OF FILMS, kept so the same film is not read again.
//
// One WebVTT file per track in the data folder. The name comes from the film's path,
// size and date, so a film that was replaced is read again. The folder has a limit, and
// the tracks that were not used for the longest time go first.

const { spawn } = require('child_process')
const crypto = require('crypto')
const fsp = require('fs/promises')
const path = require('path')
const { Readable } = require('stream')

const { subtitleOnly } = require('./mkv-subtitles')

const MAX_KEPT = 100 * 1024 * 1024
const MAX_TRACK = 16 * 1024 * 1024
const MAX_READS = 2

class SubtitleStore {
  constructor ({ dir = null, ffmpeg = 'ffmpeg', log = () => {}, maxKept = MAX_KEPT, maxTrack = MAX_TRACK, maxReads = MAX_READS } = {}) {
    this.dir = dir
    this.ffmpeg = ffmpeg
    this.log = log
    this.maxKept = maxKept
    this.maxTrack = maxTrack
    this.maxReads = maxReads
    this.jobs = new Map() // film and track -> the read everybody asking for it shares
    this.reading = 0
    this.queue = []
  }

  // A stream at once, with the text in it as soon as it is there. A reader that hangs up
  // stops the work, unless somebody else is waiting for the same track.
  open ({ input, index = 0 }) {
    const key = index + ':' + input
    let job = this.jobs.get(key)
    if (!job) {
      job = { input, index, waiting: 0, stopped: false, proc: null }
      this.jobs.set(key, job)
      job.done = this._get(job).finally(() => { if (this.jobs.get(key) === job) this.jobs.delete(key) })
    }
    job.waiting++
    const out = new Readable({
      read () {},
      destroy: (err, cb) => {
        if (--job.waiting === 0) {
          job.stopped = true
          job.proc?.kill('SIGKILL')
          if (this.jobs.get(key) === job) this.jobs.delete(key)
        }
        cb(err)
      }
    })
    job.done.then((body) => { if (body.length) out.push(body); out.push(null) }, (e) => out.destroy(e))
    return out
  }

  async _get (job) {
    const file = await this._file(job)
    const kept = file && await fsp.readFile(file).catch(() => null)
    if (kept) {
      const now = new Date()
      await fsp.utimes(file, now, now).catch(() => {})
      return kept
    }

    await this._turn()
    try {
      if (job.stopped) return Buffer.alloc(0)
      const started = Date.now()
      let lines = await subtitleOnly(job.input, job.index)
      let out = lines && !job.stopped ? await this._convert(job, lines) : null
      if (!out?.whole && !job.stopped) {
        lines = null
        out = await this._convert(job, null)
      }
      if (job.stopped) return Buffer.alloc(0)
      this.log('subtitle:read', { from: lines ? 'index' : 'whole film', ms: Date.now() - started, bytes: out.body.length })
      if (file && out.whole) await this._keep(file, out.body)
      return out.body
    } finally {
      this.reading--
      this.queue.shift()?.()
    }
  }

  async _turn () {
    while (this.reading >= this.maxReads) await new Promise((resolve) => this.queue.push(resolve))
    this.reading++
  }

  // `lines` is the small file made from the film's index, or null to read the film.
  _convert (job, lines) {
    return new Promise((resolve) => {
      const args = ['-hide_banner', '-loglevel', 'error']
      if (lines) args.push('-copyts', '-i', 'pipe:0')
      else args.push('-nostdin', '-i', job.input)
      // The track, and ONLY the track. Without `-map` ffmpeg picks its own idea of the
      // best stream of each kind and would try to write video into a WebVTT file.
      args.push('-map', `0:s:${lines ? 0 : job.index}`, '-c:s', 'webvtt')
      if (lines?.startSec) args.push('-output_ts_offset', String(-lines.startSec))
      args.push('-f', 'webvtt', 'pipe:1')

      const proc = job.proc = spawn(this.ffmpeg, args, { stdio: [lines ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
      const chunks = []
      let size = 0
      let err = ''
      let whole = true
      proc.stdout.on('data', (d) => {
        size += d.length
        if (size > this.maxTrack) { whole = false; proc.kill('SIGKILL'); return }
        chunks.push(d)
      })
      proc.stderr.on('data', (d) => { if (err.length < 2000) err += d })
      proc.on('error', (e) => { whole = false; this.log('subtitle:spawn-failed', { err: e?.message }); resolve({ body: Buffer.alloc(0), whole }) })
      proc.on('close', (code) => {
        // Not fatal: the player shows the lines that did arrive, or none. This is the
        // only explanation when a listed track does not come.
        if (code !== 0) {
          whole = false
          if (!job.stopped) this.log('subtitle:extract-failed', { code, err: err.trim().slice(0, 300) })
        }
        resolve({ body: Buffer.concat(chunks), whole })
      })
      if (lines) {
        proc.stdin.on('error', () => {})
        proc.stdin.end(lines.file)
      }
    })
  }

  async _file ({ input, index }) {
    if (!this.dir) return null
    const stat = await fsp.stat(input).catch(() => null)
    if (!stat) return null
    const id = [input, stat.size, Math.round(stat.mtimeMs), index].join('|')
    return path.join(this.dir, crypto.createHash('sha256').update(id).digest('hex').slice(0, 32) + '.vtt')
  }

  // Best effort: a full disk costs the copy, never the subtitles.
  async _keep (file, body) {
    const part = file + '.part'
    try {
      await fsp.mkdir(this.dir, { recursive: true })
      await fsp.writeFile(part, body)
      await fsp.rename(part, file)
      await this._trim()
    } catch (e) {
      await fsp.rm(part, { force: true }).catch(() => {})
      this.log('subtitle:not-kept', { err: e.message })
    }
  }

  async _trim () {
    const files = []
    for (const name of await fsp.readdir(this.dir)) {
      const file = path.join(this.dir, name)
      const stat = await fsp.stat(file).catch(() => null)
      if (stat?.isFile()) files.push({ file, size: stat.size, used: stat.mtimeMs })
    }
    let total = files.reduce((n, f) => n + f.size, 0)
    for (const f of files.sort((a, b) => a.used - b.used)) {
      if (total <= this.maxKept) return
      await fsp.rm(f.file, { force: true })
      total -= f.size
    }
  }
}

module.exports = { SubtitleStore }
