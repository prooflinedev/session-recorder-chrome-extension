/**
 * Source-map resolution for recorded stack traces (pure, no I/O).
 *
 * Production pages run minified bundles, so a recorded frame reads
 * `at n (https://shop.test/app.min.js:1:75)`. When the page publishes a source
 * map, the same frame can read `at applyCoupon (src/cart/Cart.ts:7:33)`.
 *
 * Only file paths, positions and identifiers are read from a map. A map's
 * embedded `sourcesContent` is never kept, so no original source code reaches
 * a session, an export or a summary.
 */

/** The parts of a source map (revision 3) used to resolve positions. */
export interface SourceMap {
  /** Display paths, already joined with `sourceRoot` and normalized. */
  sources: string[];
  names: string[];
  /** Decoded `mappings`: one array per generated line, sorted by column. */
  lines: Segment[][];
}

/**
 * One mapping: generated column (0-based), then optionally the source index,
 * original line and column (0-based) and a name index.
 */
export type Segment =
  | [number]
  | [number, number, number, number]
  | [number, number, number, number, number];

/** An original location for one generated position. */
export interface OriginalPosition {
  source: string;
  /** 1-based, like DevTools and editors. */
  line: number;
  /** 1-based. */
  column: number;
  name?: string;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_VALUES = new Map([...BASE64].map((c, i) => [c, i]));

/** Decode a `mappings` string, or return undefined when it is malformed. */
export function decodeMappings(mappings: string): Segment[][] | undefined {
  const lines: Segment[][] = [];
  let source = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let name = 0;
  for (const line of mappings.split(';')) {
    const segments: Segment[] = [];
    let column = 0;
    for (const text of line.split(',')) {
      if (text.length === 0) continue;
      const values = decodeVlq(text);
      if (values === undefined || ![1, 4, 5].includes(values.length)) return undefined;
      column += values[0]!;
      if (values.length === 1) {
        segments.push([column]);
        continue;
      }
      source += values[1]!;
      originalLine += values[2]!;
      originalColumn += values[3]!;
      if (values.length === 5) {
        name += values[4]!;
        segments.push([column, source, originalLine, originalColumn, name]);
      } else {
        segments.push([column, source, originalLine, originalColumn]);
      }
    }
    segments.sort((a, b) => a[0] - b[0]);
    lines.push(segments);
  }
  return lines;
}

function decodeVlq(text: string): number[] | undefined {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (const char of text) {
    const digit = BASE64_VALUES.get(char);
    if (digit === undefined || shift > 30) return undefined;
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    values.push(value % 2 === 1 ? -Math.floor(value / 2) : value / 2);
    value = 0;
    shift = 0;
  }
  return shift === 0 ? values : undefined;
}

/**
 * Parse a revision 3 source map. Index maps (`sections`), malformed maps and
 * maps with out-of-range indexes return undefined, so callers keep the
 * original stack.
 */
export function parseSourceMap(json: unknown): SourceMap | undefined {
  if (typeof json !== 'object' || json === null) return undefined;
  const map = json as Record<string, unknown>;
  if (map['version'] !== 3 || typeof map['mappings'] !== 'string') return undefined;
  const sources = map['sources'];
  if (!Array.isArray(sources) || sources.some((s) => typeof s !== 'string' && s !== null)) {
    return undefined;
  }
  const names = map['names'] ?? [];
  if (!Array.isArray(names) || names.some((n) => typeof n !== 'string')) return undefined;
  const root = typeof map['sourceRoot'] === 'string' ? map['sourceRoot'] : '';
  const lines = decodeMappings(map['mappings']);
  if (lines === undefined) return undefined;
  for (const segment of lines.flat()) {
    if (segment.length === 1) continue;
    if (segment[1] < 0 || segment[1] >= sources.length || segment[2] < 0 || segment[3] < 0) {
      return undefined;
    }
    if (segment.length === 5 && (segment[4] < 0 || segment[4] >= names.length)) return undefined;
  }
  return {
    sources: sources.map((s: string | null) => displaySource(root, s ?? '')),
    names: names as string[],
    lines,
  };
}

/**
 * A readable path for a map source: `webpack://app/./src/a.ts` and
 * `../src/a.ts` both become `src/a.ts`. Absolute http(s) sources stay URLs.
 */
export function displaySource(root: string, source: string): string {
  let path = source;
  if (root && !/^[a-z][a-z0-9+.-]*:/i.test(source) && !source.startsWith('/')) {
    path = `${root.replace(/\/+$/, '')}/${source}`;
  }
  if (/^https?:\/\//i.test(path)) return path;
  // Bundler schemes name a namespace, not a location: webpack://app/src/a.ts.
  path = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\/?/i, '');
  path = path.replace(/^(\.{1,2}\/)+/, '');
  return path.length > 0 ? path : source;
}

/** The original position of a generated 1-based line and column, if mapped. */
export function originalPositionFor(
  map: SourceMap,
  line: number,
  column: number,
): OriginalPosition | undefined {
  const segments = map.lines[line - 1];
  if (!segments || segments.length === 0) return undefined;
  const target = column - 1;
  // Last segment that starts at or before the column.
  let low = 0;
  let high = segments.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (segments[mid]![0] <= target) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const segment = found >= 0 ? segments[found]! : undefined;
  if (!segment || segment.length === 1) return undefined;
  const position: OriginalPosition = {
    source: map.sources[segment[1]]!,
    line: segment[2] + 1,
    column: segment[3] + 1,
  };
  if (segment.length === 5) position.name = map.names[segment[4]];
  return position;
}

/** One `    at label (url:line:column)` frame of a V8 stack. */
export interface StackFrame {
  indent: string;
  /** `fn`, `async fn`, `Class.method`, or undefined for a bare `at url:l:c`. */
  label?: string;
  url: string;
  line: number;
  column: number;
}

const FRAME =
  /^(\s*)at (?:(.+?) \()?(https?:\/\/[^\s()]+?):(\d+):(\d+)\)?$/;

/** Parse one V8 stack line with an http(s) URL, line and column. */
export function parseFrame(text: string): StackFrame | undefined {
  const match = FRAME.exec(text);
  if (!match) return undefined;
  const frame: StackFrame = {
    indent: match[1]!,
    url: match[3]!,
    line: Number(match[4]),
    column: Number(match[5]),
  };
  if (match[2] !== undefined) frame.label = match[2];
  return frame;
}

/** The `at …` frame lines of a stack or of console text that embeds one. */
export function stackFrameLines(text: string): string[] {
  return text.split('\n').filter((line) => /^\s*at /.test(line));
}

/** The distinct script URLs named by the parseable frames of `text`. */
export function frameUrls(text: string): string[] {
  const urls = new Set<string>();
  for (const line of stackFrameLines(text)) {
    const frame = parseFrame(line);
    if (frame) urls.add(frame.url);
  }
  return [...urls];
}

/**
 * Rewrite the frames of `text` to original locations. Each frame's name is
 * the identifier its caller called it by, which is the name the source map
 * records at the caller's call site. Frames without a map stay as recorded.
 * Returns undefined when no frame resolves, so callers add nothing.
 */
export function symbolicateStack(
  text: string,
  mapFor: (url: string) => SourceMap | undefined,
): string | undefined {
  const lines = stackFrameLines(text);
  const frames = lines.map(parseFrame);
  const originals = frames.map((frame) => {
    if (!frame) return undefined;
    const map = mapFor(frame.url);
    return map ? originalPositionFor(map, frame.line, frame.column) : undefined;
  });
  if (!originals.some((o) => o !== undefined)) return undefined;
  return lines
    .map((line, i) => {
      const frame = frames[i];
      const original = originals[i];
      if (!frame || !original) return line;
      const location = `${original.source}:${original.line}:${original.column}`;
      const name = originals[i + 1]?.name;
      const label =
        name === undefined
          ? frame.label
          : `${frame.label?.startsWith('async ') ? 'async ' : ''}${name}`;
      return label === undefined
        ? `${frame.indent}at ${location}`
        : `${frame.indent}at ${label} (${location})`;
    })
    .join('\n');
}
