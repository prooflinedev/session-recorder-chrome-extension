#!/usr/bin/env bash
# Builds the Safari app: the WXT Safari build of the extension, then the macOS
# app that carries it (safari/project.yml, generated with XcodeGen).
#
#   scripts/safari/build.sh dev        Debug, signed with your Apple Development
#                                      certificate; then scripts/safari/install-dev.sh
#   scripts/safari/build.sh unsigned   Debug, no signing (CI compile check)
#   scripts/safari/build.sh release    Release archive, exported with Developer ID
#                                      signing to safari/build/export (used by
#                                      scripts/release/safari.sh)
#
# Environment:
#   SR_TEAM_ID     Apple developer team id (required for dev and release)
#   SR_BUNDLE_ID   app bundle id (default sh.proofline.session-recorder; the
#                  extension is <id>.extension)
#
# The version is package.json's; the build number is the commit count.
set -euo pipefail
cd "$(dirname "$0")/../.."

MODE="${1:-dev}"
BUNDLE_ID="${SR_BUNDLE_ID:-sh.proofline.session-recorder}"
VERSION="$(node -p "require('./package.json').version")"
BUILD="$(git rev-list --count HEAD 2>/dev/null || echo 1)"
OUT=safari/build
PNPM="${PNPM:-pnpm}"

command -v xcodegen >/dev/null || { echo "xcodegen is missing: brew install xcodegen" >&2; exit 1; }

$PNPM build:safari
(cd safari && xcodegen generate --quiet)

common=(
  -project safari/SessionRecorder.xcodeproj
  -scheme SessionRecorder
  -derivedDataPath "$OUT/dd"
  SR_BUNDLE_ID="$BUNDLE_ID"
  MARKETING_VERSION="$VERSION"
  CURRENT_PROJECT_VERSION="$BUILD"
)

# The build phase that copies the web extension changes the bundle after Xcode
# has decided whether signing is up to date, so a rebuild could keep a stale
# signature. Start every build from fresh products.
rm -rf "$OUT/dd/Build/Products"

case "$MODE" in
  unsigned)
    xcodebuild "${common[@]}" -configuration Debug CODE_SIGNING_ALLOWED=NO build
    echo "Built $OUT/dd/Build/Products/Debug/Session Recorder.app (unsigned)"
    ;;
  dev)
    : "${SR_TEAM_ID:?Set SR_TEAM_ID to your Apple developer team id}"
    xcodebuild "${common[@]}" -configuration Debug DEVELOPMENT_TEAM="$SR_TEAM_ID" \
      CODE_SIGN_IDENTITY="Apple Development" build
    echo "Built $OUT/dd/Build/Products/Debug/Session Recorder.app"
    ;;
  release)
    : "${SR_TEAM_ID:?Set SR_TEAM_ID to your Apple developer team id}"
    rm -rf "$OUT/SessionRecorder.xcarchive" "$OUT/export"
    xcodebuild "${common[@]}" -configuration Release DEVELOPMENT_TEAM="$SR_TEAM_ID" \
      CODE_SIGN_IDENTITY="Developer ID Application" OTHER_CODE_SIGN_FLAGS="--timestamp" \
      -archivePath "$OUT/SessionRecorder.xcarchive" archive
    cat > "$OUT/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>developer-id</string>
  <key>teamID</key><string>$SR_TEAM_ID</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Developer ID Application</string>
</dict>
</plist>
PLIST
    xcodebuild -exportArchive -archivePath "$OUT/SessionRecorder.xcarchive" \
      -exportOptionsPlist "$OUT/ExportOptions.plist" -exportPath "$OUT/export"
    echo "Exported $OUT/export/Session Recorder.app ($VERSION, build $BUILD)"
    ;;
  *)
    echo "usage: $0 dev|unsigned|release" >&2
    exit 2
    ;;
esac
