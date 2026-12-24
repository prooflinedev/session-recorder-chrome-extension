# Privacy Policy — Session Recorder by Proofline

_Last updated: 2026-12-23_

Session Recorder is a Chrome extension that records a session of you using a web
app — interactions, network traffic, console logs, screenshots, voice narration,
annotations, and files — and exports it as a local zip report intended for an LLM
coding agent.

> Connecting Proofline automatically uses its workspace credits for AI, private report hosting and GitHub App issue filing. Personal-provider and Cloudflare integrations remain available when disconnected.

## Summary

- **Recordings stay on your machine by default.** Sessions are stored locally in
  your browser (IndexedDB) and exported as a zip file you save yourself. Connecting Proofline is optional. Recording and local export do not require an account.
- **Voice transcription is optional.** If — and only if — you
  configure personal transcription credentials or connect Proofline, recorded audio is sent to the selected service to produce a text transcript.
- **Publishing and AI summaries are optional.** Publishing sends the selected
  report and its included assets to your selected Proofline workspace or Cloudflare account. Generating a summary
  sends a bounded text excerpt to your configured model provider or, in managed mode, through Proofline to its configured provider. Filing a
  GitHub issue sends its title, summary and report link to GitHub.

## What the extension accesses

To record a session, the extension captures, on the tabs you are actively
recording:

- Network requests and responses (via `chrome.debugger` / CDP), including bodies
  and headers
- Console logs, exceptions, and failed requests
- Clicks, inputs, scrolls, keystrokes, and page navigations
- Screenshots of the recorded tab
- Microphone audio, when you start voice narration
- Files you upload to the app or attach yourself

All of this is written to local browser storage. You can export a local ZIP or
explicitly publish the selected report to Proofline or your Cloudflare Pages project.

## Redaction

Redaction is on by default. Private values are replaced by `«redacted»` before
they are stored. You can add rules or disable redaction per session on the
options page.

**Private fields.** What is typed into a private field is not recorded, and the
video covers the field. A field is private when its type, its name, its label or
the text beside it says that it holds one of these:

- a password, a key, a token or a one-time code
- a name to sign in with: an email address, a username, a handle, a phone number
- card or bank details, or a tax, license or ID number

This also works in several languages besides English. The field before a password,
a row of boxes for one character each, and a password that the page shows as text
are private too. The suggestions a page or Chrome offers for a private field are
covered and left out like the field, and so is Chrome's own warning about it,
which can repeat what was typed.

**Requests, answers and messages.** Authorization headers and cookies are hidden.
So are headers, URL parameters and JSON or form fields that are named like one of
the things above. Proofline hides the value of any URL parameter named `key`,
regardless of capitalization, even when the value is an ordinary identifier.
The URL rules also cover parameters after the `#` and headers that carry an
address, such as `Referer` and `Location`. The form rules cover
multipart forms. URL parameters that are an email address, card numbers and signed
web tokens are hidden under any name. Of a `data:` address only the kind is kept.
In JSON, true/false values under an email or username field are kept, but an
address or username used as a key there is hidden. The same rules apply to console
messages, browser logs, arguments, sources and exception stacks.

**What you typed, in everything else.** A page sends what was typed into a private
field in requests under any name, gets it back in answers and writes it into
messages and titles. The extension remembers it while it records, and hides it
wherever it turns up. It is kept in memory, never on disk, and is forgotten when
the recording ends. An ordinary word cannot be told from other text as safely as
an email address or a password. It is hidden where it is a whole value or a part
of a path, and in sentences for ten seconds after you typed it, but not in the
name of a host.

**What you mask by hand.** The text under a part of the page that you masked is
left out of what is recorded about clicks and other actions. When the page puts a
new element in its place, mask it again.

**Pause.** Nothing that a page does, sends or receives during a pause is stored.
A request that is answered then is left out as a whole.

Screenshots, audio, attached files and other arbitrary text may still contain
sensitive information. Recordings and reports that were saved before an update
keep what they have.

## Third-party transcription (optional, off by default)

If you enter an API key on the options page, recorded audio is streamed or
uploaded to the provider you selected in order to transcribe it:

- **Deepgram** — https://deepgram.com/privacy
- **OpenAI** — https://openai.com/policies/privacy-policy
- **ElevenLabs** — https://elevenlabs.io/privacy

Your API key is stored locally in `chrome.storage.local` and is sent only to that
provider. In personal-key mode, Proofline does not receive or proxy your key or audio. Your use of
a provider is governed by that provider's privacy policy and terms.

## Optional annotation dictation

Annotation comments use the recording microphone and your configured transcription
provider. With the mic on, speech fills the active comment; its mic button can
start or stop the recording microphone. Audio remains part of the session's voice
recording. Deepgram and ElevenLabs provide live results; OpenAI uses audio segments.
Typing does not start the microphone.

When an annotation is selected and an AI model is configured, a bounded excerpt
of visible headings, navigation and interface labels is sent to that model to
identify unusual vocabulary. Input values, editable fields and hidden content are
excluded. The resulting short dictionary is sent to Deepgram or ElevenLabs to
improve recognition. Page context stays in memory. Managed transcription saves its dictionary and request identity locally with the audio segment so a retry preserves the original operation. These fields are excluded from published and exported reports. Personal-key dictionaries remain in memory. Provider fees apply;
ElevenLabs charges extra for keyterm prompting. If extraction fails, ordinary
transcription remains available.

## Optional report publishing and summaries

Cloudflare publishing uploads the report, session data, transcripts and included
screenshots, recordings and files directly to your Cloudflare account. Cloudflare
Access controls who can sign in. You configure the reader policy. A deployed
Function also validates Access tokens before serving report files. Reports remain
hosted until you delete their deployments; deleting a local session does not
unpublish it. Use Unpublish report or your Cloudflare dashboard to delete it.

Personal-provider AI summaries send up to 60,000 characters of text evidence to OpenAI, Anthropic,
Google or the OpenAI-compatible endpoint you select, when you choose
File GitHub issue with a configured model or Regenerate summary. With a configured model, stopping a recording also sends this bounded text evidence to generate its session-list title automatically. No media bytes are sent for summarization or naming. The text may still
contain sensitive data; review it before sending. Provider terms and retention
policies apply. Review generated summaries before sharing them.

GitHub receives the title, summary and protected page link when you choose File GitHub issue. The extension creates the issue with your configured GitHub token or the installed Proofline GitHub App. The summary follows the repository’s visibility; the report’s access policy protects the hosted report, not the issue text. Drafts, deployment references, created issues and recovery markers are saved locally. Copy issue Markdown writes the text to your clipboard only when you choose it.

API credentials stay in extension storage and are sent only to their configured
service. They are not included in report bundles or deployed pages. Screenshots,
voice and arbitrary attachments are not automatically scrubbed of all sensitive
information. Review them before publishing.

## Optional Proofline services

Connecting Proofline uses browser approval to store an expiring, workspace-scoped token in trusted extension storage. Connecting automatically enables paid AI using that workspace’s credits, including summaries, session titles, page vocabulary and transcription when you record audio. Connected service settings cannot select personal keys or override models. Disconnect to use standalone integrations. Personal provider keys remain local and are never sent to Proofline.

In Proofline AI mode, bounded text for summaries, session titles and page vocabulary is sent through the Proofline server to configured model providers. Recorded speech is decoded to mono audio and sent through Proofline to Deepgram or ElevenLabs. Provider credentials stay on the server. Paid usage is attributed to the workspace you select and recorded in Proofline’s credit ledger. AI pauses when credits are unavailable; the extension never silently switches to your personal keys or another workspace.

Publishing to Proofline sends the selected report Markdown and included attachments. Reports are private to their creator and explicitly permitted readers. Outside readers need a free Proofline account and an invitation. Reports remain until deleted, subject to the workspace storage limit; deleting a local session does not delete a hosted report. Use the report’s delete action to remove the hosted copy.

## Data sharing and sale

The extension has no advertising or analytics. Optional Proofline services process the evidence and usage information described above. AI providers receive the inputs needed for your selected operations; GitHub receives issue contents when you file an issue. The extension does not sell recorded data.

## Contact

Questions: open an issue at https://github.com/prooflinedev/session-recorder-chrome-extension/issues

## Instant Replay

Instant Replay is off by default and explicitly enabled for one HTTP(S) tab.
While it is on, Chrome displays its debugger warning. Supported interactions,
console messages and network metadata are held in memory for up to two minutes.
The event buffer is limited to 4 MiB of serialized data and 10,000 events;
up to 1,000 unfinished requests are tracked separately. While attaching a
linked tab, Replay temporarily holds up to 1,000 events (1 MiB of serialized
data) and tracks up to 1,000 unfinished requests for that tab. It applies
the same redaction and metadata rules immediately. If the switch fails, it
discards those events.
Tab history keeps up to 512 URL changes in the same two-minute window.
It stores at most 4,096 characters per URL after applying redaction.
Memory pressure can shorten the available history. Redaction remains enabled,
including configured URL rules. Normal video and replay record real pictures of the tab and cover private areas in each picture before it is encoded or stored.
Recognized sensitive fields, labeled fields and regions marked data-sr-redact are
covered, and so is the suggestion list of a sensitive field (for example the
names a sign-in box offers as you type). When the page changes shape, for
example when the side panel opens or closes, the video changes size with it. Use Mask element or Draw mask to protect other areas. Manual masks
belong to the chosen document. After navigating, select masks again or explicitly
clear them to resume on the new document. If the content under a drawn mask moves,
the whole element around it is covered. If it only changes size in place, the mask
grows with it. A missing anchor or unavailable frame
produces black footage. Embedded frames, canvas and video elements are concealed.
The visual scanner keeps temporary references to page elements in the tab and
updates them as the page changes. It measures their positions on each check.
The cache stores no field values. It is made anew every five seconds and cleared on stop,
or ten seconds after it was made when nothing checks the page any more.
When the position of a private area is uncertain, for example while the window is resized, a field moves quickly or a visible field disappears, replay repeats the last covered frame for up to one second and shows black after that.
Preview saved visuals before sharing. Unknown private text and audio can still
contain sensitive information. Use a manual mask before recording sensitive
text outside recognized fields. Masks do not change previously recorded frames.
Replay video is encoded inside the extension (VP8, up to 1920x1080, 30 frames per
second, about 10 Mbps) and only the encoded, already covered frames are kept: at
most two minutes and 192 MiB, in memory. The bitrate adapts to stay within that
limit, down to 8 Mbps; on a
very busy page the oldest footage is dropped first. The pictures come from Chrome's
debugger, which replay and recordings already use, so no click on the toolbar icon
is needed. Each picture waits in memory until the page has told where its private
areas were just before and just after it. Chrome tells how far the page is scrolled in
a picture, but not how far a list inside the page is. While such a list scrolls, its
masks are therefore longer: they cover every place a private area can be at in that
picture. If Chrome refuses live pictures, Auto mode
uses covered screenshots taken through the debugger, up to 12 per second. On a
Mac, a page that is pulled past its end moves further and springs back, and Chrome
does not tell how far. While a tab is recorded, its page does not do that at the
top and bottom. When the page, or a box on it, is pulled past its left or right end,
masks are larger for that moment instead. Over an embedded frame that does not
work, so there the page does not move sideways either, and swiping with two fingers
does not go back to the page before. Replay records one tab at a time.
It follows tabs opened by the recorded page automatically and never records
unrelated tabs. Closing such a tab keeps the buffer, and replay continues when
you return to the earlier tab.
Network headers, network bodies, file attachments and audio are excluded.

No replay events are written to disk until **Save last 2 minutes** creates a
normal local session. Saving does not stop capture. **Stop Instant Replay**,
debugger detachment or a worker restart discards unsaved events. A tab identifier
is kept in browser session storage solely to detach interrupted capture; it
contains no captured activity. Reloading a page can resume interactions in the
same armed tab. Existing redaction limitations also apply to replay.
