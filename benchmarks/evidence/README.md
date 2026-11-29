# Evidence retrieval benchmark

Run from the repository root using the locked dependencies and Node 22.

```sh
pnpm exec vitest run --config benchmarks/evidence/vitest.config.ts
WRITE_EVIDENCE_BENCHMARK=1 pnpm exec vitest run --config benchmarks/evidence/vitest.config.ts
SHOW_EVIDENCE_CHAINS=1 pnpm exec vitest run --config benchmarks/evidence/vitest.config.ts
```

The first command prints results, the second updates `results.json`, and the third also prints a synthetic redirect chain and both versions of the middle-recording diagnostic excerpt. The dataset consists of eight development fixtures and 22 held-out fixtures labelled by event identity, with judged irrelevant examples and relationship labels where applicable. The runner validates relationship labels and uses real context preparation, including the managed field split. All material is synthetic. There are no provider calls and the results measure evidence retrieval and serialization only.

The original comparator preserves the `c1727d3` summary implementation, with group IDs exposed for measurement. All strategies share a maximum of 12 groups, a nominal 6,000-character diagnostic section and the existing summary and managed limits. The original has its existing head-and-tail excerpt behavior. Ablations use the shared bounded renderer with the original 350-character row target, then the production configuration allows up to 750 code units per row. Ranking metrics use one representative ID per group before the final budget. Retention uses selected IDs for the new renderer and checks for the actual rendered lines in the original provider context. The managed column verifies retention separately after field serialization.

Metrics are macro-averaged. Precision uses the requested cutoff as the denominator. Recall, precision and reciprocal rank exclude scenarios with no relevant diagnostic labels. Those scenarios report how many diagnostic groups were selected. The irrelevant rate uses fixtures with explicit negative labels and a nonempty selection. Raw duplicate rate is measured on the first 12 candidates before grouping for new strategies and on the original implementation’s already-grouped shortlist. The final renderer deduplicates every strategy. Labelled repetitions can reduce event-ID recall when one group represents several labelled events. Estimated tokens use the repository’s four-code-units-per-token estimate.

## Held-out results

| Strategy | Recall@5 | Recall@10 | Precision@10 | MRR | Standalone retention | Managed retention |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original | 73.81% | 78.57% | 10.48% | 0.5886 | 92.86% | 88.10% |
| Importance | 97.62% | 97.62% | 12.38% | 0.9048 | 97.62% | 97.62% |
| BM25 | 97.62% | 97.62% | 12.38% | 1.0000 | 97.62% | 97.62% |
| BM25 and graph | 97.62% | 97.62% | 12.38% | 1.0000 | 97.62% | 97.62% |
| Full engine | 97.62% | 97.62% | 12.38% | 1.0000 | 97.62% | 97.62% |

Graph traversal matched BM25 on the aggregate held-out ranking metrics. The focused unit test demonstrates a specific graph benefit by retrieving an explicitly linked failure with no lexical overlap above 15 unrelated exceptions. Importance alone retained the same fraction on the held-out corpus, and BM25 moved the first relevant event higher. The final context averaged 2,561 code units versus 2,606 originally. The full engine retained 38.89% of explicitly judged irrelevant groups as a share of selected rows on applicable fixtures, versus 41.67% originally. These results depend on the chosen synthetic cases and provide no estimate of production accuracy. PageRank and reciprocal rank fusion were omitted in favor of a bounded, explainable graph walk.

## Stress measurements

The fixture is a diagnostic-heavy session with one exception and reporter note. Seven timed runs follow two warm-ups for each size. P95 is nearest-rank and is the maximum of seven samples. The JSON records graph construction, retrieval, serialization and whole-context preparation separately. Whole-context preparation includes the summary timeline path but excludes IndexedDB, UI rendering and provider latency.

| Events | Original median | Original P95 | Full engine median | Full engine P95 |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 2.90 ms | 4.34 ms | 0.46 ms | 2.71 ms |
| 1,000 | 27.80 ms | 33.97 ms | 3.10 ms | 6.51 ms |
| 10,000 | 319.10 ms | 415.27 ms | 33.40 ms | 52.20 ms |
| 50,000 | 1,567.47 ms | 1,632.39 ms | 159.02 ms | 205.40 ms |

These timings are from Node 22.22.3 on an Apple M1 Pro with 16 GiB of RAM. The benchmark ran alongside local validation. Process peak RSS includes Vitest, both implementations and all fixtures, so it cannot isolate the graph’s memory cost. Interaction-heavy or body-heavy sessions can have different performance. The original L3 path deep-cloned diagnostics across multiple transforms. The new summary path narrows diagnostic processing to fields used by the graph and budget.
