import React, { useRef, useState } from 'react';
import { checkContract, ContractOriginRequired } from '@/lib/export/contract-check';
import { formatClock } from '@/lib/export/markdown';
import type { BuildBundleInput } from '@/lib/export/bundle';

interface Props {
  recording: Pick<BuildBundleInput, 'events' | 'assets'>;
  disabled: boolean;
  addToDraft: (result: string) => void;
}
export function ContractCheck({ recording, disabled, addToDraft }: Props) {
  const events = recording.events.filter(event => event.type === 'net-request');
  const [selected, setSelected] = useState('');
  const [file, setFile] = useState<File>();
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [origin, setOrigin] = useState('');
  const revision = useRef(0);
  const reading = useRef(false);
  const [checking, setChecking] = useState(false);
  const event = events.find(item => item.id === selected);
  function clear() {
    revision.current++;
    setResult('');
    setError('');
    setOrigin('');
  }
  async function check(confirmedOrigin?: string) {
    if (!event || !file || reading.current) return;
    reading.current = true;
    setChecking(true);
    clear();
    const current = revision.current;
    const request = event.payload;
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error('Contract files must be 5 MiB or smaller.');
      const body = request.responseBody;
      if (!body?.present || body.base64) throw new Error('The response body was not captured as text.');
      let text = body.truncated ? undefined : body.text;
      if (body.assetId) {
        const asset = recording.assets.find(a => a.id === body.assetId);
        if (asset && asset.blob.size > 5 * 1024 * 1024)
          throw new Error('The captured response exceeds the 5 MiB byte limit.');
        if (asset) text = await asset.blob.text();
        if (current !== revision.current) return;
      }
      if (text === undefined) throw new Error('The complete response body is unavailable.');
      if (text.length > 5 * 1024 * 1024) throw new Error('The captured response exceeds the 5 MiB text limit.');
      const bytes = await file.arrayBuffer();
      if (current !== revision.current) return;
      const spec = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      const finding = checkContract(spec, request, text, confirmedOrigin);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      const url = new URL(request.url);
      if (current === revision.current) setResult([
        `${request.method} ${url.origin}${url.pathname} (${request.status})`,
        `Recording ${formatClock(event.t)}, event ${event.id}`,
        `Contract ${file.name}, SHA-256 ${hash}`,
        finding,
      ].join('\n'));
    } catch (cause) {
      if (current !== revision.current) return;
      const message = cause instanceof Error ? cause.message : 'Unknown error';
      setError(message);
      if (cause instanceof ContractOriginRequired) setOrigin(cause.origin);
    } finally {
      reading.current = false;
      setChecking(false);
    }
  }
  if (!events.length) return null;
  return <details className="report-disclosure contract-check">
    <summary>Check an API response against a contract</summary>
    <label>Recorded request
      <select value={selected} onChange={e => { clear(); setSelected(e.target.value); }}>
        <option value="">Select a request</option>
        {events.map(e => <option key={e.id} value={e.id}>{formatClock(e.t)} {e.payload.method} {e.payload.url} ({e.payload.status ?? 'no response'})</option>)}
      </select>
    </label>
    <label>Contract file <input type="file" accept=".json,application/json" onChange={e => { clear(); setFile(e.target.files?.[0]); }} /></label>
    <button type="button" disabled={!event || !file || checking} onClick={() => void check()}>Check response</button>
    {error && <p role="status">Could not check: {error}</p>}
    {origin && <button disabled={checking} type="button" onClick={() => void check(origin)}>Use this contract for {origin}</button>}
    {result && <><pre className="contract-result">{result}</pre><button type="button" disabled={disabled} onClick={() => addToDraft(result)}>Add result to issue draft</button></>}
  </details>;
}
