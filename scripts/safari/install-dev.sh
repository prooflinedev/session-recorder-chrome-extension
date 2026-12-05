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
mkdir -p "$HOME/Applications"
osascript -e 'quit app "Session Recorder"' >/dev/null 2>&1 || true

"$LS" -f "$BUILT"                    # a registered copy exists throughout the swap
rm -rf "$APP.new" && ditto "$BUILT" "$APP.new" && rm -rf "$APP" && mv "$APP.new" "$APP"
codesign --verify --deep --strict "$APP" || { echo "The installed app's signature is broken." >&2; exit 1; }
# The build folder's copy carries the same extension id. Unregister it BEFORE
# registering the installed copy: unregistering it afterwards can take the
# installed copy's extension with it (Multitool's tools/install-mac.sh). The
# installed path stays registered from the previous install meanwhile.
"$LS" -u "$BUILT" 2>/dev/null || true
"$LS" -f "$APP"
for x in "$APP"/Contents/PlugIns/*.appex; do pluginkit -a "$x" 2>/dev/null || true; done
open "$APP" 2>/dev/null || true   # LaunchServices can refuse while the old copy quits
echo "Installed $APP. Turn it on in Safari Settings > Extensions the first time."
