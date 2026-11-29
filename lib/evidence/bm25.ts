// Bound each document before normalization. Index compound identifiers and
// their components, so "order status" can also match "orderStatus".
export function tokenize(text: string): string[] {
  const words = text.slice(0, 4096).replace(/«redacted»/gi, ' ')
    .normalize('NFKC').match(/[\p{L}\p{N}]+(?:[_.\/-][\p{L}\p{N}]+)*/gu) ?? [];
  return words.flatMap((word) => {
    const parts = word.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
      .toLowerCase().split(/[ _.\/-]+/);
    const whole = word.toLowerCase();
    return parts.length === 1 ? [whole] : [whole, ...parts];
  });
}

const STOP_WORDS = new Set('a an and are as at be by for from in is it of on or that the this to was were with'.split(' '));

export class BM25 {
  private readonly postings = new Map<string, Map<string, number>>();
  private readonly lengths = new Map<string, number>();
  private readonly average: number;

  constructor(documents: Iterable<readonly [string, string]>, vocabulary?: ReadonlySet<string>) {
    let total = 0;
    for (const [id, text] of documents) {
      if (this.lengths.has(id)) continue;
      const terms = tokenize(text);
      this.lengths.set(id, terms.length);
      total += terms.length;
      for (const term of terms) {
        if (STOP_WORDS.has(term) || (vocabulary && !vocabulary.has(term))) continue;
        let posting = this.postings.get(term);
        if (!posting) this.postings.set(term, posting = new Map());
        posting.set(id, (posting.get(id) ?? 0) + 1);
      }
    }
    this.average = total / this.lengths.size || 1;
  }

  scores(query: Iterable<string>, accepts: (id: string) => boolean = () => true): Map<string, number> {
    const terms = new Set(query);
    const scores = new Map<string, number>();
    // Standard BM25 term saturation and document-length normalization.
    const k1 = 1.2;
    const b = 0.75;
    for (const term of terms) {
      if (STOP_WORDS.has(term)) continue;
      const posting = this.postings.get(term);
      if (!posting) continue;
      const idf = Math.log1p((this.lengths.size - posting.size + 0.5) / (posting.size + 0.5));
      for (const [id, frequency] of posting) {
        if (!accepts(id)) continue;
        const norm = k1 * (1 - b + b * this.lengths.get(id)! / this.average);
        scores.set(id, (scores.get(id) ?? 0) + idf * frequency * (k1 + 1) / (frequency + norm));
      }
    }
    return scores;
  }

  search(query: string, limit: number): [string, number][] {
    return [...this.scores(tokenize(query))]
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : Number(a > b)))
      .slice(0, Math.max(0, limit));
  }
}
