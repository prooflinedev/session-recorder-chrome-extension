#!/usr/bin/env bash
# Installs the dev build (scripts/safari/build.sh dev) to ~/Applications and
# keeps exactly one registered copy. Safari lists the extensions of every copy
# LaunchServices knows about, and if no copy stays registered while one is
# swapped for another, Safari forgets the extension's settings and storage.
set -euo pipefail
cd "$(dirname "$0")/../.."

BUILT="safari/build/dd/Build/Products/Debug/Session Recorder.app"
APP="$HOME/Applications/Session Recorder.app"
LS=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister

[[ -d "$BUILT" ]] || { echo "No $BUILT: run scripts/safari/build.sh dev first." >&2; exit 1; }
# A Developer ID copy (the notarized release) would lose its recordings.
source scripts/safari/signature-guard.sh
guard_signature "Apple Development:" || exit 1
mkdir -p "$HOME/Applications"
osascript -e 'quit app "Session Recorder"' >/dev/null 2>&1 || true

EXT_ID=$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$BUILT/Contents/PlugIns/Session Recorder Extension.appex/Contents/Info.plist")
registered() { pluginkit -m -v -i "$EXT_ID" 2>/dev/null | grep -qF "$APP/Contents/PlugIns/"; }

# Some copy must stay registered for the whole swap. If Safari sees none,
# even for a moment, it treats the extension as uninstalled: it gives it a
# new identity and its storage (every recording) is gone. Multitool's
# playbook, lesson 5.2. So: register the installed copy, confirm Safari sees
# it, and only then unregister Xcode's copy (which carries the same id).
"$LS" -f "$BUILT"
rm -rf "$APP.new" && ditto "$BUILT" "$APP.new" && rm -rf "$APP" && mv "$APP.new" "$APP"
codesign --verify --deep --strict "$APP" || { echo "The installed app's signature is broken." >&2; exit 1; }
"$LS" -f "$APP"
for x in "$APP"/Contents/PlugIns/*.appex; do pluginkit -a "$x" 2>/dev/null || true; done
for _ in $(seq 1 40); do registered && break; sleep 0.25; done
if ! registered; then
  echo "Safari doesn't list the installed copy yet; keeping Xcode's copy registered so nothing is lost." >&2
  exit 1
fi
"$LS" -u "$BUILT" 2>/dev/null || true
# Unregistering Xcode's copy can drop the installed copy's extension too:
# register it again and check.
"$LS" -f "$APP"
for x in "$APP"/Contents/PlugIns/*.appex; do pluginkit -a "$x" 2>/dev/null || true; done
for _ in $(seq 1 40); do registered && break; sleep 0.25; done
registered || { echo "The installed copy is no longer registered; run this script again." >&2; exit 1; }
open "$APP" 2>/dev/null || true   # LaunchServices can refuse while the old copy quits
echo "Installed $APP. Turn it on in Safari Settings > Extensions the first time."
