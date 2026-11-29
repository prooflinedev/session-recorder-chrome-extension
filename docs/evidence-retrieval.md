# Evidence retrieval for AI summaries

The original summary path in `c1727d3:lib/sharing/summary.ts:59–85` grouped diagnostic messages, took the first six and last six groups when there were more than twelve, and cut each message at 350 UTF-16 code units. The annotation, notes and interaction sections excluded diagnostic events.

A recording with six early warnings, `TypeError: orderStatus is undefined`, an annotation about the blank order status, and six late warnings reproduced the omission. The original `summaryEvidence` output sent to the mocked compatible provider contained the annotation, twelve warnings and a one-group omission notice. The assertion for the exception failed. The same provider-payload test passes with the new selection. The browser sharing test also verifies a real captured exception and a controlled HTTP 503 in the submitted context.

To rerun the failing assertion on the original revision, copy the integration test into an isolated source snapshot:

```sh
proofline_baseline="$(mktemp -d)"
git archive c1727d3 | tar -x -C "$proofline_baseline"
cp lib/sharing/summary.test.ts "$proofline_baseline/lib/sharing/summary.test.ts"
(
  cd "$proofline_baseline"
  pnpm install --frozen-lockfile
  pnpm exec vitest run lib/sharing/summary.test.ts -t 'critical middle-recording'
)
```

The original run reported one failed test at the assertion for `TypeError: orderStatus is undefined`. Run the same Vitest command in the feature checkout to verify that assertion passes.

The original L3 export can reduce response bodies to structural descriptions and collapse successful repeated requests. Anomalous network requests survive that collapse. The original AI diagnostic projection used method, origin, path and status or failure marker, so response bodies were already outside that surface. Captured console redactions and CSP hash normalization still apply. Long annotations keep the existing head-and-tail excerpt and explicit omission notice. The graph works from permitted recorded metadata before export compaction, so it can retain separate repeated occurrences and redirect hops for ranking.

## Implementation

1. Capture sends events through the background funnel into IndexedDB. The funnel assigns each event its session ID, event ID, elapsed time, tab ID where available, importance and protected status. Assets are stored separately.
2. `prepareSummaryEvents` partitions one session into reporter annotations, narration, the interaction timeline, and graph input. It reuses the export rules for healthy static and telemetry requests. Timeline rendering applies the L3 plan and preserves scroll-run boundaries. Diagnostics bypass the full export transform because the summary only needs message text and request metadata. That also avoids cloning, parsing or serializing request and response bodies in the summary path.
3. The graph indexes original event references by stable ID and keeps incoming and outgoing adjacency lists. Tab opens, closes, navigations and SPA routes delimit inferred scope. Explicit request links and redirect hops use a tab-scoped request ID. The resolver uses elapsed event time to select the latest completed hop at the error time, or the first available hop if completion follows the error. Equal-time hops and reused IDs without a continuous redirect sequence leave the request link unresolved. Recorded edges have weight 1. Inferred edges use 0.55 for reporter proximity, 0.45 for a repeated message or endpoint, 0.35 for a recent interaction and 0.15 for shared navigation. These values encode the relative strength of the observations. Temporal edges use a five-second window and a six-diagnostic history. Navigation edges mark scope and are excluded from traversal.
4. BM25 uses `k1 = 1.2` and `b = 0.75`, exact term frequencies, corpus document frequency and average token count. Tokenization retains route, identifier, method and status tokens and also indexes compound identifier components. Up to eight sampled reporter signals supply bounded queries, with written annotations first. Each query ranks diagnostics in its own tab and navigation scope when that metadata is available. Without useful query terms, severity and reporter proximity determine the fallback.
5. Best-first traversal starts from reporter signals and up to six distinct high-ranked diagnostic messages. It expands at most 64 path states, follows up to eight edges in each direction per state, and limits paths to three hops. A shorter route can still expand even if a stronger route reaches the same node, because it has more hops left. Edge strengths multiply with a further 0.8 discount per additional hop. Ranking puts lexical matches and recorded paths ahead of in-scope severe diagnostics, other in-scope rows, and out-of-scope rows. Lexical score, applicable path strength, capture importance, protected status, elapsed time and event ID break ties. Local chains expose anchored observations, edge direction and provenance, plus whether a path lacks a recorded association. They provide possible connections for inspection. Server-side source code, traces and database state may be absent from a browser recording.
6. The budget groups equal normalized messages, counts repetitions, and selects up to twelve ranked groups. Excerpts keep Unicode code points intact. Selection reserves space for omitted-group counts and tracks both rendered UTF-16 length and serialized UTF-8 size, including the managed field heading and escaped separators. The evidence still follows annotation, notes and narration, interaction timeline, then diagnostics. The assembled standalone evidence stays within 60,000 code units. Managed inputs use the existing field layout and per-field byte limits.
7. The share screen and automatic session naming use the same summary preparation function. Existing standalone and managed adapters receive the bounded context. The provider prompt, draft parser, authentication, cancellation, workspace policy checks and filing checkpoints follow their existing paths. Capture and report export use their existing schemas and rendering paths.

For `n` graph events, sorting and adjacency ordering take up to O(n log n). The graph stores O(n) nodes and edges because each event contributes only a bounded number of relationships. Request-hop lookup uses binary search. The lexical index stores postings for queried terms and scans bounded diagnostic excerpts once to compute document lengths and frequencies. Traversal is bounded independently of recording length. Ranking sorts O(d log d) diagnostic rows and grouping scans those rows once.

The pipeline uses the existing provider, workspace, and sharing boundaries. Diagnostics use captured log text and request metadata. Structured request URLs are reduced to origin and path. Console and error messages retain capture-time redaction markers. Their larger excerpt can include more captured log text, so URLs in these messages depend on the capture redaction settings and supported parameter patterns. Request and response bodies, headers, stacks and assets stay outside the diagnostic projection. The existing standalone system message handles prompt injection and the managed adapter continues to apply its server contract. A captured heading matching a managed section delimiter is quoted in the rendered report excerpt.

A healthy but slow request is outside the existing diagnostic projection. An ambiguous request identifier may be unresolved and scoped retrieval can demote evidence from a different navigation or tab. Message grouping combines repeated observations, including across tabs, and keeps the best-ranked representative. Long messages can lose a relevant fragment outside the retained prefix. Temporal associations are insufficient to establish a root cause. The graph and ranked paths can be inspected from synthetic fixtures through the benchmark. The report UI uses its existing evidence preview.

This change consumes existing `linkedRequestId` metadata. Upstream PR #89 adds capture linkage, correlation for unlinked errors, payload retention, report navigation, and linked-request annotations in the summary. Both contributions edit the summary selector. Integrating the two would require reconciling request resolution and diagnostic rendering. [Upstream PR #89](https://github.com/prooflinedev/session-recorder-chrome-extension/pull/89)

## Automated checks

```sh
pnpm install --frozen-lockfile
pnpm compile
pnpm compile:e2e
pnpm test:unit
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
pnpm test
git diff --check
```

`pnpm test` runs the local unit suite outside CI. The standalone browser command exercises Chromium on the local demo and mocks provider, hosting and GitHub requests. For the focused browser case, run `pnpm exec playwright test e2e/sharing.spec.ts -g 'files an issue in one click'` after building.

## Manual walkthrough

1. Run `pnpm build`. In `chrome://extensions`, enable Developer mode and load or reload `.output/chrome-mv3` from this checkout. Use a standalone profile with no summary credentials for the offline test.
2. Run `python3 -m http.server 5319 --directory demo`. Open `http://localhost:5319/` for diagnostic controls or `http://localhost:5319/checkout.html` for the checkout walkthrough.
3. Open the extension side panel and start recording. In the demo tab’s DevTools console, run `for (let i = 0; i < 6; i++) console.warn('Early background warning ' + i)`. Click **Throw uncaught exception** on the demo page.
4. Use live annotation to add a comment such as “The uncaught exception occurs after pressing the demo error button.” Run `for (let i = 0; i < 6; i++) console.warn('Late background warning ' + i)` in the demo tab console, then stop recording.
5. Open the saved report and find the exception in the timeline. Export the report ZIP and open its Markdown or HTML report to check that the timeline and annotation are present.
6. Select **Share report & create issue** and expand **Report options → Text sent to the model**. The annotation should appear first and **Background diagnostics** should contain the exception among the ranked lines. Opening the preview works without AI credentials. Leave the draft local.
7. Compare the original and new output on the identical synthetic recording with `pnpm exec vitest run --config benchmarks/evidence/vitest.config.ts`. Set `SHOW_EVIDENCE_CHAINS=1` on that command to inspect the redirect fixture’s graph paths and provenance together with the original and new middle-recording excerpts. See the [benchmark methodology and results](../benchmarks/evidence/README.md).
