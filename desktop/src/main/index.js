// PearCinema desktop tray app.
//
// Wraps the PearCinema HOST (the always-on daemon) in a tray / menu-bar app so a
// non-technical user runs it without a terminal. Like the PearTune desktop it is
// ported from, it is a BACKGROUND SERVICE you reach through your browser - there
// is no in-app Chromium window. The tray only manages the host's lifecycle (run
// at login, stay alive, quit); "Open dashboard" opens the dashboard in your real
// browser.
//
// The dashboard binds LOOPBACK (127.0.0.1) with no password (passwordSource
// 'none') - the control plane is only reachable from this machine, so it needs no
// gate. The P2P host (HyperDHT) runs regardless of that bind, so phones pair and
// stream over the internet exactly as on a server install.
//
// Updates are NOTIFY ONLY: @peerloom/host's checker asks GitHub hourly, and the tray
// menu and the dashboard say when a newer PearCinema is out, linking to its release
// page. Installing in place (update-apply) is left for later: the host can run as a
// systemd unit or a LaunchDaemon, and replacing it under one needs testing on each.

const { app, Tray, Menu, shell, dialog, nativeImage } = require('electron')
const path = require('path')
const fs = require('fs')
const net = require('net')
const { installService, uninstallService } = require('./service')
const { pointAtBundledFfmpeg } = require('./ffmpeg-env')
const firewall = require('./firewall')
const { loginItem } = require('./login-item')

// The env vars MUST be set before the host modules load: ffmpeg-bin.js caches
// resolution per process, and the probe/remux paths call it as soon as a scan or
// stream starts.
pointAtBundledFfmpeg(process.resourcesPath)

const { PearCinemaHost } = require('../../vendor/host/server')
const { createUpdateChecker } = require('@peerloom/host/update-check')
const UPDATE_CONFIG = require('./update-config')
const { startDashboard } = require('../../vendor/host/ui/server')

const PORT = 8751
const BIND = '127.0.0.1'
const DASH_URL = `http://${BIND}:${PORT}`
const BUILD = path.join(__dirname, '..', '..', 'build')

const RELEASES_URL = 'https://github.com/peerloomllc/pearcinema/releases/latest'

let updateChecker = null

let host = null
let dashboard = null
let tray = null
const startAtLogin = loginItem(app)
// True when a systemd user service already owns the host and this tray process is
// just a client. See main().
let serviceOwned = false

// Is something already serving the dashboard on this port? A systemd user service
// (installed by the .deb postinst or --install-service) starts at boot, and the
// login item then launches this tray app on top of it.
//
// WITHOUT THIS GUARD THAT IS NOT A COSMETIC CLASH: both processes open the SAME
// data dir, which is the library's identity. The second one currently dies with
// a modal error, which is a poor way to learn that your host was already running.
function dashboardAlreadyServing (port, timeoutMs = 800) {
  return new Promise(resolve => {
    const socket = net.createConnection({ port, host: BIND })
    const done = (v) => { socket.destroy(); resolve(v) }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(timeoutMs, () => done(false))
  })
}

// CLI actions, handled BEFORE anything asks Electron for a window or a tray.
// `--install-service` is often run over ssh or on a box with no session, and
// app.whenReady() needs a display on Linux - so these must never reach it.
if (process.argv.includes('--install-service')) {
  process.exit(installService())
} else if (process.argv.includes('--uninstall-service')) {
  process.exit(uninstallService())
}

// One host per data dir / port. A second launch just re-opens the dashboard.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', openDashboard)
  app.whenReady().then(main).catch((e) => {
    dialog.showErrorBox('PearCinema could not start', String(e?.message || e))
    app.quit()
  })
}

async function main () {
  // Tray-only (menu-bar) app: no dock icon on macOS.
  if (process.platform === 'darwin') app.dock?.hide()

  // Off in a dev run (the version there is not a released one) and with
  // PEARCINEMA_NO_UPDATE_CHECK. Started before the service check so the tray menu
  // says so either way; the dashboard banner only shows where this process serves
  // it (a service's dashboard has no checker). The menu is built before the first
  // check answers, so it is rebuilt when one finds a release.
  if (app.isPackaged || process.env.PEARCINEMA_UPDATE_LATEST_URL) {
    const upd = createUpdateChecker({
      config: UPDATE_CONFIG,
      currentVersion: app.getVersion(),
      log: (msg, data) => {
        console.log(msg, data ? JSON.stringify(data) : '')
        if (msg === 'update:available') refreshMenu()
      }
    })
    updateChecker = upd.checker
    if (!updateChecker) console.log('update check off:', upd.reason)
  }

  // A service already serving means this process is a CLIENT, not a host. Adopting
  // it rather than racing it is what keeps two processes off one data dir.
  if (await dashboardAlreadyServing(PORT)) {
    serviceOwned = true
    console.log('pearcinema: a host is already serving on', DASH_URL, '- running as a client.')
    createTray()
    if (!openedAtLogin()) openDashboard()
    return
  }

  try {
    // No library path is passed here: unlike music, a film collection has no OS
    // default folder worth guessing at. The dashboard's first-run wizard is where
    // the operator points the host at a folder or a Jellyfin server, exactly as
    // on the Docker install.
    const dataDir = path.join(app.getPath('userData'), 'data')
    startAtLogin.firstStart(dataDir)
    host = new PearCinemaHost({
      dataDir,
      libraryName: 'My Library',
      log: (msg, data) => console.log(msg, data ? JSON.stringify(data) : '')
    })
    await host.ready()

    // Say plainly where ffmpeg came from, or that it is absent. A Jellyfin-only
    // host still works without it, so a miss warns rather than refuses - but the
    // one place a desktop user will look is this log, not a Docker README.
    const bins = require('../../vendor/host/ffmpeg-bin').report()
    console.log('ffmpeg:resolved', JSON.stringify({
      ffmpeg: `${bins.ffmpeg.bin} (${bins.ffmpeg.source})`,
      ffprobe: `${bins.ffprobe.bin} (${bins.ffprobe.source})`
    }))
    if (bins.missing) console.warn('pearcinema:', bins.hint)

    // WHETHER THIS MACHINE CAN BE REACHED AT ALL. Windows blocks inbound traffic
    // it was not told to allow, and it writes that block itself when no one is
    // there to answer the prompt - which leaves pairing hanging with no message at
    // either end (measured 2026-08-21; see firewall.js for the numbers). Checked
    // once, in the background, because the answer costs a PowerShell start and
    // nothing here may wait on it: a host that is merely unreachable must still
    // come up, or the operator cannot open the page that explains why.
    let firewallWarning = null
    let firewallCheckedAt = 0
    let firewallChecking = false

    // Re-checked rather than answered once, because the banner's whole job is to be
    // ACTED ON: somebody reads it, runs the line it gives them, and comes back to the
    // page. A one-shot answer would keep insisting the machine is unreachable until
    // the app was restarted, which is a second silent failure dressed as the first.
    const checkFirewall = () => {
      if (firewallChecking || Date.now() - firewallCheckedAt < 60000) return
      firewallChecking = true
      firewall.inboundState()
        .then((state) => {
          if (state) console.log('firewall:inbound', JSON.stringify({ state }))
          const was = firewallWarning
          firewallWarning = firewall.warningFor(state)
          if (firewallWarning && !was) console.warn('pearcinema:', firewallWarning.title, '-', firewallWarning.detail)
        })
        .catch(() => {})
        .finally(() => { firewallChecking = false; firewallCheckedAt = Date.now() })
    }
    checkFirewall()

    dashboard = await startDashboard({
      host, bind: BIND, port: PORT, password: '', passwordSource: 'none',
      version: app.getVersion(),
      updateChecker,
      // A GETTER, not a value, and a SYNCHRONOUS one: the first check is still running
      // when the dashboard starts listening. It answers with what is known now and
      // kicks off a refresh for the next read, so a page load a minute after the fix
      // shows the fix, and no page load ever waits three seconds on PowerShell.
      warnings: () => {
        checkFirewall()
        return firewallWarning ? [firewallWarning] : []
      }
    })
  } catch (e) {
    dialog.showErrorBox('PearCinema could not start', String(e && e.message || e))
    app.quit()
    return
  }

  createTray()

  // On a manual launch, open the dashboard so the user sees something happened; on a
  // login auto-start, stay quiet in the tray.
  if (!openedAtLogin()) openDashboard()
}

// Was this launch the OS auto-starting us at login, rather than the user opening the
// app? macOS reports it directly; on Windows/Linux we pass --hidden in the login-item
// args (and the dev tree, unpackaged, always counts as a manual launch).
function openedAtLogin () {
  try {
    if (process.platform === 'darwin') return app.getLoginItemSettings().wasOpenedAtLogin
    return process.argv.includes('--hidden')
  } catch { return false }
}

function openDashboard () {
  shell.openExternal(DASH_URL)
}

function createTray () {
  // macOS menu bar icons are TEMPLATE images: pure black plus an alpha channel, which
  // macOS then renders white on a dark bar, black on a light one, and dims correctly
  // when the menu is open or the display is inactive. The colour icon we ship for
  // Windows and Linux is a fully opaque 32x32, so on a Mac it would render as a dark
  // tile that looks nothing like the native icons beside it.
  //
  // Electron treats a file whose name ends in "Template" as one automatically;
  // setTemplateImage is set anyway so the behaviour does not depend on the filename
  // surviving a future rename.
  const mac = process.platform === 'darwin'
  const img = nativeImage.createFromPath(path.join(BUILD, mac ? 'trayTemplate.png' : 'tray-icon.png'))
  if (mac) img.setTemplateImage(true)
  tray = new Tray(img)
  tray.setToolTip('PearCinema host')
  refreshMenu()
  tray.on('click', openDashboard)
  tray.on('double-click', openDashboard)
}

// Rebuilt, never re-created. A second `new Tray()` leaves the first icon sitting in the
// menu bar forever, so the tray object is made once and only its menu is replaced.
function refreshMenu () {
  if (!tray) return
  // Say which process owns the host, because "Quit PearCinema" means two different
  // things. Owning it, quitting stops the films; as a client of the service, it
  // only closes this tray icon and the library keeps serving. A user who cannot
  // tell those apart will eventually quit expecting one and get the other.
  const ownership = serviceOwned
    ? [{ label: 'Host: running as a background service', enabled: false },
        {
          label: 'Stop the background service…',
          click: () => {
            if (process.platform === 'darwin') {
              dialog.showMessageBox({
                type: 'info',
                title: 'Stop the background service',
                message: 'The macOS background service needs administrator rights to stop.',
                detail: `Run this in Terminal:\n\nsudo "${process.execPath}" --uninstall-service`
              })
              return
            }
            const code = uninstallService()
            if (code === 0) app.quit()
            else dialog.showErrorBox('Could not stop the background service', 'Run PearCinema with --uninstall-service from a terminal.')
          }
        },
        { type: 'separator' }]
    : []

  const u = updateChecker && updateChecker.get()
  const updateItem = u && u.available && u.latest
    ? { label: `PearCinema ${u.latest} is available…`, click: () => shell.openExternal(u.htmlUrl || RELEASES_URL) }
    : { label: 'Check for updates…', click: () => shell.openExternal(RELEASES_URL) }

  const loginRow = startAtLogin.offered
    ? [{
        id: 'login',
        type: 'checkbox',
        label: 'Start at login',
        checked: startAtLogin.on(),
        click: () => { startAtLogin.set(!startAtLogin.on()); refreshMenu() }
      }]
    : []

  const menu = Menu.buildFromTemplate([
    { label: 'Open dashboard', click: openDashboard },
    updateItem,
    ...loginRow,
    { type: 'separator' },
    ...ownership,
    { label: `PearCinema ${app.getVersion()}`, enabled: false },
    { label: serviceOwned ? 'Quit (leaves the host running)' : 'Quit PearCinema', click: () => app.quit() }
  ])
  // It can also be changed in the system's own settings.
  const row = menu.getMenuItemById('login')
  if (row) menu.on('menu-will-show', () => { row.checked = startAtLogin.on() })
  tray.setContextMenu(menu)
}

// No windows, ever: never quit just because a window closed (this is a background
// service). Only an explicit Quit / app.quit() ends it - handled by before-quit.
app.on('window-all-closed', () => { /* stay alive in the tray */ })

let closing = false
app.on('before-quit', async (e) => {
  if (closing) { e.preventDefault(); return }
  if (!host && !dashboard) return // already torn down; let the quit proceed
  e.preventDefault()
  closing = true
  const d = dashboard, h = host
  host = dashboard = null
  try { await d?.close() } catch {}
  try { await h?.close() } catch {}
  closing = false
  app.quit()
})
