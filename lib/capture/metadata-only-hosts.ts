/** Host patterns for metadata-only capture: matching and URL stripping. Pure, no chrome APIs. */

const HOSTNAME = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;
const FORBIDDEN = /[\s/?#@:*\\%]/;

export function parseHostPattern(input: string): { pattern: string } | { error: string } {
  const trimmed = input.trim();
  const error = {
    error: `"${trimmed}" is not a host. Enter a host such as sso.example.com, or *.example.com for its subdomains — no scheme, path, port or other wildcards.`,
  };
  const lower = trimmed.toLowerCase();
  const wildcard = lower.startsWith('*.');
  const host = wildcard ? lower.slice(2) : lower;
  if (!host || FORBIDDEN.test(host)) return error;

  let normalised: string;
  try {
    normalised = new URL(`http://${host}`).hostname;
  } catch {
    return error;
  }
  const isAscii = /^[\x00-\x7f]*$/.test(host);
  if (!HOSTNAME.test(normalised) || (isAscii && normalised !== host)) return error;
  return { pattern: wildcard ? `*.${normalised}` : normalised };
}

export function hostMatcher(patterns: readonly string[]): (url: string) => boolean {
  const exact = new Set<string>();
  const suffixes: string[] = [];
  for (const pattern of patterns) {
    if (pattern.startsWith('*.')) suffixes.push(pattern.slice(1));
    else exact.add(pattern);
  }
  if (exact.size === 0 && suffixes.length === 0) return () => false;

  return (url) => {
    let hostname: string;
    try {
      hostname = new URL(url).hostname.replace(/\.$/, '');
    } catch {
      return false;
    }
    if (!hostname) return false;
    return exact.has(hostname) || suffixes.some((suffix) => hostname.endsWith(suffix));
  };
}

export function stripQueryAndFragment(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

export function stripListedUrl(url: string, matches: (url: string) => boolean): string {
  return matches(url) ? stripQueryAndFragment(url) : url;
}

export function stripListedUrlsInText(text: string, matches: (url: string) => boolean): string {
  const stripText = (value: string) =>
    value.replace(/\b(?:https?|wss?):\/\/[^\s"'<>`]+/gi, (url) => stripListedUrl(url, matches));

  return text.split('\n').map((line) => {
    // Copied from redactUrlsInText, which must stay unchanged.
    const frame = /^([ \t]*at (?:[^\r\n]* \()?)(https?:\/\/[^\r\n]+)(:\d+:\d+\)?)(\r?)$/.exec(line);
    if (!frame) return stripText(line);
    return `${stripText(frame[1]!)}${stripListedUrl(frame[2]!, matches)}${frame[3]}${frame[4]}`;
  }).join('\n');
}
