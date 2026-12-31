---
title: Running Up Next
description: Run Up Next as a systemd user service, read its logs and keep it running.
---

`upnext serve` keeps the feed. Every other command needs it running, so it normally runs as a systemd user service.

## User service

The packages install `upnext.service` as a user unit. It starts with your desktop session (`graphical-session.target`), after the compositor has passed variables such as `WAYLAND_DISPLAY` and `OMARCHY_HOST` to systemd, so it can open streams in a browser. It doesn't run in a session without a desktop, such as SSH. The Arch package enables it for every user's future desktop sessions. To start it now, or after installing a `.deb` or `.rpm`:

```bash
systemctl --user daemon-reload
systemctl --user enable --now upnext.service
```

Check it's running:

```bash
systemctl --user status upnext.service
journalctl --user -u upnext.service -f
```

A healthy start logs `Listening` with the socket path. The service restarts 5 seconds after it fails.

## Stop and start at login

The [Omarchy panel](/omarchy) stops and starts the service, and the **Start at login** switch in its **Settings** turns off starting with your desktop session while still letting you start it by hand. The switch links `~/.config/systemd/user/graphical-session.target.wants/upnext.service` to `/dev/null`, which package upgrades leave alone. Without the panel, do the same:

```bash
mkdir -p ~/.config/systemd/user/graphical-session.target.wants
ln -sfn /dev/null ~/.config/systemd/user/graphical-session.target.wants/upnext.service
systemctl --user daemon-reload
```

To turn it back on, delete that link and run `systemctl --user daemon-reload`. `systemctl --user disable` alone does nothing with the Arch package, which enables the service for every user.

## Opening channels by itself

Channels with `open: true` open in your browser as they go live. After the computer wakes, Up Next checks straight away, so a channel that went live while it slept opens then. To stop every channel opening by itself:

```bash
upnext auto-open off
```

`upnext auto-open on` turns it back on, and `upnext auto-open` prints which it is. The daemon keeps the setting across restarts. Channels still open when you ask, with `upnext recheck --open`.

## Upgrades

The Arch package restarts a running service after an upgrade, so it uses the new binary straight away. For other installs, restart it yourself:

```bash
systemctl --user restart upnext.service
```

Watchers, such as `upnext watch`, exit when the daemon restarts. Run them under something that restarts them, such as a panel's restart interval or a systemd unit.

## Run in the foreground

To troubleshoot, stop the service and run the daemon in a terminal with debug logs:

```bash
systemctl --user stop upnext.service
upnext serve --log-level debug
```

Use `--socket` to run a second daemon beside the service, for example with a different config:

```bash
XDG_CONFIG_HOME=/tmp/upnext-test upnext serve --socket /tmp/upnext-test.sock
upnext feed --socket /tmp/upnext-test.sock
```

## Install the unit by hand

When you build from source, copy the unit and point `ExecStart` at your binary:

```bash
mkdir -p ~/.config/systemd/user
cp .scripts/linux/upnext.service ~/.config/systemd/user/
sed -i "s#/usr/bin/upnext#$(command -v upnext)#" ~/.config/systemd/user/upnext.service
systemctl --user daemon-reload
systemctl --user enable --now upnext.service
```
