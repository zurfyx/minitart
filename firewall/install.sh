#!/bin/sh
# Lets a VM reach this Mac for DNS, and for nothing else (D21).
#
#   sudo sh firewall/install.sh
#
# Softnet keeps a VM off the home network, and lets it reach one address of the Mac: the
# gateway of the VM's own little network. Whatever the Mac serves to every network (AirPlay,
# Kerberos, Handoff) answers there too. This closes that, with macOS's own firewall, pf.
#
# It writes two files and changes nothing else:
#   /etc/pf.anchors/minitart                                the rules
#   /Library/LaunchDaemons/sh.rovira.minitart.firewall.plist  loads them at every boot
# The rules go in an anchor under "com.apple/*", which macOS's own /etc/pf.conf already
# evaluates, so that file is not touched and a macOS update does not undo this.
#
# On macOS's own shared network the Mac answers DHCP, and this drops the question: a VM of your
# own there is expected to get no address. docs/setup.md, "A VM of your
# own gets no address", says how to go back.
#
# Undo it with: sudo sh firewall/uninstall.sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "Run it with sudo: sudo sh $0" >&2
  exit 1
fi

ANCHOR=/etc/pf.anchors/minitart
NAME=com.apple/251.minitart
DAEMON=/Library/LaunchDaemons/sh.rovira.minitart.firewall.plist
NEW=$(mktemp)
trap 'rm -f "$NEW"' EXIT

# Every VM gets a network of its own, and macOS names their interfaces as they come:
# bridge100, bridge101, and so on, the lowest free one each time. minitart never runs more
# than twenty-eight VMs at once (src/settings.ts counts against this list); thirty-two
# names leave room. A rule for an interface that does not exist yet waits for it.
{
  echo "# minitart firewall v2. Written by firewall/install.sh; do not edit, run it again."
  echo "# A VM reaches this Mac for DNS, and for nothing else."
  n=100
  while [ "$n" -le 131 ]; do
    # What the Mac starts toward a VM is its own business, and its answers come back.
    echo "pass  out quick on bridge$n keep state"
    # DNS, which macOS answers at the VM's gateway. DHCP never reaches the Mac: Softnet
    # answers it itself (0.24 and later, which doctor requires).
    echo "pass  in quick on bridge$n proto { udp tcp } from any to (bridge$n) port 53"
    # Everything else addressed to the Mac on this network: to it, to all, to groups.
    echo "block in quick on bridge$n from any to { (bridge$n), (bridge$n:broadcast), 255.255.255.255, 224.0.0.0/4, ff00::/8 }"
    n=$((n + 1))
  done
} > "$NEW"

# Nothing is installed unless pf accepts the rules.
if ! /sbin/pfctl -n -a "$NAME" -f "$NEW" 2>/dev/null; then
  echo "pf does not accept the rules on this macOS; nothing was changed:" >&2
  /sbin/pfctl -n -a "$NAME" -f "$NEW" >&2 || true
  exit 1
fi

# The daemon's file comes last, once the rules are loaded: it is what minitart takes for a rule
# that works. Whatever stops this halfway, minitart then starts no VM.
rm -f "$DAEMON"
install -m 644 -o root -g wheel "$NEW" "$ANCHOR"

# Loaded now, before launchd is told, so the two never load the same anchor at once. pfctl
# always warns on stderr that -f could flush the system's rules; with -a it touches only
# this anchor, so the warning is dropped and the exit status is what counts.
/sbin/pfctl -E 2>/dev/null || true
if ! /sbin/pfctl -a "$NAME" -f "$ANCHOR" 2>/dev/null; then
  echo "pf did not load the rules:" >&2
  /sbin/pfctl -a "$NAME" -f "$ANCHOR" >&2 || true
  exit 1
fi
RULES=$(/sbin/pfctl -a "$NAME" -sr 2>/dev/null | wc -l | tr -d ' ')
if [ "$RULES" -eq 0 ]; then
  echo "pf shows no rules in $NAME. Nothing is being blocked." >&2
  exit 1
fi

cat > "$NEW" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>sh.rovira.minitart.firewall</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>/sbin/pfctl -E; /sbin/pfctl -a $NAME -f $ANCHOR</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
PLIST
install -m 644 -o root -g wheel "$NEW" "$DAEMON"
launchctl bootout system/sh.rovira.minitart.firewall 2>/dev/null || true
launchctl bootstrap system "$DAEMON"

echo "Installed: $RULES rules loaded in $NAME."
echo "Your own VMs on macOS's shared network are expected to get no address behind it: https://minitart.dev/docs/setup#a-vm-of-your-own-gets-no-address"
