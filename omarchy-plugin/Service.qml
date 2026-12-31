import QtQuick
import Quickshell
import Quickshell.Io

Item {
  id: root

  property var shell: null
  property bool connected: false
  property var sources: []
  property var items: []
  // The YouTube playlist saved videos go in, with its url and title, or null.
  property var watchLaterPlaylist: null
  // Tracked channels that aren't live, in channels.yml order.
  property var offline: []

  // Sent just before a feed update replaces the items, so a panel can keep
  // its place.
  signal itemsAboutToChange()
  property string errorText: "Connecting to Up Next"
  property var actionCommand: []
  property string commandPath: "upnext"
  // Empty uses the daemon's default socket.
  property string socketPath: ""
  // Reads and controls the user service, which the daemon can't do for itself.
  property var serviceCommand: ["bash",
    decodeURIComponent(String(Qt.resolvedUrl("service.sh")).replace(/^file:\/\//, ""))]
  property var thumbnails: ({})
  // Thumbnails are decoded at this width, enough for the panel's 64px rows on
  // a 2x display, rather than at the 320px to 440px they're served at.
  readonly property int thumbnailWidth: 160

  // Brand colours, lifted so they read on a dark bar.
  readonly property var sourceColors: ({ twitch: "#a970ff", youtube: "#ff4040" })

  // The last service.sh status, or null until it has answered.
  property var unit: null
  // The service.sh action in flight: start, stop, login-on or login-off.
  property string controlAction: ""
  // A start is followed until the daemon answers or is seen to have failed.
  property bool awaitingStart: false
  // Why the last start failed, until the daemon answers or something else is
  // asked.
  property string startError: ""
  // Why the last stop or switch failed.
  property string controlError: ""
  // Whether live channels open by themselves, and whether the daemon has said.
  // The switch shows what it last asked for until the daemon answers.
  readonly property bool autoOpen: autoOpenAsked !== null ? autoOpenAsked : autoOpenFed
  property bool autoOpenFed: true
  property var autoOpenAsked: null
  property bool autoOpenKnown: false

  // running, starting, stopping, stopped, failed or unavailable.
  readonly property string serviceState: {
    if (controlAction === "stop") return "stopping"
    if (connected) return "running"
    if (startError !== "") return "failed"
    if (unit && (unit.sub === "auto-restart" || unit.active === "failed")) return "failed"
    if (awaitingStart || (unit && unit.active === "activating")) return "starting"
    if (unit && unit.active === "inactive" && !unit.socket) return "stopped"
    return "unavailable"
  }
  // Whether the service action on offer is Stop rather than Start.
  readonly property bool canStop: connected || (!!unit
    && (unit.active === "active" || unit.active === "activating" || unit.active === "reloading"))
  // Why there's no daemon to talk to, or empty while it's answering.
  readonly property string statusText: {
    if (serviceState === "running") return ""
    if (serviceState === "stopped") return "Up Next is stopped"
    if (serviceState === "starting") return "Starting Up Next"
    if (serviceState === "stopping") return "Stopping Up Next"
    if (serviceState === "failed") return startError || "Up Next keeps failing to start"
    return "Up Next is unavailable"
  }
  readonly property bool controlBusy: controlProcess.running || awaitingStart
  // A start that hasn't answered yet can still be stopped.
  readonly property bool serviceActionEnabled: canStop ? !controlProcess.running : !controlBusy
  readonly property bool startsAtLogin: controlAction === "login-on"
    || (controlAction !== "login-off" && !!unit && unit.login === true)

  readonly property bool actionBusy: actionProcess.running
  readonly property bool canRecheck: connected && !actionBusy
  // The latest feed's entry for each item ID, so rows can show viewer counts
  // that change every check without being rebuilt.
  readonly property var entriesById: {
    var map = {}
    for (var i = 0; i < items.length; i++) map[items[i].item.id] = items[i]
    return map
  }
  readonly property var liveItems: items.filter(function(entry) { return entry.item.kind === "live" })
  readonly property var trackedLive: liveItems.filter(function(entry) { return entry.tracked === true })
  readonly property int liveCount: trackedLive.length
  readonly property int twitchLiveCount: trackedLive.filter(function(entry) { return entry.item.source === "twitch" }).length
  readonly property int youtubeLiveCount: trackedLive.filter(function(entry) { return entry.item.source === "youtube" }).length
  readonly property int newUploadCount: items.filter(function(entry) {
    return entry.item.kind === "upload" && entry.item.source === "youtube" && entry.tracked === true
  }).length
  readonly property var attentionSources: sources.filter(function(status) {
    return status.state === "auth-required" || status.state === "error"
  })
  readonly property var sourceNames: ({ twitch: "Twitch", youtube: "YouTube" })
  // Problems to flag in the bar: sources needing attention, and a feed the
  // panel couldn't read while still connected.
  readonly property var issues: {
    var lines = attentionSources.map(function(status) {
      var name = sourceNames[status.source] || status.source
      if (status.state === "auth-required") return name + " needs you to sign in again"
      return name + ": " + (status.message || "error")
    })
    if (connected && errorText !== "") lines.push(errorText)
    return lines
  }
  // What's live and new, for the bar tooltip and the panel header.
  readonly property string summary: {
    var parts = []
    if (twitchLiveCount > 0) parts.push(twitchLiveCount + " live on Twitch")
    if (youtubeLiveCount > 0) parts.push(youtubeLiveCount + " live on YouTube")
    if (newUploadCount > 0)
      parts.push(newUploadCount + " new upload" + (newUploadCount === 1 ? "" : "s") + " on YouTube")
    return parts.length > 0 ? parts.join(" · ") : "Nothing new"
  }
  // live, new, active or inactive, for the bar widget.
  readonly property string statusState: !connected ? "inactive"
    : (liveCount > 0 ? "live" : (newUploadCount > 0 ? "new" : "active"))

  function command(args) {
    return socketPath ? [commandPath, "--socket", socketPath].concat(args) : [commandPath].concat(args)
  }

  // Whether two source lists say the same thing. checkedAt moves on every
  // check and nothing here shows it.
  function sameSources(a, b) {
    if (a.length !== b.length) return false
    for (var i = 0; i < a.length; i++) {
      if (a[i].source !== b[i].source || a[i].state !== b[i].state
          || (a[i].message || "") !== (b[i].message || "")) return false
    }
    return true
  }

  function samePlaylist(a, b) {
    if (!a || !b) return a === b
    return a.url === b.url && (a.title || "") === (b.title || "")
  }

  // Sources and the playlist keep their objects while they say the same
  // thing, so the panel only rebuilds its sections when they change.
  function applyFeed(line) {
    var text = String(line || "").trim()
    if (!text) return
    try {
      var feed = JSON.parse(text)
      var nextSources = Array.isArray(feed.sources) ? feed.sources : []
      var nextItems = Array.isArray(feed.items) ? feed.items : []
      var nextPlaylist = feed.watchLaterPlaylist || null
      itemsAboutToChange()
      if (!sameSources(sources, nextSources)) sources = nextSources
      items = nextItems
      offline = Array.isArray(feed.offline) ? feed.offline : []
      if (!samePlaylist(watchLaterPlaylist, nextPlaylist)) watchLaterPlaylist = nextPlaylist
      autoOpenKnown = typeof feed.autoOpen === "boolean"
      autoOpenFed = feed.autoOpen !== false
      // Once an ask has been sent, the feed is the truth again.
      if (!autoOpenProcess.running && autoOpenAsked === autoOpenProcess.value) autoOpenAsked = null
      connected = true
      errorText = ""
      awaitingStart = false
      startError = ""
      pruneThumbnails()
    } catch (error) {
      errorText = "Invalid feed from Up Next"
    }
  }

  function disconnect() {
    connected = false
    errorText = "Up Next is unavailable"
  }

  function thumbnailFor(item) {
    if (!item || !item.thumbnailUrl) return null
    var thumbnail = thumbnails[item.id]
    if (!thumbnail) {
      thumbnail = thumbnailComponent.createObject(root, { sourceWidth: thumbnailWidth })
      thumbnails[item.id] = thumbnail
    }
    thumbnail.thumbnailUrl = String(item.thumbnailUrl)
    return thumbnail
  }

  // Live previews change while a stream runs; other thumbnails don't.
  function refreshThumbnails() {
    for (var i = 0; i < liveItems.length; i++) {
      var thumbnail = thumbnails[liveItems[i].item.id]
      if (thumbnail) thumbnail.refresh()
    }
  }

  function pruneThumbnails() {
    var ids = {}
    for (var i = 0; i < items.length; i++) ids[items[i].item.id] = true
    for (var id in thumbnails) {
      if (ids[id]) continue
      thumbnails[id].destroy()
      delete thumbnails[id]
    }
  }

  Component {
    id: thumbnailComponent
    Thumbnail {}
  }

  function runAction(command) {
    if (actionProcess.running) return
    actionCommand = command
    actionProcess.running = true
  }

  function recheck(openLive) {
    if (!canRecheck) return
    runAction(command(openLive ? ["recheck", "--open"] : ["recheck"]))
  }

  function setAutoOpen(enabled) {
    if (!connected || !autoOpenKnown) return
    controlError = ""
    autoOpenAsked = enabled
    sendAutoOpen()
  }

  // Apart from the other actions, so a recheck under way doesn't swallow it.
  function sendAutoOpen() {
    if (autoOpenProcess.running || autoOpenAsked === null) return
    autoOpenProcess.value = autoOpenAsked
    autoOpenProcess.running = true
  }

  function refreshStatus() {
    if (statusProcess.running) return
    // A status read while an action runs would be out of date by its end.
    if (controlProcess.running) return
    statusProcess.running = true
  }

  // The daemon creates the socket once it listens, so there's nothing to
  // watch while the service is stopped. Without a status, try anyway.
  function watch() {
    if (watchProcess.running) return
    if (unit && !unit.socket && unit.active !== "active" && unit.active !== "reloading") return
    watchProcess.running = true
  }

  function applyStatus(text) {
    // Read before the action now running, so it's already out of date.
    if (controlProcess.running) return
    try {
      unit = JSON.parse(String(text || "").trim())
    } catch (error) {
      unit = null
    }
    if (awaitingStart && unit && (unit.sub === "auto-restart" || unit.active === "failed")) {
      awaitingStart = false
      startError = "Up Next failed to start"
    }
    watch()
  }

  function control(action) {
    if (controlProcess.running) return
    // The login switch leaves a start, and why the last one failed, alone.
    if (action === "start" || action === "stop") {
      startError = ""
      awaitingStart = false
    }
    controlError = ""
    controlAction = action
    controlProcess.running = true
  }

  function start() {
    if (canStop || controlBusy) return
    // Drops the last status, so an earlier failure isn't read as this one's.
    unit = null
    control("start")
    awaitingStart = true
    startTimeout.restart()
  }

  function stop() {
    if (canStop) control("stop")
  }

  function toggleService() {
    if (canStop) stop()
    else start()
  }

  function setStartAtLogin(enabled) {
    if (unit && !controlBusy) control(enabled ? "login-on" : "login-off")
  }

  function controlFailed(action, output) {
    var lines = String(output || "").trim().split("\n")
    var reason = lines[lines.length - 1] || "systemctl failed"
    if (action === "start") {
      awaitingStart = false
      startError = "Up Next failed to start: " + reason
    } else if (action === "stop") {
      controlError = "Couldn't stop Up Next: " + reason
    } else {
      controlError = "Couldn't change Start at login: " + reason
    }
  }

  // Takes one item or a list, and marks them in a single call.
  function markWatched(items) {
    var list = [].concat(items).filter(function(item) { return !!item })
    if (list.length === 0 || !connected) return
    Quickshell.execDetached(command(["watched"].concat(list.map(function(item) { return String(item.id) }))))
  }

  // Adds the item's channel to channels.yml. Twitch takes the login, which is
  // in the item id, and YouTube the channel ID.
  function addChannel(item) {
    if (!item || !connected) return
    var name = item.source === "twitch"
      ? String(item.id).replace(/^twitch:/, "")
      : String(item.channel.id)
    Quickshell.execDetached(command(["channel", "add", String(item.source), name]))
  }

  // Saves the item to watch later, which moves it out of its other section.
  function watchLater(item) {
    if (!item || !connected) return
    Quickshell.execDetached(command(["queue", "add", String(item.url)]))
  }

  function signIn(source) {
    Quickshell.execDetached(command(["auth", String(source)]))
  }

  function openUrl(url) {
    var launcher = Quickshell.env("OMARCHY_HOST") === "desktop"
      ? "xdg-open" : "omarchy-launch-webapp"
    Quickshell.execDetached([launcher, url])
  }

  // Streams the feed now and after every change. The process exits when the
  // daemon stops.
  Process {
    id: watchProcess
    command: root.command(["watch", "--json"])
    // The watcher is a Bun program, whose garbage collector otherwise wakes
    // every second while it waits for the next feed. Every 5 seconds still
    // hands memory back soon after a feed arrives.
    environment: ({ BUN_GC_TIMER_INTERVAL: "5000" })
    stdout: SplitParser {
      onRead: function(line) { root.applyFeed(line) }
    }
    stderr: StdioCollector { waitForEnd: true }
    // The timer below looks again. Looking from here would relaunch a watcher
    // that can't connect straight away.
    onExited: root.disconnect()
  }

  Process {
    id: actionProcess
    command: root.actionCommand
    stdout: StdioCollector { waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
  }

  Process {
    id: autoOpenProcess
    property bool value: true
    command: root.command(["auto-open", value ? "on" : "off"])
    stdout: StdioCollector { waitForEnd: true }
    stderr: StdioCollector { id: autoOpenErrors; waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode !== 0) {
        root.controlError = "Couldn't change it: " + String(autoOpenErrors.text || "").trim()
        root.autoOpenAsked = null
      } else if (root.autoOpenAsked !== value) {
        // Pressed again while this one was being sent.
        Qt.callLater(root.sendAutoOpen)
      } else if (root.autoOpenFed === value) {
        root.autoOpenAsked = null
      }
    }
  }

  Process {
    id: statusProcess
    command: root.serviceCommand.concat(["status"], root.socketPath ? [root.socketPath] : [])
    stdout: StdioCollector {
      id: statusOutput
      waitForEnd: true
    }
    onExited: root.applyStatus(statusOutput.text)
  }

  Process {
    id: controlProcess
    command: root.serviceCommand.concat([root.controlAction])
    stdout: StdioCollector { waitForEnd: true }
    stderr: StdioCollector { id: controlErrors; waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode !== 0) {
        root.controlFailed(root.controlAction, controlErrors.text)
      } else if (root.controlAction === "stop" && root.unit) {
        // It has stopped, so say so now rather than once the next read and
        // the watcher catch up. A daemon run by hand is found again.
        root.unit = Object.assign({}, root.unit, { active: "inactive", sub: "dead", socket: false })
        watchProcess.running = false
        root.disconnect()
      } else if (root.controlAction.indexOf("login-") === 0 && root.unit) {
        // Kept until the next read, so the switch doesn't swing back.
        root.unit = Object.assign({}, root.unit, { login: root.controlAction === "login-on" })
      }
      root.controlAction = ""
      // After the process has stopped running, so the read isn't skipped.
      Qt.callLater(root.refreshStatus)
    }
  }

  // While there's no daemon, watches for one, however it was started.
  Timer {
    interval: root.awaitingStart ? 500 : 5000
    running: !root.connected
    repeat: true
    triggeredOnStart: true
    onTriggered: root.refreshStatus()
  }

  Timer {
    id: startTimeout
    interval: 15000
    onTriggered: {
      if (!root.awaitingStart) return
      // Still on its way, such as waiting for the network.
      if (root.unit && root.unit.active === "activating") {
        restart()
        return
      }
      root.awaitingStart = false
      root.startError = "Up Next didn't start within 15 seconds"
    }
  }
}
