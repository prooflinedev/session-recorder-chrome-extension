# Safari

Session Recorder also runs in Safari on macOS. The same WXT codebase builds both browsers; a small macOS app in `safari/` carries the Safari extension. The app is downloaded from the Proofline website as a notarized DMG, not from the App Store.

Requirements: Safari 18 or later on macOS 14 or later. iOS is not supported.

## What differs from Chrome

Safari lacks several APIs the Chrome build relies on. Every Chrome-only call goes through `lib/platform`, which checks for the API at call time.

| Chrome | Safari | Where |
| --- | --- | --- |
| `chrome.debugger` (CDP) gives network, bodies, WebSocket frames, console, exceptions and screenshots | A main-world page hook wraps `fetch`, `XMLHttpRequest`, `WebSocket`, `console`, error events, `history` and `window.open` while recording; `PageCaptureSource` turns its records into the CDP events the capturers already parse | `entrypoints/page-hook.ts`, `lib/capture/page-hook.ts`, `page-relay.ts`, `page-source.ts` |
| Screenshots with `Page.captureScreenshot` | `tabs.captureVisibleTab`, only while the tab is the active tab of its window (and Safari is in front) | `PageCaptureSource.captureScreenshot` |
| Side panel | The same page in a small window; a second toolbar click focuses it and points it at the new tab | `openRecorderUI`, `initRecorderTarget` in `lib/platform` |
| Offscreen document for microphone, live transcription and audio decoding | `offscreen.html` in an invisible frame of the recorder window (`AudioHost`); narration stops if that window is closed | `entrypoints/sidepanel/components/AudioHost.tsx` |
| Microphone permission page | Safari's own prompt over the recorder window | `setMic` in the background |
| Tab video (`tabCapture`) | Not available; the video options are hidden | |
| `downloads` API | A temporary `<a download>` link | `saveBlob` |
| fflate's worker-based async `zip` | `zipSync`, storing already-compressed media uncompressed (the async path never finishes in Safari extension pages) | `lib/export/zip.ts` |
| `webNavigation.onHistoryStateUpdated`, `onReferenceFragmentUpdated`, `onCreatedNavigationTarget` | Missing (calling `addListener` throws). SPA routes come from the page hook; new tabs from the hook seeing `window.open` or a new-tab link, then the next opener-less `tabs.onCreated` | `onPageNavigation`, `MultiTabTracker.expectOpenedTab` |
| `storage.local.setAccessLevel('TRUSTED_CONTEXTS')` | Missing, so content scripts could technically read `storage.local`. Our content scripts never read settings or credentials; this is defense in depth that Safari does not offer | `restrictStorageToTrustedContexts` |
| Host access granted at install | The user allows the extension per site or on all websites; the recorder shows a banner with a one-click request | `SiteAccess.tsx` |

## Page-capture limits

Recordings made in Safari carry a session note that says network and console were captured from inside the page. Compared with the debugger:

- Only `fetch`, `XMLHttpRequest` and `WebSocket` traffic is seen. Images, scripts, documents, CSS, beacons and requests made by workers are not.
- Response bodies are read for text types only (JSON, text, XML, form data, JavaScript), up to 5 MB, never from event streams, and not for opaque cross-origin responses.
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

`scripts/safari/build.sh unsigned` builds without signing (CI). The Xcode project is generated from `safari/project.yml` and not committed; a build phase copies `.output/safari-mv3` into the extension, so rebuilding the web extension and the app is enough after source changes.

## Real-Safari check

```sh
SR_TEAM_ID=<team id> node scripts/safari/safari-check.mjs
```

This builds with `WXT_SR_SAFARI_CHECK=true`, installs, opens `scripts/safari/check-page.html` from a local server in a new Safari window and records it with no clicks: fetch and XHR with bodies, a failed request, a subframe request, console output, an uncaught error, an unhandled rejection, an SPA route, a screenshot and the page-capture note. The flag compiles a `dev/check` message into the build; release builds refuse it. Use `--no-build` to rerun against the installed build.

Still manual: the recorder window (toolbar click, Record, Stop), microphone narration and transcription, ZIP export, sharing, and recovery after Safari unloads the background mid-recording.

## Release

See `scripts/release/safari.sh`. A release archives the app with Developer ID signing, packages a DMG, notarizes and staples it, and checks it with `spctl`. The release workflow runs it on macOS for a `vX.Y.Z` GitHub release and attaches the DMG next to the Chrome ZIP. The app checks the latest GitHub release and shows a download link when a newer version is out.
