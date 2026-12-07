# Safari

Session Recorder also runs in Safari on macOS. The same WXT codebase builds both browsers; a small macOS app in `safari/` carries the Safari extension. Everything happens in Safari (the extension's recorder window); the app is only a setup screen: the steps to turn the extension on while it is off, and a short "You're set" with **Open Safari** once it is on (it quits after opening Safari). The app is downloaded from the Proofline website as a notarized DMG, not from the App Store.

Requirements: Safari 18 or later on macOS 14 or later. iOS is not supported.

Privacy: [PRIVACY.md](PRIVACY.md#safari).

## What differs from Chrome

Safari lacks several APIs the Chrome build relies on. Every Chrome-only call goes through `lib/platform`, which checks for the API at call time.

| Chrome | Safari | Where |
| --- | --- | --- |
| `chrome.debugger` (CDP) gives network, bodies, WebSocket frames, console, exceptions and screenshots | A main-world page hook wraps `fetch`, `XMLHttpRequest`, `WebSocket`, `console`, error events, `history` and `window.open` while recording; `PageCaptureSource` turns its records into the CDP events the capturers already parse | `entrypoints/page-hook.ts`, `lib/capture/page-hook.ts`, `page-relay.ts`, `page-source.ts` |
| Screenshots with `Page.captureScreenshot` | `tabs.captureVisibleTab`, only while the tab is the active tab of its window (and Safari is in front) | `PageCaptureSource.captureScreenshot` |
| Side panel | The same page in a small window; a second toolbar click focuses it and points it at the new tab | `openRecorderUI`, `initRecorderTarget` in `lib/platform` |
| Offscreen document for microphone, live transcription and audio decoding | `offscreen.html` in an invisible frame of the recorder window (`AudioHost`). Narration audio is saved every 5 seconds; with live transcription, every 15 seconds once someone has spoken (silent stretches stay in the current file). Closing that window stops the microphone, and the session notes what was lost | `entrypoints/sidepanel/components/AudioHost.tsx` |
| Microphone permission page | Safari's own prompt over the recorder window | `setMic` in the background |
| Tab video (`tabCapture`) | Not available; the video options are hidden | |
| `downloads` API | A temporary `<a download>` link | `saveBlob` |
| fflate's worker-based async `zip` | `zipSync`, storing already-compressed media uncompressed (the async path never finishes in Safari extension pages) | `lib/export/zip.ts` |
| `webNavigation.onHistoryStateUpdated`, `onReferenceFragmentUpdated`, `onCreatedNavigationTarget` | Missing (calling `addListener` throws). SPA routes come from the page hook, with the session's URL redaction applied. When the hook sees `window.open` or a new-tab link, a tab created without an opener within 2 seconds of it (either may come first) is followed only once its URL is exactly that destination, fragment included, and only if no other session tab or new tab fits; redirects to another URL are not followed | `onPageNavigation`, `MultiTabTracker.expectOpenedTab` |
| IndexedDB for recordings | `storage.local`, one key per event, asset and asset's metadata; event ids are indexed in chunks of 1,000 so writes stay small in long recordings. Every write is also announced to open extension pages through `storage.onChanged`, so very long recordings with several report pages open cost more than in Chrome | `lib/storage/extension.ts` |
| `storage.local.setAccessLevel('TRUSTED_CONTEXTS')` | Missing, so content scripts could technically read `storage.local`. Our content scripts never read settings or credentials; this is defense in depth that Safari does not offer | `restrictStorageToTrustedContexts` |
| Host access granted at install | The user allows the extension per site or on all websites; the recorder shows a banner with a one-click request. If the current page can't be captured (no access), the session says so; pages the tab loads later are captured | `SiteAccess.tsx`, `PageCaptureSource.attach` |

## Page-capture limits

Recordings made in Safari carry a session note that says network and console were captured from inside the page. Compared with the debugger:

- Only `fetch`, `XMLHttpRequest` and `WebSocket` traffic is seen. Images, scripts, documents, CSS, beacons and requests made by workers are not.
- Request and response bodies are kept for text types only (JSON, text, XML, form data, JavaScript), never from event streams, and not for opaque cross-origin responses. A body over 5 MB is left out entirely rather than cut, because a cut JSON document can't be redacted reliably.
- Logged objects, and rejection reasons that aren't errors, are kept as JSON with the same field redaction as bodies (passwords, tokens). The copy reads data properties only, so the page's getters and `toJSON` never run (getters show as `[Getter]`); objects longer than 4 KB show only `Object` or `Array`.
- Cross-origin response headers are limited to what the server exposes through CORS. There are no redirect hops and no timing beyond start and end.
- Frames without their own address (`srcdoc`, `about:blank`) are not hooked. Pages with a sandbox CSP may block the hook.
- The page can see and replace the wrappers; what the hook reports is what the page let it report.

## Build and install for development

Needs Xcode, XcodeGen (`brew install xcodegen`) and an Apple Development certificate.

```sh
pnpm build:safari                         # .output/safari-mv3
node scripts/safari/check-manifest.mjs    # Safari manifest rules
SR_TEAM_ID=<team id> scripts/safari/build.sh dev
scripts/safari/install-dev.sh             # ~/Applications/Session Recorder.app
```

The first time, turn on Session Recorder in Safari Settings > Extensions and allow it on all websites. `install-dev.sh` keeps exactly one registered copy of the app: when no copy stays registered during a swap, Safari forgets the extension's settings and recordings.

Safari also deletes the extension's storage when a copy signed with a different certificate registers. A development build (Apple Development) and the notarized release (Developer ID) can't take turns on one Mac without losing recordings, and building the release registers a Developer ID copy. `install-dev.sh` and `scripts/release/safari.sh` stop when Safari has a copy signed the other way; export what you want to keep and rerun with `SR_RESET_SAFARI_STORAGE=1`, or build the release on another Mac or in CI.

`scripts/safari/build.sh unsigned` builds without signing (CI). The Xcode project is generated from `safari/project.yml` and not committed; a build phase copies `.output/safari-mv3` into the extension, so rebuilding the web extension and the app is enough after source changes.

## Real-Safari check

```sh
SR_TEAM_ID=<team id> node scripts/safari/safari-check.mjs
```

This builds with `WXT_SR_SAFARI_CHECK=true`, installs, opens `scripts/safari/check-page.html` from a local server in a new Safari window and records it with no clicks: fetch and XHR with bodies, a failed request, a subframe request, console output, an uncaught error, an unhandled rejection, an SPA route, a screenshot and the page-capture note. The flag compiles a `dev/check` message into the build, which only the fixture's top frame on `http://127.0.0.1:18795/check.html` can use, and only for the session it started; release builds refuse the flag. When the check finishes, a normal development build is installed again (`--keep-check-build` keeps the check build; `--no-build` reruns against whatever is installed).

Still manual: the recorder window (toolbar click, Record, Stop), microphone narration and transcription, ZIP export, sharing, and recovery after Safari unloads the background mid-recording.

## Release

`scripts/release/safari.sh` builds the release app (`scripts/safari/build.sh release`), checks that it is Developer ID signed by the right team with the hardened runtime and no debug entitlements, refuses check builds, packages `release-assets/session-recorder-safari.dmg`, signs it, notarizes and staples it, and checks the result with `stapler validate` and `spctl` as Gatekeeper would. `SR_SKIP_NOTARIZE=1` does everything except notarization, for a dry run.

```sh
SR_TEAM_ID=<team id> SR_NOTARY_PROFILE=<notarytool profile> scripts/release/safari.sh
```

For a published `vX.Y.Z` GitHub release, the `safari` job in the release workflow runs the same script on macOS and attaches the DMG and its checksum next to the Chrome ZIP. It needs, in a `safari-release` environment:

| Name | Kind | Value |
| --- | --- | --- |
| `SR_TEAM_ID` | variable | The Developer ID team id |
| `SR_DEVELOPER_ID_P12` | secret | Base64 of the Developer ID Application certificate and key (`.p12`) |
| `SR_DEVELOPER_ID_P12_PASSWORD` | secret | Its password |
| `SR_NOTARY_KEY` | secret | An App Store Connect API key (`.p8` contents) allowed to notarize |
| `SR_NOTARY_KEY_ID`, `SR_NOTARY_ISSUER` | secrets | That key's id and issuer id |

The Proofline website's download link should point at the latest release's `session-recorder-safari.dmg`; the marketing site lives in the Proofline repository (`apps/marketing`). Nothing updates the app automatically: on launch it asks GitHub for the latest release and shows a download link when it is newer (`safari/App/UpdateCheck.swift`).
