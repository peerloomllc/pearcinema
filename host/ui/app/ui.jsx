// Shared chrome: the modal, the themed confirm/notify dialog and the theme.
//
// Split out so App, the wizard and the panels can all reach a <Modal> without
// importing each other, which is how a cycle starts.

import { useState, useEffect, useRef } from 'preact/hooks'
import { Close } from './icons'

/* ---- theme ---------------------------------------------------------------- */

// AND THE OTHER TWO APPEARANCE CHOICES, kept beside the theme because they are the same
// kind of thing: a preference about this browser, remembered here, never sent anywhere.
// The phone keeps its own in the worklet's settings, deliberately - it is a different
// device with a different screen, and somebody wearing the 35mm skin on the sofa does not
// thereby want it on the television in the study.
const SKIN_KEY = 'pearcinema.skin'
const TONE_KEY = 'pearcinema.tone'

const SKINS = ['off', 'film', 'mst3k']
const TONES = ['off', 'bw', 'sepia']

const readPref = (key, allowed) => {
  try {
    const v = localStorage.getItem(key)
    return allowed.includes(v) ? v : allowed[0]
  } catch {
    return allowed[0]
  }
}
// A CHANGE IS ANNOUNCED, because Settings and the player are two screens and the second
// one has no reason to look at localStorage again. Without this a tint chosen while a film
// is open does nothing until the next film, which is indistinguishable from a tint that
// does not work - and is what Tim reported (2026-08-21, "sepia doesn't seem to be
// working"; it was working, on the next film, at a strength too polite to notice).
const writePref = (key, v) => {
  try { localStorage.setItem(key, v) } catch {}
  try { window.dispatchEvent(new CustomEvent('pearcinema:pref', { detail: { key, value: v } })) } catch {}
}

export const PREF_EVENT = 'pearcinema:pref'
export const SKIN_PREF = SKIN_KEY
export const TONE_PREF = TONE_KEY

export const loadSkinPref = () => readPref(SKIN_KEY, SKINS)
export const saveSkinPref = (v) => writePref(SKIN_KEY, SKINS.includes(v) ? v : 'off')
export const loadTonePref = () => readPref(TONE_KEY, TONES)
export const saveTonePref = (v) => writePref(TONE_KEY, TONES.includes(v) ? v : 'off')


const THEME_KEY = 'pearcinema.theme'

function systemIsDark () {
  try {
    return typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return true
  }
}

export function resolveTheme (pref) {
  if (pref === 'system') return systemIsDark() ? 'dark' : 'light'
  return pref === 'light' ? 'light' : 'dark'
}

export function loadThemePref () {
  try {
    const p = localStorage.getItem(THEME_KEY)
    return p === 'light' || p === 'dark' || p === 'system' ? p : 'system'
  } catch {
    return 'system'
  }
}

export function applyThemePref (pref) {
  const resolved = resolveTheme(pref)
  document.documentElement.setAttribute('data-theme', resolved)
  try { localStorage.setItem(THEME_KEY, pref) } catch {}
  return resolved
}

/* ---- whatever opens over the page ------------------------------------------- */

// ../DESIGN-RULES.md, rule 10. Esc and the browser's Back close the top one the way its own
// Cancel does, the keyboard stays inside, and it goes back to where it was.
const openNow = [] // the last one is on top

window.addEventListener('keydown', e => {
  const top = openNow[openNow.length - 1]
  if (!top || (e.key !== 'Escape' && e.key !== 'Tab')) return
  if (e.key === 'Escape') return top.close()
  const all = [...top.box.current.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href]')]
  const at = all.indexOf(document.activeElement)
  const leaves = e.shiftKey ? at <= 0 : at === all.length - 1 || at < 0
  if (all.length && leaves) { e.preventDefault(); all[e.shiftKey ? all.length - 1 : 0].focus() }
})
window.addEventListener('popstate', () => openNow[openNow.length - 1]?.close())

export function useOverPage (close, on = true) {
  const me = useRef({ box: { current: null } }).current
  me.close = close
  useEffect(() => {
    if (!on) return
    const before = document.activeElement
    openNow.push(me)
    // Something for Back to take away. The entry stays when the window is closed another
    // way, and the next window uses it again.
    if (history.state?.spare) history.replaceState({ over: true }, '')
    else history.pushState({ over: true }, '')
    const box = me.box.current
    if (!box.contains(before)) (box.querySelector('[autofocus]') || box).focus({ preventScroll: true })
    return () => {
      openNow.splice(openNow.indexOf(me), 1)
      if (history.state?.over) history.replaceState({ spare: true }, '')
      if (before?.isConnected && before !== document.body) before.focus({ preventScroll: true })
    }
  }, [on])
  return me.box
}

/* ---- confirm -------------------------------------------------------------- */

// window.confirm on a control plane is both ugly and, in some browsers,
// suppressible. This is the themed replacement, with the same await-a-boolean shape
// so a caller reads the same way.
let _pushConfirm = null

export function askConfirm (opts) {
  return new Promise(resolve => {
    if (!_pushConfirm) return resolve(window.confirm(opts.message || opts.title))
    _pushConfirm({ ...opts, resolve })
  })
}

// An informational popup (single button), for the outcome of Test / Save / Rescan.
export function notify (title, message) {
  return askConfirm({ title, message, confirmLabel: 'Done', info: true })
}

export function ConfirmHost () {
  const [c, setC] = useState(null)
  useEffect(() => { _pushConfirm = setC; return () => { _pushConfirm = null } }, [])
  const close = v => { c.resolve(v); setC(null) }
  const box = useOverPage(() => close(false), !!c)
  if (!c) return null
  return (
    <div class='overlay' onMouseDown={e => { if (e.target === e.currentTarget) close(false) }}>
      <div ref={box} tabIndex={-1} class='modal' role='alertdialog' aria-modal='true' aria-labelledby='ask-title' aria-describedby='ask-text'>
        <h3 id='ask-title'>{c.title}</h3>
        {c.message && <p id='ask-text' class='hint' style='white-space:pre-wrap'>{c.message}</p>}
        {/* No `center` variant any more: every window centres its buttons, so
            the one-button case needs no class of its own. */}
        <div class='confirm-actions'>
          {!c.info && <button class='ghost' onClick={() => close(false)} autofocus={!!c.danger}>{c.cancelLabel || 'Cancel'}</button>}
          <button class={c.danger ? 'destructive' : ''} onClick={() => close(true)} autofocus={!c.danger}>{c.confirmLabel || 'Confirm'}</button>
        </div>
      </div>
    </div>
  )
}

// `closeLabel` is for a window with STEPS in it: on a step, the corner button goes
// back rather than out, and a screen reader should not be told otherwise.
export function Modal ({ title, onClose, children, wide = false, closeLabel = 'Close' }) {
  const box = useOverPage(onClose)
  return (
    <div class='overlay' onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={box} tabIndex={-1} class='modal' role='dialog' aria-modal='true' aria-label={title} style={wide ? 'max-width:44rem' : ''}>
        <div class='modal-head'>
          <h3>{title}</h3>
          <button class='iconbtn' onClick={onClose} aria-label={closeLabel}><Close size={16} /></button>
        </div>
        {children}
      </div>
    </div>
  )
}

export function Banner ({ kind = '', children }) {
  return <div class={'banner ' + kind}>{children}</div>
}
