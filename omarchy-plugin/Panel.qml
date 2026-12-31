import QtQuick
import QtQuick.Controls
import Quickshell
import qs.Commons
import qs.Commons as Commons
import qs.Ui

Panel {
  id: root
  moduleName: "timmo.upnext"
  ipcTarget: "timmo.upnext"
  manageIpc: false

  property var anchorItem: null
  property var hostWidget: null
  property var service: null

  readonly property var barIdentity: hostWidget || root
  readonly property color contentForeground: bar ? bar.foreground : Commons.Color.foreground
  readonly property string contentFontFamily: bar ? bar.fontFamily : Style.font.family
  readonly property PanelLook look: PanelLook { foreground: root.contentForeground }
  readonly property var sourceColors: service ? service.sourceColors : ({ twitch: "#a970ff", youtube: "#ff4040" })
  readonly property color liveColor: sourceColors.twitch
  readonly property var sourceIcons: ({ twitch: "󰕃", youtube: "󰗃", link: "󰌹" })
  // The watch later and watched buttons on each row, nearly the thumbnail's
  // height so they're easy to hit. Odd, so the glyph sits centred.
  readonly property real rowButtonSize: Math.round(Style.space(32)) | 1
  readonly property int actionCount: 7
  readonly property var actionLabels: [
    "Recheck",
    "Open live auto-open channels",
    "Open Twitch following",
    "Open YouTube subscriptions",
    service && service.canStop ? "Stop Up Next" : "Start Up Next",
    "Open live channels by itself",
    "Start at login"
  ]
  readonly property var actionIcons: ["󰑐", "󰏌", "󰕃", "󰗃",
    service && service.canStop ? "󰓛" : "󰐊"]
  readonly property var actionUrls: [
    "",
    "",
    "https://www.twitch.tv/directory/following/live",
    "https://www.youtube.com/feed/subscriptions",
    ""
  ]
  // Live channels from channels.yml, in its order, then other followed
  // channels by viewers, then the tracked ones that aren't live. Uploads split
  // the same way. Each section lists the sources it comes from, so it can show
  // it's loading until they report.
  readonly property var sections: [
    { kind: "live", title: "LIVE", sources: ["twitch", "youtube"], empty: "No one you track is live" },
    { kind: "followed", title: "FOLLOWED", sources: ["twitch"], empty: "No one else you follow is live" },
    { kind: "offline", title: "OFFLINE", sources: ["twitch"], empty: "Everyone you track is live" },
    { kind: "upcoming", title: "UPCOMING", sources: ["youtube"], empty: "No upcoming streams" },
    { kind: "saved", title: "WATCH LATER", sources: [], empty: "Nothing saved for later" },
    { kind: "upload", title: "NEW UPLOADS", sources: ["youtube"], empty: "All caught up" },
    { kind: "other", title: "OTHER UPLOADS", sources: ["youtube"], empty: "All caught up" }
  ]
  readonly property var defaultExpanded: ({ settings: false, live: true, followed: true, offline: false, upcoming: false, upload: true, other: false, saved: true })
  property var expanded: defaultExpanded
  // The source the panel was last opened on, so its bind can close it again.
  property string focusedSource: ""
  // Refreshed while the panel is open, so relative times stay current.
  property double now: Date.now()
  // The item the right-click menu is open on, and its row.
  property var menuEntry: null
  property var menuRow: null
  // Rows just marked watched or saved for later, by row key, with the section
  // they were in. They fold away at once instead of waiting for the feed, so
  // the next row slides into their place and can be used straight away. A
  // video saved for later comes back under the same key in Watch later, which
  // is why the section is kept too.
  property var leavingRows: ({})
  // The row that slid into the place of the last one to leave. Feed updates
  // keep it still, rather than the row at the top of the view, until the
  // view is scrolled.
  property string actionAnchorKey: ""
  // Which of a row's actions the keys are on: the row itself, which opens it,
  // or one of its buttons. Left and Right move along them, and the choice
  // carries to the next row, so Enter can work down a list.
  property string rowAction: "open"

  // The rows the feed calls for. panelRows only takes them over when they
  // list something different, so a check that only moved viewer counts
  // doesn't rebuild every row. Rows read those counts from the latest feed.
  readonly property var latestRows: buildPanelRows()
  property var panelRows: []
  onLatestRowsChanged: {
    pruneLeavingRows()
    syncRows()
  }
  Component.onCompleted: syncRows()
  readonly property var filteredHeaderActions: filterRows("header-action")
  readonly property var filteredActions: filterRows("action")
  readonly property var filteredAttention: filterRows("attention")
  readonly property var filteredSettings: filterRows("setting")
  // Folded away until asked for, or a filter is looking through them.
  readonly property bool settingsShown: filterController.filterText !== "" || expanded.settings === true
  readonly property var shownSettings: settingsShown ? filteredSettings : []
  readonly property var filteredSections: buildSections()
  readonly property var sectionsByKind: {
    var byKind = {}
    filteredSections.forEach(function(section) { byKind[section.kind] = section })
    return byKind
  }
  // Every row by key, for the item rows, which only know their key. Set just
  // before panelRows, so a row added for a new key always finds itself.
  property var rowsByKey: ({})
  readonly property var navigationRows: buildNavigationRows()
  readonly property bool showActions: filteredHeaderActions.length > 0 || filteredActions.length > 0

  function sourceIcon(source) {
    return sourceIcons[source] || sourceIcons.link
  }

  function sourceColor(source) {
    return sourceColors[source] || contentForeground
  }

  function ago(iso, at) {
    var minutes = Math.floor((at - Date.parse(iso)) / 60000)
    if (!(minutes >= 0)) return ""
    if (minutes < 60) return minutes + "m ago"
    if (minutes < 60 * 24) return Math.floor(minutes / 60) + "h ago"
    return Math.floor(minutes / (60 * 24)) + "d ago"
  }

  function startsAt(iso, at) {
    var date = new Date(iso)
    if (isNaN(date.getTime())) return "Upcoming"
    var sameDay = date.toDateString() === new Date(at).toDateString()
    return "Starts " + (sameDay ? "" : date.toLocaleDateString(Qt.locale(), "ddd d MMM") + " ")
      + date.toLocaleTimeString(Qt.locale(), "HH:mm")
  }

  function viewers(count) {
    if (!(count >= 0)) return ""
    var text = count < 1000 ? String(count)
      : (count < 10000 ? (count / 1000).toFixed(1).replace(/\.0$/, "") + "K"
        : (count < 1000000 ? Math.round(count / 1000) + "K"
          : (count / 1000000).toFixed(1).replace(/\.0$/, "") + "M"))
    return "󰈈 " + text
  }

  // The row's third line, as of `at`.
  function detailFor(entry, at) {
    var item = entry.item
    var published = item.publishedAt ? String(item.publishedAt) : ""
    if (item.kind === "live")
      return [viewers(item.viewers), item.category || "Live"]
        .filter(function(part) { return part !== "" }).join(" · ")
    if (item.kind === "upcoming") return startsAt(published, at)
    if (item.kind === "saved") return published ? "Saved " + ago(published, at) : "Saved"
    return ago(published, at)
  }

  // What the filter matches besides the names: a live stream's category.
  // Viewer counts and times change too often to be worth rebuilding the rows
  // for.
  function filterDetailFor(entry) {
    return entry.item.kind === "live" ? (entry.item.category || "") : ""
  }

  function sectionFor(entry) {
    var kind = entry.item.kind
    if (kind === "live") return entry.tracked ? "live" : "followed"
    if (kind === "upload") return entry.tracked ? "upload" : "other"
    return kind
  }

  function buildPanelRows() {
    var rows = []
    for (var i = 0; i < actionCount; i++) {
      // The last two are the Settings card's, which Left and Right change.
      var setting = i >= 5
      rows.push({
        key: (setting ? "setting:" : "action:") + i,
        kind: setting ? "setting" : (i === 0 || i === 4 ? "header-action" : "action"),
        section: setting ? "settings" : "action",
        adjustable: setting,
        actionIndex: i,
        primaryText: actionLabels[i],
        secondaryText: ""
      })
    }
    var attention = service ? service.attentionSources : []
    for (var j = 0; j < attention.length; j++) {
      var status = attention[j]
      rows.push({
        key: "attention:" + status.source,
        kind: "attention",
        section: "attention",
        value: status,
        primaryText: status.source,
        secondaryText: status.message || status.state
      })
    }
    // The daemon already orders the feed.
    var items = service && service.connected ? service.items : []
    for (var k = 0; k < items.length; k++) {
      var entry = items[k]
      var item = entry.item
      rows.push({
        key: "item:" + item.id,
        kind: "item",
        section: sectionFor(entry),
        value: entry,
        // Left and Right move along its buttons, when it has any.
        adjustable: rowActions(entry).length > 1,
        primaryText: item.channel ? item.channel.name : item.title,
        secondaryText: item.channel ? item.title : "",
        tertiaryText: filterDetailFor(entry)
      })
    }
    // Offline channels take an item's shape, so they share its row. Opening
    // one goes to its past broadcasts.
    var offline = service && service.connected ? service.offline : []
    for (var m = 0; m < offline.length; m++) {
      var channel = offline[m]
      var id = "offline:" + channel.source + ":" + channel.channel.id
      rows.push({
        key: "item:" + id,
        kind: "item",
        section: "offline",
        value: {
          item: {
            id: id,
            source: channel.source,
            kind: "offline",
            title: "Offline · open past broadcasts",
            url: channel.url,
            channel: channel.channel
          },
          tracked: true,
          autoOpen: channel.autoOpen
        },
        primaryText: channel.channel.name,
        secondaryText: "Offline · open past broadcasts"
      })
    }
    var playlist = service && service.connected ? service.watchLaterPlaylist : null
    if (playlist && playlist.url) {
      rows.push({
        key: "playlist",
        kind: "playlist",
        section: "saved",
        value: playlist,
        primaryText: playlist.title
          ? "Open “" + playlist.title + "” playlist on YouTube"
          : "Open your watch-later playlist on YouTube",
        secondaryText: ""
      })
    }
    return rows
  }

  function sameRows(a, b) {
    if (a.length !== b.length) return false
    for (var i = 0; i < a.length; i++) {
      var x = a[i]
      var y = b[i]
      if (x.key !== y.key || x.kind !== y.kind || x.section !== y.section
          || x.primaryText !== y.primaryText || x.secondaryText !== y.secondaryText
          || (x.tertiaryText || "") !== (y.tertiaryText || "")) return false
    }
    return true
  }

  function syncRows() {
    if (panelRows && sameRows(panelRows, latestRows)) return
    var byKey = {}
    latestRows.forEach(function(row) { byKey[row.key] = row })
    rowsByKey = byKey
    panelRows = latestRows
  }

  function filterRows(kind) {
    return filterController.filteredModel.filter(function(entry) { return entry.kind === kind })
  }

  // What an empty section says: that its sources haven't reported yet, that
  // they failed, or that there's nothing in it.
  function sectionStatus(section) {
    var statuses = service ? service.sources : []
    var loading = !(service && service.connected)
    var failed = []
    for (var i = 0; i < section.sources.length; i++) {
      var source = section.sources[i]
      var status = statuses.find(function(each) { return each.source === source })
      if (!status) loading = true
      else if (status.state === "error" || status.state === "auth-required")
        failed.push(source === "youtube" ? "YouTube" : "Twitch")
    }
    if (loading) return { loading: true, text: "Loading…" }
    if (failed.length > 0) return { loading: false, text: "Couldn't check " + failed.join(" or ") }
    return { loading: false, text: section.empty }
  }

  // Disabled sources' sections are left out. The rest stay, even when empty,
  // unless a filter is narrowing them down.
  function sectionEnabled(section) {
    if (section.sources.length === 0) return true
    var statuses = service ? service.sources : []
    return section.sources.some(function(source) {
      var status = statuses.find(function(each) { return each.source === source })
      return !status || status.state !== "disabled"
    })
  }

  function buildSections() {
    if (service && !service.connected && service.errorText !== "") return []
    var items = filterRows("item")
    var links = filterRows("playlist")
    return sections.filter(sectionEnabled).map(function(section) {
      var rows = items.filter(function(entry) { return entry.section === section.kind })
      var shown = filterController.filterText || expanded[section.kind]
      var link = links.find(function(entry) { return entry.section === section.kind }) || null
      var status = sectionStatus(section)
      return {
        kind: section.kind,
        title: section.title,
        count: rows.length,
        loading: rows.length === 0 && status.loading,
        emptyText: status.text,
        toggleKey: "toggle:" + section.kind,
        markAllKey: "mark-all:" + section.kind,
        // What "mark all as watched" covers: the section's videos that match
        // the filter, collapsed or not. Watch later has no mark all.
        markable: section.kind === "saved"
          ? []
          : rows.filter(function(entry) { return canMarkWatched(entry.value) }),
        rows: shown ? rows : [],
        // A last row that opens the section's playlist, such as Watch later's.
        link: shown ? link : null
      }
    }).filter(function(section) { return section.count > 0 || section.link || !filterController.filterText })
  }

  function buildNavigationRows() {
    var rows = filteredHeaderActions.concat(filteredActions)
    if (!filterController.filterText)
      rows.push({ key: "toggle:settings", kind: "toggle", section: "settings" })
    rows = rows.concat(shownSettings, filteredAttention)
    for (var i = 0; i < filteredSections.length; i++) {
      var section = filteredSections[i]
      if (!filterController.filterText)
        rows.push({ key: section.toggleKey, kind: "toggle", section: section.kind })
      if (section.markable.length > 0)
        rows.push({ key: section.markAllKey, kind: "mark-all", section: section.kind })
      rows = rows.concat(section.rows)
      if (section.link) rows.push(section.link)
    }
    return rows
  }

  function markAllWatched(kind) {
    if (!service) return
    var section = filteredSections.find(function(each) { return each.kind === kind })
    if (!section) return
    markRowsWatched(section.markable, false)
  }

  function toggleSection(kind) {
    var next = Object.assign({}, expanded)
    next[kind] = !next[kind]
    expanded = next
  }

  // Followed, Upcoming, Watch later and Other uploads open when there's
  // something in them, and start collapsed when there isn't.
  function openingExpanded() {
    var next = Object.assign({}, defaultExpanded)
    var collapsible = ["followed", "upcoming", "saved", "other"]
    for (var i = 0; i < collapsible.length; i++) {
      var kind = collapsible[i]
      next[kind] = panelRows.some(function(entry) {
        return entry.kind === "item" && entry.section === kind
      })
    }
    return next
  }

  function open() {
    now = Date.now()
    expanded = openingExpanded()
    focusedSource = ""
    filterController.reset()
    rowAction = "open"
    actionAnchorKey = ""
    heldSpace = 0
    if (service) {
      service.refreshThumbnails()
      service.refreshStatus()
    }
    controller.show()
    Qt.callLater(function() {
      panelFlick.contentY = 0
      filterController.forceActiveFocus()
    })
  }

  // Opens on Twitch live channels or YouTube uploads, with the first one
  // selected and its section scrolled to the top.
  function openOn(source) {
    var wanted = source === "twitch" ? ["live", "followed"] : ["upload", "other"]
    var expand = source === "twitch" ? ["live"] : ["upload"]
    open()
    focusedSource = source
    var next = Object.assign({}, expanded)
    for (var i = 0; i < expand.length; i++) next[expand[i]] = true
    expanded = next
    Qt.callLater(function() {
      for (var j = 0; j < filteredSections.length; j++) {
        var section = filteredSections[j]
        if (wanted.indexOf(section.kind) < 0) continue
        var first = section.rows.length > 0 ? section.rows[0].key : section.toggleKey
        filterController.cursorIndex = filterController.indexForKey(first)
        var sectionItem = sectionCardFor(section.kind)
        if (sectionItem) {
          var point = sectionItem.mapToItem(contentColumn, 0, 0)
          panelFlick.contentY = Math.max(0, Math.min(point.y, panelFlick.contentHeight - panelFlick.height))
        }
        return
      }
    })
  }

  function toggleSource(source) {
    if (opened && focusedSource === source) close()
    else openOn(source)
  }

  function close() {
    controller.hide()
  }

  function toggle() {
    if (opened) close()
    else open()
  }

  function switchPanel(direction) {
    if (bar && typeof bar.switchPanelFrom === "function")
      return bar.switchPanelFrom(barIdentity, direction)
    return false
  }

  function cursorItem() {
    return itemForEntry(filterController.selectedEntry())
  }

  // Where the pointer last selected a row from. Qt resends hover each frame
  // when rows move under a still pointer, so scrolling or a feed update
  // would otherwise move the selection to whatever row ends up under it.
  property point hoverPoint: Qt.point(-1, -1)

  function hoverSelect(area, mouse, key) {
    hoverSelectAt(area.mapToGlobal(mouse.x, mouse.y), key)
  }

  function hoverSelectAt(point, key) {
    if (point.x === hoverPoint.x && point.y === hoverPoint.y) return
    hoverPoint = point
    filterController.cursorIndex = filterController.indexForKey(key)
  }

  function itemForEntry(entry) {
    if (!entry) return null
    if (entry.kind === "header-action") return actionsHeader
    if (entry.kind === "action") return actionRepeater.itemAt(filteredActions.indexOf(entry))
    if (entry.kind === "attention") return attentionRepeater.itemAt(filteredAttention.indexOf(entry))
    if (entry.section === "settings")
      return entry.kind === "toggle" ? settingsHeading : settingRepeater.itemAt(shownSettings.indexOf(entry))
    var sectionItem = sectionCardFor(entry.section)
    if (!sectionItem) return null
    if (entry.kind === "toggle" || entry.kind === "mark-all") return sectionItem.heading
    if (entry.kind === "playlist") return sectionItem.linkRow
    return sectionItem.rowFor(entry.key)
  }

  function sectionCardFor(kind) {
    return sectionRepeater.itemAt(sections.findIndex(function(section) { return section.kind === kind }))
  }

  function scrollCursorIntoView() {
    var item = cursorItem()
    if (!item) return
    var point = item.mapToItem(contentColumn, 0, 0)
    if (point.y < panelFlick.contentY) panelFlick.contentY = point.y
    else if (point.y + item.height > panelFlick.contentY + panelFlick.height)
      panelFlick.contentY = point.y + item.height - panelFlick.height
  }

  Timer {
    id: revealTimer
    interval: 0
    onTriggered: root.scrollCursorIntoView()
  }

  // The row to hold still when a feed update arrives, and where it was: the
  // one that took the place of the last row to leave, while it's in view, or
  // else the row at the top of the view. As the changed rows are laid out,
  // the view moves by however far that row moved, so it stays put on screen,
  // and a wheel scroll under way carries on from there.
  property var scrollAnchor: null

  // Every item row on screen, in every section.
  function itemRows() {
    var items = []
    for (var i = 0; i < sectionRepeater.count; i++) {
      var card = sectionRepeater.itemAt(i)
      if (card) items = items.concat(card.rowItems())
    }
    return items
  }

  function captureScrollAnchor() {
    scrollAnchor = null
    if (!opened) return
    var rows = navigationRows
    var anchor = null
    var actionAnchor = itemForEntry(rows.find(function(row) { return row.key === actionAnchorKey }))
    if (actionAnchor) {
      var actionY = actionAnchor.mapToItem(contentColumn, 0, 0).y
      if (actionY >= panelFlick.contentY && actionY < panelFlick.contentY + panelFlick.height)
        anchor = { key: actionAnchorKey, item: actionAnchor, y: actionY }
    }
    for (var i = 0; !anchor && i < rows.length; i++) {
      if (isLeaving(rows[i])) continue
      var item = itemForEntry(rows[i])
      if (!item) continue
      var y = item.mapToItem(contentColumn, 0, 0).y
      if (y + item.height <= panelFlick.contentY) continue
      anchor = { key: rows[i].key, item: item, y: y }
    }
    if (!anchor) return
    // Rows still folding away above it finish at once, or holding it still
    // would undo their fold. It's held where it will be once they have.
    itemRows().forEach(function(row) {
      if (!row.leaving || row.height === 0) return
      if (row.mapToItem(contentColumn, 0, 0).y < anchor.y) anchor.y -= row.height
      row.finishFold()
    })
    scrollAnchor = { key: anchor.key, y: anchor.y }
    anchorTimer.restart()
  }

  function restoreScrollAnchor() {
    if (!scrollAnchor) return
    var anchorKey = scrollAnchor.key
    var item = itemForEntry(navigationRows.find(function(row) { return row.key === anchorKey }))
    if (!item) return
    var y = item.mapToItem(contentColumn, 0, 0).y
    panelFlick.shiftBy(y - scrollAnchor.y)
    scrollAnchor.y = y
  }

  Connections {
    target: root.service
    function onItemsAboutToChange() { root.captureScrollAnchor() }
  }

  // Rows lay out over a few passes, so the anchor is kept briefly.
  Timer {
    id: anchorTimer
    interval: 250
    onTriggered: root.scrollAnchor = null
  }

  Timer {
    interval: 60000
    running: root.opened
    repeat: true
    onTriggered: {
      root.now = Date.now()
      if (root.service) root.service.refreshThumbnails()
    }
  }

  function activateAction(index) {
    if (!service) return
    if ((index === 0 || index === 1) && !service.canRecheck) return
    if (index === 0) service.recheck(false)
    else if (index === 1) {
      service.recheck(true)
      close()
    } else if (index === 4) {
      if (service.serviceActionEnabled) service.toggleService()
    } else if (index === 5) service.setAutoOpen(!service.autoOpen)
    else if (index === 6) service.setStartAtLogin(!service.startsAtLogin)
    else {
      service.openUrl(actionUrls[index])
      close()
    }
  }

  // The two settings: whether each is on, can be changed and what it means.
  function switchOn(index) {
    if (!service) return false
    return index === 5 ? service.autoOpen : service.startsAtLogin
  }

  function switchKnown(index) {
    if (!service) return false
    if (index === 5) return service.connected && service.autoOpenKnown
    return service.unit !== null
  }

  function switchDetail(index) {
    if (!service) return ""
    if (index === 5) {
      if (!service.connected) return "Start Up Next to change this"
      if (!service.autoOpenKnown) return "Needs a newer Up Next"
      return service.autoOpen ? "On: channels set to auto-open do when they go live"
        : "Off: channels only open when you ask"
    }
    if (service.unit === null) return "Checking the service"
    return service.startsAtLogin ? "On: starts with your desktop session"
      : "Off: only starts when you start it"
  }

  // Saved items, and any YouTube video, live or not. Twitch streams can't be.
  function canMarkWatched(entry) {
    return entry.item.kind === "saved" || entry.item.source === "youtube"
  }

  // YouTube videos that aren't already saved for later.
  function canWatchLater(entry) {
    return entry.item.source === "youtube" && entry.item.kind !== "saved"
  }

  // Opens the item, leaving the panel open. A video saved in the playlist
  // opens in the playlist, or on its own with Ctrl.
  function activateItem(entry, alone) {
    if (!service) return
    service.openUrl(alone && entry.item.source === "youtube"
      ? "https://www.youtube.com/watch?v=" + entry.item.id.substring("youtube:".length)
      : entry.item.url)
  }

  // A row's actions in the order they sit along it.
  function rowActions(entry) {
    var actions = ["open"]
    if (canWatchLater(entry)) actions.push("save")
    if (canMarkWatched(entry)) actions.push("watched")
    return actions
  }

  // The action the keys are on for this row: the chosen one when the row has
  // it, so a Twitch row between videos keeps the choice for the next video.
  function selectedRowAction(entry) {
    return rowActions(entry).indexOf(rowAction) >= 0 ? rowAction : "open"
  }

  // Left turns a setting off and Right turns it on. On an item, they move
  // along its buttons.
  function adjust(entry, direction) {
    if (entry.kind !== "setting") moveRowAction(entry, direction)
    else if (switchOn(entry.actionIndex) !== (direction > 0)) activateAction(entry.actionIndex)
  }

  function moveRowAction(row, direction) {
    if (row.kind !== "item") return
    var actions = rowActions(row.value)
    var index = actions.indexOf(selectedRowAction(row.value)) + direction
    rowAction = actions[Math.max(0, Math.min(actions.length - 1, index))]
  }

  function runRowAction(row, action, alone) {
    if (action === "save") saveRowForLater(row)
    else if (action === "watched") markRowsWatched([row], true)
    else activateItem(row.value, alone)
  }

  function isLeaving(row) {
    return !!row && leavingRows[row.key] === row.section
  }

  // The first row after this one that isn't leaving too.
  function keyAfter(row) {
    var rows = navigationRows
    var index = rows.findIndex(function(each) { return each.key === row.key })
    for (var i = index + 1; index >= 0 && i < rows.length; i++)
      if (!isLeaving(rows[i])) return rows[i].key
    return ""
  }

  // Folds the rows away. With `anchored`, the row after a single one holds
  // still through the feed update that follows, and takes the cursor if the
  // row had it.
  function leave(rows, anchored) {
    holdSpaceFor(rows)
    if (anchored && rows.length === 1) {
      var nextKey = keyAfter(rows[0])
      actionAnchorKey = nextKey
      if (nextKey !== "" && filterController.cursorKey === rows[0].key)
        filterController.selectIndex(filterController.indexForKey(nextKey))
    }
    var next = Object.assign({}, leavingRows)
    rows.forEach(function(row) { next[row.key] = row.section })
    leavingRows = next
    leavingTimer.restart()
  }

  // Space kept under the list for rows that left while it was scrolled near
  // its end. Without it the list would get shorter than the view reaches, so
  // the view would pull everything above down to fill the gap, putting the
  // row above the one that left under the pointer. It goes as you scroll up.
  property real heldSpace: 0

  function holdSpaceFor(rows) {
    var listHeight = contentColumn.implicitHeight
    if (listHeight <= panelFlick.height) return
    var leaving = 0
    rows.forEach(function(row) {
      var item = itemForEntry(row)
      if (item) leaving += item.height
    })
    var shortfall = panelFlick.contentY + panelFlick.height - (listHeight + heldSpace - leaving)
    if (shortfall > 0) heldSpace += Math.min(shortfall, leaving)
  }

  // Lets go of as much held space as the view no longer reaches.
  function releaseHeldSpace() {
    if (heldSpace <= 0) return
    var reached = panelFlick.contentY + panelFlick.height - contentColumn.implicitHeight
    if (reached < heldSpace) heldSpace = Math.max(0, reached)
  }

  // Forgets rows the feed has caught up on.
  function pruneLeavingRows() {
    var next = {}
    var count = 0
    latestRows.forEach(function(row) {
      if (!isLeaving(row)) return
      next[row.key] = row.section
      count++
    })
    if (count !== Object.keys(leavingRows).length) leavingRows = next
  }

  function markRowsWatched(rows, anchored) {
    if (!service || !service.connected) return
    var markable = rows.filter(function(row) { return canMarkWatched(row.value) && !isLeaving(row) })
    if (markable.length === 0) return
    leave(markable, anchored)
    service.markWatched(markable.map(function(row) { return row.value.item }))
  }

  function saveRowForLater(row) {
    if (!service || !service.connected || !canWatchLater(row.value) || isLeaving(row)) return
    leave([row], true)
    service.watchLater(row.value.item)
  }

  // Rows the feed still lists this long after they folded away come back, as
  // the action must have failed.
  Timer {
    id: leavingTimer
    interval: 20000
    onTriggered: root.leavingRows = ({})
  }

  // What the item menu offers. Channels you don't track yet can be added. A
  // Twitch stream's URL is its channel's, so it gets no separate channel action.
  function itemActions(entry) {
    if (!entry) return []
    var actions = [{ id: "open", label: entry.item.kind === "live" ? "Watch" : "Open" }]
    if (entry.item.channel && entry.item.channel.url && entry.item.channel.url !== entry.item.url)
      actions.push({ id: "channel", label: "Open " + entry.item.channel.name })
    if (entry.tracked !== true && (entry.item.source === "twitch" || entry.item.source === "youtube"))
      actions.push({ id: "add", label: "Add " + entry.item.channel.name + " to your channels" })
    if (canWatchLater(entry))
      actions.push({ id: "save", label: "Watch later" })
    if (canMarkWatched(entry)) actions.push({ id: "watched", label: "Mark as watched" })
    return actions
  }

  signal itemMenuRequested(string key)

  function openItemMenu(row, entry, anchor, x, y) {
    if (!service) return
    menuRow = row
    menuEntry = entry
    var point = anchor.mapToItem(filterController, x, y)
    itemMenu.x = Math.max(0, Math.min(point.x, filterController.width - itemMenu.width))
    itemMenu.y = Math.max(0, Math.min(point.y, filterController.height - itemMenu.implicitHeight))
    itemMenu.open()
  }

  function runItemAction(action) {
    var entry = menuEntry
    var row = menuRow
    itemMenu.close()
    if (!entry || !row || !service) return
    if (action === "channel") service.openUrl(entry.item.channel.url)
    else if (action === "add") service.addChannel(entry.item)
    else runRowAction(row, action, false)
  }

  function activateAttention(status) {
    if (!service || status.state !== "auth-required") return
    service.signIn(status.source)
    close()
  }

  function openPlaylist(playlist) {
    if (!service) return
    service.openUrl(playlist.url)
  }

  function activateEntry(entry, modifiers) {
    if (entry.kind === "action" || entry.kind === "header-action" || entry.kind === "setting")
      activateAction(entry.actionIndex)
    else if (entry.kind === "attention") activateAttention(entry.value)
    // Shift+Enter marks it watched, whichever action the keys are on.
    else if (entry.kind === "item")
      runRowAction(entry, (modifiers & Qt.ShiftModifier) !== 0 ? "watched" : selectedRowAction(entry.value),
        (modifiers & Qt.ControlModifier) !== 0)
    else if (entry.kind === "playlist") openPlaylist(entry.value)
    else if (entry.kind === "toggle") toggleSection(entry.section)
    else if (entry.kind === "mark-all") markAllWatched(entry.section)
  }

  KeyboardPanel {
    id: panel
    anchorItem: root.anchorItem
    owner: root.barIdentity
    bar: root.bar
    open: root.opened
    focusTarget: filterController
    contentWidth: panel.fittedContentWidth(Style.space(560))
    contentHeight: panel.fittedContentHeight(contentColumn.implicitHeight, panel.screenH * 0.8)

    FilterablePanel {
      id: filterController
      anchors.fill: parent
      model: root.panelRows
      navigationModel: root.navigationRows
      // A feed update keeps the view where it is instead of jumping to the
      // selected row.
      onRevealRequested: if (!root.scrollAnchor) revealTimer.restart()
      onActivateRequested: function(entry, modifiers) { root.activateEntry(entry, modifiers) }
      onMenuRequested: function(entry) { if (entry.kind === "item") root.itemMenuRequested(entry.key) }
      onAdjustRequested: function(entry, direction) { root.adjust(entry, direction) }
      onCloseRequested: root.close()
      onTabRequested: function(direction) { root.switchPanel(direction) }
      onRefreshRequested: root.activateAction(0)

      PanelFlickable {
        id: panelFlick
        anchors.fill: parent
        contentWidth: width
        contentHeight: contentColumn.implicitHeight + root.heldSpace
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        flickableDirection: Flickable.VerticalFlick
        interactive: contentHeight > height
        ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }
        // Scrolling moves on from the row that last slid into place.
        onMovementStarted: root.actionAnchorKey = ""
        onContentYChanged: root.releaseHeldSpace()

        Column {
          id: contentColumn
          width: panelFlick.width
          spacing: Style.space(12)
          onPositioningComplete: root.restoreScrollAnchor()

          PanelHeader {
            title: "Up Next"
            meta: {
              if (!root.service) return "Up Next is unavailable"
              var lines = root.service.controlError ? [root.service.controlError] : []
              return lines.concat(root.service.serviceState === "running"
                ? root.service.issues.concat([root.service.summary])
                : [root.service.statusText]).join(" · ")
            }
            detail: {
              if (!root.service || root.service.serviceState === "unavailable") return "OFFLINE"
              if (root.service.serviceState !== "running")
                return root.service.serviceState.toUpperCase()
              return root.service.issues.length > 0 || root.service.controlError
                ? "ATTENTION" : "CONNECTED"
            }
            foreground: root.contentForeground
            look: root.look
            fontFamily: root.contentFontFamily
            iconOpacity: root.service && root.service.connected ? 1 : 0.5
            iconComponent: Component {
              Image {
                source: Qt.resolvedUrl("logo.svg")
                width: Style.font.display * 1.4
                height: width
                sourceSize.width: width * 2
                sourceSize.height: height * 2
                fillMode: Image.PreserveAspectFit
                smooth: true
              }
            }
          }

          PanelCard {
            visible: root.showActions
            look: root.look

            SectionHeading {
              id: actionsHeader
              title: filterController.filterText || "Actions"
              foreground: root.contentForeground
              fontFamily: root.contentFontFamily
              look: root.look
              trailingControl: Component {
                Row {
                  spacing: Style.space(4)

                  Repeater {
                    model: root.filteredHeaderActions.filter(function(entry) { return entry.actionIndex !== 4 })

                    PanelActionButton {
                      radius: height / 2
                      required property var modelData
                      anchors.verticalCenter: parent.verticalCenter
                      enabled: root.service && root.service.canRecheck
                      iconText: root.actionIcons[modelData.actionIndex]
                      tooltipText: modelData.primaryText
                      foreground: root.contentForeground
                      fontFamily: root.contentFontFamily
                      hasCursor: filterController.cursorIndex === filterController.indexForKey(modelData.key)
                      onHovered: function(hovered) {
                        if (hovered) filterController.cursorIndex = filterController.indexForKey(modelData.key)
                      }
                      onClicked: root.activateAction(modelData.actionIndex)
                    }
                  }

                  // Stop or Start, which shows that it's waiting.
                  Repeater {
                    model: root.filteredHeaderActions.filter(function(entry) { return entry.actionIndex === 4 })

                    PanelButton {
                      required property var modelData
                      anchors.verticalCenter: parent.verticalCenter
                      variant: "plain"
                      pending: !!root.service && (root.service.serviceState === "starting"
                        || root.service.serviceState === "stopping")
                      // A disabled button dims rather than pulses.
                      enabled: !!root.service && (root.service.serviceActionEnabled || pending)
                      icon: root.actionIcons[modelData.actionIndex]
                      iconSize: Style.font.icon
                      tooltipText: root.service && root.service.controlBusy && !root.service.canStop
                        ? "Starting Up Next" : modelData.primaryText
                      foreground: root.service && root.service.canStop
                        ? (root.bar ? root.bar.urgent : Commons.Color.urgent)
                        : root.contentForeground
                      fontFamily: root.contentFontFamily
                      look: root.look
                      hasCursor: filterController.cursorIndex === filterController.indexForKey(modelData.key)
                      onHovered: function(hovered) {
                        if (hovered) filterController.cursorIndex = filterController.indexForKey(modelData.key)
                      }
                      onClicked: root.activateAction(modelData.actionIndex)
                    }
                  }
                }
              }
            }

            Repeater {
              id: actionRepeater
              model: root.filteredActions

              PanelRow {
                required property var modelData
                required property int index
                // Open live needs the daemon, and waits for a recheck under way.
                readonly property bool unavailable: modelData.actionIndex === 1
                  && !(root.service && root.service.canRecheck)
                primaryColor: unavailable ? look.muted : foreground
                iconColor: primaryColor
                controller: filterController
                entryKey: modelData.key
                showDivider: index > 0
                look: root.look
                foreground: root.contentForeground
                fontFamily: root.contentFontFamily
                icon: root.actionIcons[modelData.actionIndex]
                primaryText: root.actionLabels[modelData.actionIndex]
                secondaryText: unavailable && !(root.service && root.service.connected)
                  ? "Start Up Next to use this" : ""
                onActivated: root.activateAction(modelData.actionIndex)
              }
            }
          }

          PanelCard {
            visible: root.filteredSettings.length > 0
            look: root.look

            SectionHeading {
              id: settingsHeading
              title: "Settings" + (filterController.filterText
                ? " · " + root.filteredSettings.length + " MATCHING" : "")
              foreground: root.contentForeground
              fontFamily: root.contentFontFamily
              look: root.look
              collapsible: !filterController.filterText
              expanded: root.settingsShown
              toggleHasCursor: filterController.cursorIndex === filterController.indexForKey("toggle:settings")
              onToggleHovered: function(point) { root.hoverSelectAt(point, "toggle:settings") }
              onToggleRequested: root.toggleSection("settings")
            }

            Repeater {
              id: settingRepeater
              model: root.shownSettings

              SettingRow {
                id: settingRow
                required property var modelData
                required property int index
                controller: filterController
                entryKey: modelData.key
                showDivider: index > 0
                look: root.look
                foreground: root.contentForeground
                fontFamily: root.contentFontFamily
                label: root.actionLabels[modelData.actionIndex]
                description: root.switchDetail(modelData.actionIndex)

                ToggleSwitch {
                  rounded: true
                  // Left out rather than guessed while the state isn't known.
                  visible: root.switchKnown(settingRow.modelData.actionIndex)
                  checked: root.switchOn(settingRow.modelData.actionIndex)
                  // The login switch waits for a start or stop under way.
                  busy: settingRow.modelData.actionIndex === 6 && !!root.service && root.service.controlBusy
                  opacity: busy ? 0.4 : 1
                  foreground: root.contentForeground
                  onToggled: root.activateAction(settingRow.modelData.actionIndex)
                }
              }
            }
          }

          PanelCard {
            visible: root.filteredAttention.length > 0
            look: root.look

            SectionHeading {
              title: "NEEDS ATTENTION"
              foreground: root.bar ? root.bar.urgent : Commons.Color.urgent
              fontFamily: root.contentFontFamily
              look: root.look
            }

            Repeater {
              id: attentionRepeater
              model: root.filteredAttention

              PanelRow {
                required property var modelData
                required property int index
                controller: filterController
                entryKey: modelData.key
                showDivider: index > 0
                look: root.look
                foreground: root.contentForeground
                fontFamily: root.contentFontFamily
                icon: root.sourceIcon(modelData.value.source)
                iconColor: root.sourceColor(modelData.value.source)
                primaryText: modelData.value.state === "auth-required"
                  ? "Sign in to " + modelData.value.source
                  : modelData.value.source + " failed"
                secondaryText: String(modelData.value.message || "")
                onActivated: root.activateAttention(modelData.value)
              }
            }
          }

          // One card per kind of section, kept for as long as the panel is,
          // so a feed update changes what's in them rather than rebuilding
          // them. A section the filter or a disabled source leaves out hides.
          Repeater {
            id: sectionRepeater
            model: root.sections

            PanelCard {
              id: sectionCard
              required property var modelData
              readonly property alias heading: sectionHeading
              readonly property alias linkRow: sectionLink
              readonly property var section: root.sectionsByKind[modelData.kind] || ({
                kind: modelData.kind, title: modelData.title, count: 0, loading: false, emptyText: "",
                toggleKey: "toggle:" + modelData.kind, markAllKey: "mark-all:" + modelData.kind,
                markable: [], rows: [], link: null
              })
              visible: root.sectionsByKind[modelData.kind] !== undefined
              look: root.look

              function rowItems() {
                var items = []
                for (var i = 0; i < rowRepeater.count; i++) {
                  var row = rowRepeater.itemAt(i)
                  if (row) items.push(row)
                }
                return items
              }

              function rowFor(key) {
                for (var i = 0; i < rowRepeater.count; i++) {
                  var row = rowRepeater.itemAt(i)
                  if (row && row.key === key) return row
                }
                return null
              }

              // Brings the rows in line with the section's, by key: rows that
              // stay keep their place on screen and update in place, and only
              // the ones that came or went are added or removed.
              function syncRowModel() {
                var rows = section.rows
                var wanted = {}
                rows.forEach(function(row) { wanted[row.key] = true })
                for (var i = rowModel.count - 1; i >= 0; i--)
                  if (!wanted[rowModel.get(i).key]) rowModel.remove(i)
                for (var j = 0; j < rows.length; j++) {
                  var at = -1
                  for (var k = j; k < rowModel.count; k++) {
                    if (rowModel.get(k).key === rows[j].key) {
                      at = k
                      break
                    }
                  }
                  if (at < 0) rowModel.insert(j, { key: rows[j].key })
                  else if (at !== j) rowModel.move(at, j, 1)
                }
              }

              onSectionChanged: syncRowModel()
              Component.onCompleted: syncRowModel()

              ListModel {
                id: rowModel
              }

              SectionHeading {
                id: sectionHeading
                title: sectionCard.section.title
                  + (sectionCard.section.loading ? "" : " · " + sectionCard.section.count)
                  + (filterController.filterText ? " MATCHING" : "")
                foreground: root.contentForeground
                fontFamily: root.contentFontFamily
                look: root.look
                collapsible: !filterController.filterText
                expanded: root.expanded[sectionCard.section.kind] === true
                toggleHasCursor: filterController.cursorIndex === filterController.indexForKey(sectionCard.section.toggleKey)
                onToggleHovered: function(point) { root.hoverSelectAt(point, sectionCard.section.toggleKey) }
                onToggleRequested: root.toggleSection(sectionCard.section.kind)
                trailingControl: sectionCard.section.markable.length > 0 ? markAllButton : null

                Component {
                  id: markAllButton
                  PanelActionButton {
                    radius: height / 2
                    iconText: "󰄬"
                    tooltipText: "Mark all " + sectionCard.section.markable.length
                      + (filterController.filterText ? " matching" : "") + " as watched"
                    foreground: root.contentForeground
                    fontFamily: root.contentFontFamily
                    hasCursor: filterController.cursorIndex === filterController.indexForKey(sectionCard.section.markAllKey)
                    onHovered: function(hovered) {
                      if (hovered) filterController.cursorIndex = filterController.indexForKey(sectionCard.section.markAllKey)
                    }
                    onClicked: root.markAllWatched(sectionCard.section.kind)
                  }
                }
              }

              Repeater {
                id: rowRepeater
                model: rowModel
                delegate: itemDelegate
              }

              EmptyState {
                visible: sectionCard.section.count === 0 && root.expanded[sectionCard.section.kind] === true
                text: sectionCard.section.emptyText
                look: root.look
                foreground: root.contentForeground
                fontFamily: root.contentFontFamily
              }

              PanelRow {
                id: sectionLink
                readonly property var link: sectionCard.section.link
                visible: link !== null
                controller: filterController
                entryKey: link ? link.key : ""
                showDivider: sectionCard.section.count > 0
                look: root.look
                foreground: root.contentForeground
                fontFamily: root.contentFontFamily
                icon: root.sourceIcon("youtube")
                iconColor: root.sourceColor("youtube")
                primaryText: link ? String(link.primaryText) : ""
                onActivated: if (link) root.openPlaylist(link.value)
              }
            }
          }

          Component {
            id: itemDelegate

            Item {
              id: itemSurface
              required property string key
              required property int index
              // The row, looked up by key, so a feed update that changes it
              // updates this one in place. A row the feed has just dropped
              // keeps its last copy while it's being removed.
              property var modelData: root.rowsByKey[key]
              readonly property var latestRow: root.rowsByKey[key]
              onLatestRowChanged: if (latestRow) modelData = latestRow
              // The latest feed's copy, so viewer counts and auto-open
              // changes show without the row being rebuilt.
              readonly property var entry: (root.service && root.service.entriesById[modelData.value.item.id]) || modelData.value
              readonly property var item: entry.item
              readonly property bool live: item.kind === "live"
              readonly property var thumbnail: root.service ? root.service.thumbnailFor(item) : null
              readonly property bool markable: root.canMarkWatched(entry)
              readonly property bool saveable: root.canWatchLater(entry)
              readonly property bool hasCursor: filterController.cursorIndex === filterController.indexForKey(modelData.key)
              // What Enter does on the row when the cursor is on it: open it,
              // or press one of its buttons, which is lit instead of the row.
              readonly property string keyAction: hasCursor ? root.selectedRowAction(entry) : ""
              readonly property bool leaving: root.isLeaving(modelData)
              // 0 while the row shows, 1 once it has folded away.
              property real folded: 0
              // Set by the section's card
              property real indent: 0
              width: parent ? parent.width : implicitWidth
              implicitHeight: Math.round(Math.max(root.look.controlHeight + Style.space(8), itemRow.implicitHeight + Style.space(16)) * (1 - folded))
              opacity: 1 - folded
              clip: folded > 0
              // A leaving row takes no more clicks, so a quick second click
              // lands on the row sliding into its place.
              enabled: !leaving

              Component.onCompleted: {
                // From here on the row follows latestRow, which keeps the last
                // copy rather than going empty when the row is dropped.
                modelData = latestRow
                // A row added while it's leaving starts folded.
                if (leaving) folded = 1
              }

              function finishFold() {
                foldAnimation.stop()
                folded = 1
              }
              onLeavingChanged: {
                if (leaving) foldAnimation.restart()
                else {
                  foldAnimation.stop()
                  folded = 0
                }
              }

              NumberAnimation {
                id: foldAnimation
                target: itemSurface
                property: "folded"
                to: 1
                duration: Style.duration(180)
                easing.type: Easing.OutCubic
              }

              CursorSurface {
                id: surface
                x: itemSurface.indent
                width: itemSurface.width - itemSurface.indent * 2
                height: itemSurface.height
                radius: root.look.rowRadius
                hasCursor: itemSurface.keyAction === "open"
                foreground: root.contentForeground
                accent: itemSurface.live ? root.sourceColor(itemSurface.item.source) : root.contentForeground
              }

              Rectangle {
                visible: itemSurface.index > 0 && !itemSurface.hasCursor
                x: surface.x
                width: surface.width
                height: 1
                color: root.look.line
              }

              Row {
                id: itemRow
                // Above the row's MouseArea, so the watch later and watched
                // buttons get their clicks. Everything else lets clicks through.
                z: 1
                anchors.left: surface.left
                anchors.right: surface.right
                anchors.verticalCenter: surface.verticalCenter
                anchors.leftMargin: Style.space(8)
                anchors.rightMargin: Style.space(8)
                spacing: Style.space(10)

                Item {
                  width: Style.space(64)
                  height: Math.round(width * 9 / 16)
                  clip: true

                  Rectangle {
                    anchors.fill: parent
                    color: root.look.line
                    radius: Style.space(4)
                  }

                  Image {
                    id: itemThumbnail
                    anchors.fill: parent
                    source: itemSurface.thumbnail ? itemSurface.thumbnail.source : ""
                    // The same width the service decodes at, so this shares
                    // its image instead of decoding the full size.
                    sourceSize.width: root.service ? root.service.thumbnailWidth : 160
                    asynchronous: true
                    cache: true
                    fillMode: Image.PreserveAspectCrop
                  }

                  Text {
                    anchors.fill: parent
                    visible: itemThumbnail.status !== Image.Ready
                    text: root.sourceIcon(itemSurface.item.source)
                    color: root.sourceColor(itemSurface.item.source)
                    font.family: root.contentFontFamily
                    font.pixelSize: Style.font.icon
                    horizontalAlignment: Text.AlignHCenter
                    verticalAlignment: Text.AlignVCenter
                  }
                }

                Column {
                  id: itemColumn
                  anchors.verticalCenter: parent.verticalCenter
                  width: Math.max(0, parent.width - Style.space(124)
                    - (itemSurface.saveable ? watchLaterButton.width + itemRow.spacing : 0)
                    - (itemSurface.markable ? watchedButton.width + itemRow.spacing : 0))
                  spacing: Style.space(2)

                  Text {
                    width: parent.width
                    text: String(itemSurface.modelData.primaryText || "")
                    color: root.contentForeground
                    font.family: root.contentFontFamily
                    font.pixelSize: Style.font.body
                    font.bold: itemSurface.live && itemSurface.entry.tracked
                    elide: Text.ElideRight
                  }

                  Text {
                    width: parent.width
                    visible: text !== ""
                    text: String(itemSurface.modelData.secondaryText || "")
                    color: root.look.muted
                    font.family: root.contentFontFamily
                    font.pixelSize: Style.font.caption
                    elide: Text.ElideRight
                  }

                  Text {
                    width: parent.width
                    visible: text !== ""
                    text: root.detailFor(itemSurface.entry, root.now)
                    color: root.look.muted
                    font.family: root.contentFontFamily
                    font.pixelSize: Style.font.caption
                    elide: Text.ElideRight
                  }
                }

                Text {
                  anchors.verticalCenter: parent.verticalCenter
                  width: Style.space(20)
                  text: itemSurface.entry.autoOpen === true ? "󰉁" : root.sourceIcon(itemSurface.item.source)
                  color: itemSurface.entry.autoOpen === true
                    ? root.look.muted
                    : root.sourceColor(itemSurface.item.source)
                  font.family: root.contentFontFamily
                  font.pixelSize: Style.font.caption
                  horizontalAlignment: Text.AlignHCenter
                }

                PanelActionButton {
                  radius: height / 2
                  id: watchLaterButton
                  size: root.rowButtonSize
                  visible: itemSurface.saveable
                  hasCursor: itemSurface.keyAction === "save"
                  anchors.verticalCenter: parent.verticalCenter
                  iconText: "󰅐"
                  tooltipText: "Watch later"
                  foreground: root.contentForeground
                  fontFamily: root.contentFontFamily
                  onClicked: root.saveRowForLater(itemSurface.modelData)
                }

                PanelActionButton {
                  radius: height / 2
                  id: watchedButton
                  size: root.rowButtonSize
                  visible: itemSurface.markable
                  hasCursor: itemSurface.keyAction === "watched"
                  anchors.verticalCenter: parent.verticalCenter
                  iconText: "󰄬"
                  tooltipText: "Mark as watched"
                  foreground: root.contentForeground
                  fontFamily: root.contentFontFamily
                  onClicked: root.markRowsWatched([itemSurface.modelData], true)
                }
              }

              MouseArea {
                id: itemHover
                anchors.fill: surface
                hoverEnabled: true
                acceptedButtons: Qt.LeftButton | Qt.RightButton
                cursorShape: Qt.PointingHandCursor
                onPositionChanged: function(mouse) { root.hoverSelect(itemHover, mouse, itemSurface.modelData.key) }
                onClicked: function(mouse) {
                  if (mouse.button === Qt.RightButton)
                    root.openItemMenu(itemSurface.modelData, itemSurface.entry, itemSurface, mouse.x, mouse.y)
                  else root.activateItem(itemSurface.entry, (mouse.modifiers & Qt.ControlModifier) !== 0)
                }
              }

              Connections {
                target: root
                function onItemMenuRequested(key) {
                  if (key === itemSurface.modelData.key)
                    root.openItemMenu(itemSurface.modelData, itemSurface.entry, itemSurface, Style.space(80), itemSurface.height)
                }
              }
            }
          }

          EmptyState {
            visible: filterController.count === 0 || (root.filteredSections.length === 0 && !filterController.filterText)
            text: filterController.filterText
              ? "No matches for “" + filterController.filterText + "”"
              : (root.service && (root.service.statusText || root.service.errorText)
                || "Nothing to watch")
            look: root.look
            foreground: root.contentForeground
            fontFamily: root.contentFontFamily
            fontSize: Style.font.body
            horizontalAlignment: Text.AlignHCenter
          }
        }
      }

      Popup {
        id: itemMenu
        readonly property var menuBorderSpec: Border.localOrSurfaceSpec("popups", "border", Commons.Color.popups.border, Commons.Color.popups.border, Style.normalBorderWidth)
        width: Style.space(260)
        implicitHeight: itemMenu.contentItem.contentHeight + topPadding + bottomPadding
        padding: Style.spacing.hairline
        leftPadding: Border.left(menuBorderSpec) + Style.spacing.hairline
        rightPadding: Border.right(menuBorderSpec) + Style.spacing.hairline
        topPadding: Border.top(menuBorderSpec) + Style.spacing.hairline
        bottomPadding: Border.bottom(menuBorderSpec) + Style.spacing.hairline
        focus: true

        background: BorderSurface {
          color: Commons.Color.popups.background
          borderSpec: itemMenu.menuBorderSpec
          radius: Style.space(8)
        }

        onOpened: {
          itemMenu.contentItem.currentIndex = 0
          itemMenu.contentItem.forceActiveFocus()
        }
        onClosed: {
          root.menuEntry = null
          root.menuRow = null
          filterController.forceActiveFocus()
        }

        // No id here: an id on a Popup's contentItem makes qmllint hang, so
        // the list is reached through itemMenu.contentItem.
        contentItem: ListView {
          implicitHeight: contentHeight
          interactive: false
          model: root.itemActions(root.menuEntry)
          currentIndex: 0

          Keys.priority: Keys.BeforeItem
          Keys.onPressed: function(event) {
            if (event.key === Qt.Key_Escape || event.key === Qt.Key_Menu) {
              itemMenu.close()
              event.accepted = true
            } else if (event.key === Qt.Key_Down || event.text === "j") {
              itemMenu.contentItem.currentIndex = Math.min(itemMenu.contentItem.count - 1, itemMenu.contentItem.currentIndex + 1)
              event.accepted = true
            } else if (event.key === Qt.Key_Up || event.text === "k") {
              itemMenu.contentItem.currentIndex = Math.max(0, itemMenu.contentItem.currentIndex - 1)
              event.accepted = true
            } else if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
              if (itemMenu.contentItem.currentIndex >= 0) root.runItemAction(itemMenu.contentItem.model[itemMenu.contentItem.currentIndex].id)
              event.accepted = true
            }
          }

          delegate: Rectangle {
            required property var modelData
            required property int index
            width: itemMenu.contentItem.width
            height: Style.spacing.popupRowHeight
            color: index === itemMenu.contentItem.currentIndex
              ? Style.hoverFillFor(root.contentForeground, root.contentForeground)
              : "transparent"

            Text {
              textFormat: Text.PlainText
              anchors.left: parent.left
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              anchors.leftMargin: Style.spacing.controlPaddingX
              anchors.rightMargin: Style.spacing.controlPaddingX
              text: parent.modelData.label
              color: root.contentForeground
              font.family: root.contentFontFamily
              font.pixelSize: Style.font.body
              elide: Text.ElideRight
            }

            MouseArea {
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onPositionChanged: itemMenu.contentItem.currentIndex = parent.index
              onClicked: root.runItemAction(parent.modelData.id)
            }
          }
        }
      }
    }
  }
}
