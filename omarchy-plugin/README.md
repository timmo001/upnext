# Up Next for Omarchy

An Omarchy bar widget and panel for [Up Next][upnext]. It shows Twitch live
channels, YouTube uploads and live streams, and your watch-later queue in one
feed, and opens or marks them watched.

## Requirements

- Omarchy Quattro
- `upnext` on `PATH`, with `upnext.service` running

The daemon owns credentials, channels and notifications. Follow the
[Up Next configuration guide][setup] before enabling this plugin.

## Install

Review the repository, then add the plugin:

```bash
omarchy plugin add https://github.com/timmo001/omarchy-upnext.git
```

Accept the prompt to enable the plugin during installation.

For an unattended install from a repository you already trust:

```bash
omarchy plugin add https://github.com/timmo001/omarchy-upnext.git \
  --enable --yes
```

## Use

The widget shows Twitch live, YouTube live and new upload counts in their
source colours. Zero counts are hidden, and the widget hides when all three
are.

Select the widget to open its panel. Live channels from `channels.yml` come
first, in that file's order, then other followed channels by viewers. Uploads
from your YouTube channels come before uploads from other subscriptions, which
start collapsed. Type to filter, use Up and Down to move through
the list, press Enter to open the selected item, and press Escape to clear the
filter or close the panel. A video in the watch-later playlist opens in the
playlist; press Ctrl+Enter, or Ctrl-click, to open it on its own. Click a
YouTube video's clock to save it to watch later, or its checkmark to mark it
watched; saved items have the checkmark too. The row folds away at once and the
next one slides into its place. Left and Right move between a row and its
buttons, and after Enter the cursor stays on the same button of the next row.
Shift+Enter marks the selected video watched. The checkmark on a section
heading marks the whole section watched. Right-click an item, or press the
Menu key or Shift+F10, to
open it or its channel, add the channel to your channels, save a YouTube video
to watch later or mark it watched. Saving moves the video into Watch later, out
of its other section. With a watch-later playlist set, the last row of Watch
later opens it on YouTube.
Press Ctrl+R to recheck every source.

Middle-click the widget to recheck. Right-click it to stop Up Next, or to start
it when it's stopped. The panel's header button does the same.

The panel's **Settings**, folded until you open it, holds two switches. Left and
Right turn one off or on, and Enter toggles it:

- **Open live channels by itself**: off stops every channel opening as it goes
  live, including ones set to auto-open. **Open live auto-open channels** and
  `upnext recheck --open` still open them. The daemon keeps the setting, so the
  switch needs it running.
- **Start at login**: off stops `upnext.service` starting with your desktop
  session, and you can still start it from the panel. It works while the daemon
  is stopped, and package upgrades keep it. If you've masked the unit, starting
  it from the panel removes the mask and leaves this off.

The plugin follows `upnext watch --json`, so the panel updates as soon as the
feed changes. While the daemon is stopped, it looks every five seconds for the
service or its socket, and connects once it's started by any route.
Live previews refresh when the panel opens and every minute while it stays
open. Each item keeps its last loaded image until a replacement loads.

The plugin exposes the `timmo.upnext` shell IPC target with `recheck`,
`start`, `stop`, `open`, `close`, `show`, `hide`, `toggle`, `twitch` and
`youtube` methods. `twitch` opens the panel on live channels and `youtube` on
new uploads, and each closes the panel if it's already there. Bind them to keys:

```bash
omarchy-shell timmo.upnext twitch
omarchy-shell timmo.upnext youtube
```

## Settings

- `primaryOnly`: show the widget only on the selected output
- `primaryOutput`: optional output name used when `primaryOnly` is enabled;
  the first available output is used when this is empty or unavailable
- `revealOnHover`: reveal the normally hidden widget while hovering the bar
- `maxCounts`: how many counts the widget shows, from 1 to 2; YouTube live
  streams and new uploads share one count, which drops off first

Credentials, channels, auto-open, polling and notifications stay in Up Next's
`~/.config/upnext/config.yml` and `channels.yml`. They are not plugin settings.

## Update

```bash
omarchy plugin update timmo.upnext
```

## Remove

```bash
omarchy plugin remove timmo.upnext
```

Removing the plugin does not remove Up Next or its configuration.

## Validate from source

```bash
omarchy plugin validate .
```

## Security

This plugin runs unsandboxed inside `omarchy-shell` when enabled. Review its
source before installing it.

The plugin runs these local commands:

```text
upnext watch --json
upnext recheck [--open]
upnext auto-open on|off
upnext watched <id>
upnext auth <source>
bash service.sh status|start|stop|login-on|login-off
xdg-open <URL>
omarchy-launch-webapp <URL>
```

`service.sh` reads and controls `upnext.service` with `systemctl --user`
(`show`, `start`, `stop`, `reset-failed`, `unmask`, `enable` and
`daemon-reload`). Turning **Start at login** off links
`~/.config/systemd/user/graphical-session.target.wants/upnext.service` to
`/dev/null`; turning it on removes that link.

The daemon, not the plugin, holds tokens and API keys, talks to Twitch and
YouTube, sends notifications and applies auto-open rules. The plugin opens the
URLs you select and loads thumbnails from Twitch and YouTube's public image
hosts. It does not read credentials, write Omarchy configuration, run
privileged commands, or install software.

[upnext]: https://upnext.timmo.dev
[setup]: https://upnext.timmo.dev/setup/twitch
