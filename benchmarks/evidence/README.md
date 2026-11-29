# Evidence retrieval benchmark

Run from the repository root using the locked dependencies and Node 22.

```sh
pnpm exec vitest run --config benchmarks/evidence/vitest.config.ts
WRITE_EVIDENCE_BENCHMARK=1 pnpm exec vitest run --config benchmarks/evidence/vitest.config.ts
SHOW_EVIDENCE_CHAINS=1 pnpm exec vitest run --config benchmarks/evidence/vitest.config.ts
```

The first command prints results, the second updates `review-results.json`, and the third also prints a synthetic redirect chain and both versions of the middle-recording diagnostic excerpt. The original eight development and 22 held-out fixtures remain in the suite. Their first measurements are in `results.json`. The review adds four separately reported graph fixtures. Labels identify relevant events, explicitly irrelevant events, and expected relationships where applicable. The runner validates relationship labels and uses real context preparation, including the managed field split. All material is synthetic. There are no provider calls and the results measure evidence retrieval and serialization only.

The original comparator snapshots the summary selector and renderer from `c1727d3:lib/sharing/summary.ts`, with group IDs exposed for measurement. All strategies share a maximum of 12 groups, a nominal 6,000-character diagnostic section and the existing summary and managed limits. The original has its existing head-and-tail excerpt behavior. Ablations use the shared bounded renderer with the original 350-character row target, then the production configuration allows up to 750 code units per row. Ranking metrics use one representative ID per group before the final budget. Retention uses selected IDs for the new renderer and checks for the actual rendered lines in the original provider context. The managed column verifies retention separately after field serialization.

Metrics are macro-averaged. Precision uses the requested cutoff as the denominator. Recall, precision and reciprocal rank exclude scenarios with no relevant diagnostic labels. Those scenarios report how many diagnostic groups were selected. The irrelevant rate uses fixtures with explicit negative labels and a nonempty selection. Raw duplicate rate is measured on the first 12 candidates before grouping for new strategies and on the original implementation’s already-grouped shortlist. The final renderer deduplicates every strategy. Labelled repetitions can reduce event-ID recall when one group represents several labelled events. Estimated tokens use the repository’s four-code-units-per-token estimate.

## Held-out results

| Strategy | Recall@5 | Recall@10 | Precision@10 | MRR | Standalone retention | Managed retention |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original | 73.81% | 78.57% | 10.48% | 0.5886 | 92.86% | 88.10% |
| Importance | 97.62% | 97.62% | 12.38% | 0.9048 | 97.62% | 97.62% |
| BM25 | 97.62% | 97.62% | 12.38% | 1.0000 | 97.62% | 97.62% |
| BM25 and graph | 97.62% | 97.62% | 12.38% | 1.0000 | 97.62% | 97.62% |
| Full engine | 97.62% | 97.62% | 12.38% | 1.0000 | 97.62% | 97.62% |

BM25 and graph traversal tied on recall and MRR in both runs of the original held-out dataset. Importance alone retained the same fraction of relevant groups. BM25 moved the first relevant event higher. The final context averaged 2,561 code units versus 2,606 originally.

## Graph-specific review

The supplemental cases cover an opaque authorization endpoint, a failed redirect callback, a cross-tab request-ID collision, and a proximity-only negative control. This small set targets known graph use cases. The original held-out metrics exclude it.

| Strategy | Recall@5 | Recall@10 | MRR | Managed retention |
| --- | ---: | ---: | ---: | ---: |
| Original | 25.00% | 25.00% | 0.1932 | 100.00% |
| Importance | 25.00% | 25.00% | 0.2500 | 25.00% |
| BM25 | 62.50% | 62.50% | 1.0000 | 62.50% |
| BM25 and graph | 100.00% | 100.00% | 1.0000 | 100.00% |
| Full engine | 100.00% | 100.00% | 1.0000 | 100.00% |

Graph traversal recovered the recorded failures whose messages had no lexical overlap with the reporter's description. The original selector also retained all labelled groups because they were placed late in those recordings. It ranked them lower. The graph selected a higher share of explicitly irrelevant rows than BM25 in this set (25.00% versus 18.75%). These cases measure synthetic ranking and context retention. Chromium regressions test capture and payload delivery separately. Live-model answer quality remains unmeasured.

## Stress measurements

The fixture is a diagnostic-heavy session with one exception and reporter note. Seven timed runs follow two warm-ups for each size. P95 is nearest-rank and is the maximum of seven samples. The JSON records graph construction, retrieval, serialization and whole-context preparation separately. Both whole-context timings start with the same captured events and end with the rendered summary. They include preprocessing and timeline rendering. Stage timings begin after each implementation’s preprocessing. The original selection timing includes its line rendering, while the new timings report ranking and serialization separately. IndexedDB, UI rendering and provider latency are outside these measurements.

| Events | Original median | Original P95 | Full engine median | Full engine P95 |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 2.43 ms | 2.50 ms | 0.36 ms | 1.15 ms |
| 1,000 | 25.06 ms | 25.66 ms | 2.56 ms | 2.63 ms |
| 10,000 | 279.07 ms | 335.01 ms | 32.30 ms | 35.46 ms |
| 50,000 | 1,694.83 ms | 2,034.57 ms | 172.50 ms | 242.15 ms |

These timings are from Node 22.22.3 on an Apple M1 Pro with 16 GiB of RAM. The benchmark ran alongside local validation. Process peak RSS includes Vitest, both implementations and all fixtures, so it cannot isolate the graph’s memory cost. Interaction-heavy or body-heavy sessions can have different performance. The original L3 path deep-cloned diagnostics across multiple transforms. The new summary path narrows diagnostic processing to fields used by the graph and budget.
