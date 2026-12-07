#!/usr/bin/env bash
# Builds the Safari app for direct download: Developer ID signed, packaged as a
# DMG, notarized, stapled and checked the way Gatekeeper will check it.
#
#   SR_TEAM_ID=<team> scripts/release/safari.sh
#
# Output: release-assets/session-recorder-safari.dmg and its .sha256.
#
# Notarization credentials, one of:
#   SR_NOTARY_PROFILE                      a notarytool keychain profile
#                                          (xcrun notarytool store-credentials)
#   SR_NOTARY_KEY_PATH, SR_NOTARY_KEY_ID,  an App Store Connect API key (CI)
#   SR_NOTARY_ISSUER
# SR_SKIP_NOTARIZE=1 builds, signs and packages without notarizing, for a dry
# run; such a DMG is blocked by Gatekeeper on other Macs.
set -euo pipefail
cd "$(dirname "$0")/../.."

: "${SR_TEAM_ID:?Set SR_TEAM_ID to the Developer ID team id}"
if [[ "${WXT_SR_SAFARI_CHECK:-}" == "true" ]]; then
  echo "Refusing to release a check build (WXT_SR_SAFARI_CHECK=true)." >&2
  exit 1
fi

# Building the release archive registers a Developer ID copy; a development
# copy installed on this Mac would lose its recordings (signature-guard.sh).
source scripts/safari/signature-guard.sh
guard_signature "Developer ID Application:" || exit 1

VERSION="$(node -p "require('./package.json').version")"
APP="safari/build/export/Session Recorder.app"
OUT=release-assets
DMG="$OUT/session-recorder-safari.dmg"

scripts/safari/build.sh release
node scripts/safari/check-manifest.mjs
if [[ -n "${RELEASE_TAG:-}" ]]; then
  node scripts/release/version.mjs .output/safari-mv3/manifest.json
else
  manifest_version="$(node -p "require('./.output/safari-mv3/manifest.json').version")"
  [[ "$manifest_version" == "$VERSION" ]] || { echo "Manifest $manifest_version != package.json $VERSION" >&2; exit 1; }
fi

# --- what was built -----------------------------------------------------------
RES="$APP/Contents/PlugIns/Session Recorder Extension.appex/Contents/Resources"
if grep -rqs "__sr_check" "$RES"; then
  echo "The extension contains the Safari check hook; refusing to release." >&2
  exit 1
fi
plist_version="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$APP/Contents/Info.plist")"
[[ "$plist_version" == "$VERSION" ]] || { echo "App version $plist_version != package.json $VERSION" >&2; exit 1; }

codesign --verify --deep --strict --verbose=2 "$APP"
for bundle in "$APP" "$APP/Contents/PlugIns/Session Recorder Extension.appex"; do
  info="$(codesign -dvv "$bundle" 2>&1)"
  grep -q "Authority=Developer ID Application" <<<"$info" || { echo "$bundle is not Developer ID signed" >&2; exit 1; }
  grep -q "TeamIdentifier=$SR_TEAM_ID" <<<"$info" || { echo "$bundle is not signed by team $SR_TEAM_ID" >&2; exit 1; }
  grep -q "flags=.*runtime" <<<"$info" || { echo "$bundle lacks the hardened runtime" >&2; exit 1; }
  if codesign -d --entitlements - --xml "$bundle" 2>/dev/null | grep -q "get-task-allow"; then
    echo "$bundle carries get-task-allow (a debug entitlement)" >&2
    exit 1
  fi
done

# --- DMG ----------------------------------------------------------------------
rm -rf "$OUT/dmg" "$DMG"
mkdir -p "$OUT/dmg"
ditto "$APP" "$OUT/dmg/Session Recorder.app"
ln -s /Applications "$OUT/dmg/Applications"
hdiutil create -volname "Session Recorder $VERSION" -srcfolder "$OUT/dmg" -ov -format UDZO "$DMG" >/dev/null
rm -rf "$OUT/dmg"
identity="$(security find-identity -v -p codesigning | sed -n "s/.*\"\(Developer ID Application: .*($SR_TEAM_ID)\)\"/\1/p" | head -1)"
[[ -n "$identity" ]] || { echo "No Developer ID Application identity for team $SR_TEAM_ID in the keychain" >&2; exit 1; }
codesign --sign "$identity" --timestamp "$DMG"

# --- notarize -----------------------------------------------------------------
if [[ "${SR_SKIP_NOTARIZE:-}" == "1" ]]; then
  echo "Skipped notarization (SR_SKIP_NOTARIZE=1): Gatekeeper will block this DMG on other Macs."
else
  if [[ -n "${SR_NOTARY_PROFILE:-}" ]]; then
    auth=(--keychain-profile "$SR_NOTARY_PROFILE")
  else
    : "${SR_NOTARY_KEY_PATH:?Set SR_NOTARY_PROFILE, or SR_NOTARY_KEY_PATH, SR_NOTARY_KEY_ID and SR_NOTARY_ISSUER}"
    auth=(--key "$SR_NOTARY_KEY_PATH" --key-id "${SR_NOTARY_KEY_ID:?}" --issuer "${SR_NOTARY_ISSUER:?}")
  fi
  xcrun notarytool submit "$DMG" "${auth[@]}" --wait --timeout 30m
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
  spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG"
  # Gatekeeper's check of the app as a user would run it from the mounted DMG.
  mnt="$(mktemp -d)"
  hdiutil attach -nobrowse -readonly -mountpoint "$mnt" "$DMG" >/dev/null
  spctl --assess --type execute --verbose=2 "$mnt/Session Recorder.app" || { hdiutil detach "$mnt" >/dev/null; exit 1; }
  hdiutil detach "$mnt" >/dev/null
fi

(cd "$OUT" && shasum -a 256 "$(basename "$DMG")" > "$(basename "$DMG").sha256")

# Xcode registers every copy it builds with LaunchServices, and Safari lists
# the extension of each one. Unregister the release build's copies so only
# the installed app's extension shows up on this Mac, re-registering an
# installed copy afterwards so Safari never sees the extension vanish (which
# would delete its storage).
LS=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
INSTALLED="$HOME/Applications/Session Recorder.app"
[[ -d "$INSTALLED" ]] && "$LS" -f "$INSTALLED"
for copy in "$APP" safari/build/SessionRecorder.xcarchive/Products/Applications/*.app \
  safari/build/dd/Build/Intermediates.noindex/ArchiveIntermediates/*/InstallationBuildProductsLocation/Applications/*.app; do
  [[ -d "$copy" ]] && "$LS" -u "$copy" 2>/dev/null || true
done
if [[ -d "$INSTALLED" ]]; then
  "$LS" -f "$INSTALLED"
  for x in "$INSTALLED"/Contents/PlugIns/*.appex; do pluginkit -a "$x" 2>/dev/null || true; done
fi
echo "Built $DMG ($VERSION)"
