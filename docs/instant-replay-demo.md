# Instant Replay demonstration

1. Build the extension and load `.output/chrome-mv3` as an unpacked extension.
2. Serve `demo/` locally and open the demo website in Chrome.
3. Open the extension side panel. Select **Turn on Instant Replay** and observe
   Chrome's debugger warning.
4. Click a demo button, trigger a console error and make a network request.
5. Select **Save last 2 minutes**. The normal report opens with those events.
   Export using the report's existing export controls.
6. Return to the side panel and save again: capture continues after a save.
7. Select **Stop Instant Replay**. The debugger warning disappears and the
   unsaved buffer is cleared. Previously saved reports remain available.
8. Start again, then close the captured tab. The side panel reports interrupted
   capture; saving is unavailable until replay is enabled again.

Play the silent video in the report, or use the Standard or Full ZIP to open it locally.
Check **Capture mode** and the current status under **Instant Replay is on**.
**Auto** switches to masked screenshots if Chrome refuses live video and switches
back when it recovers. Try **Screenshots** (up to 12 fps), then **Smooth video**
(target 30 fps) during a replay. Scroll in each mode and save once. Check that
both parts appear in the same clip and the masks follow the fields.
If Smooth video loses its feed, the panel warns you and the clip shows black
until the feed recovers. Choose Auto to allow screenshots during the outage.
When the page opens another tab, replay follows it automatically in the same clip. Closing that tab keeps the clip and returns to the first tab.
Recognized sensitive fields are masked. Use Mask element or Draw mask for other areas and inspect the saved clip before sharing. Replay excludes network bodies, headers, audio and file attachments. It
uses the existing interaction redaction and console URL redaction; it does not
claim to detect arbitrary secrets in free-form console text. Memory limits can
shorten the two-minute window. A worker restart discards unsaved activity.
