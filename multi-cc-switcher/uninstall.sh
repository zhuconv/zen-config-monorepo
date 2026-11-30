#!/bin/bash
# Removes multi-cc-switcher from your Zen profile and from the self-check,
# under its name and the one it had before (claude-accounts). Your account
# table (~/.config/claude-accounts) and the "Claude · <alias>" containers
# stay, with their logins: remove a container in Zen's settings if you no
# longer want it. The fx-autoconfig loader stays too. Restart Zen afterwards.
#
#   ./uninstall.sh                # the profile Zen opens by default
#   ./uninstall.sh PROFILE_DIR
set -euo pipefail

ZEN_DATA="$HOME/Library/Application Support/zen"
SUPPORT="$HOME/Library/Application Support/multi-cc-switcher"
SELFCHECK="$HOME/Library/Application Support/arc-like-cmdT"
if [ $# -ge 1 ]; then
  PROFILE="$1"
else
  rel="$(awk -F= '/^Default=/ { print $2; exit }' "$ZEN_DATA/installs.ini")"
  PROFILE="$ZEN_DATA/$rel"
fi

for name in multi-cc-switcher claude-accounts; do
  rm -f "$PROFILE/chrome/JS/$name.uc.js"
  rm -rf "$PROFILE/chrome/JS/$name"
  rm -f "$SELFCHECK/checks.d/$name.json"
done
rm -f "$PROFILE/claude-accounts-memory.json"
rm -rf "$SUPPORT"
echo "Removed. Restart Zen (about:support > Clear startup cache…)."
