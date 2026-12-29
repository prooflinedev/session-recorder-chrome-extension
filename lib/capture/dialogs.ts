/**
 * Native JavaScript dialogs (alert, confirm, prompt, beforeunload).
 *
 * The browser draws them outside the page, so content-script listeners never see
 * them or the answer. CDP reports both through the `Page` domain, which is
 * already enabled on every attached tab. One `dialog` event is emitted when the
 * dialog closes, stamped with the time it opened.
 */
import type { CaptureSettings, DialogPayload, RawEvent } from '@/lib/session/types';
import { REDACTED, redactSecretsInText, redactUrlsInText } from './redaction';

/** Max length of a dialog message or prompt answer. */
const TEXT_CAP = 2048;

/** A prompt asking for one of these gets its answer masked. */
const SECRET_QUESTION =
  /pass(word|code|phrase)?|secret|token|api[\s_-]?key|\bpin\b|\botp\b|one[\s-]?time|verification code|\bcvv\b|card number/i;

const KINDS = new Set<DialogPayload['kind']>(['alert', 'confirm', 'prompt', 'beforeunload']);

export class DialogCapturer {
  private readonly emit: (raw: RawEvent) => void;
  private readonly getSettings: () => CaptureSettings;
  private readonly open = new Map<number, RawEvent<'dialog'>>();

  constructor(emit: (raw: RawEvent) => void, getSettings: () => CaptureSettings) {
    this.emit = emit;
    this.getSettings = getSettings;
  }

  /** Route a `Page.javascriptDialog*` CDP event. Other methods are ignored. */
  handle(tabId: number, method: string, params: Record<string, unknown>): void {
    if (method === 'Page.javascriptDialogOpening') {
      const kind = params['type'] as DialogPayload['kind'];
      if (!KINDS.has(kind)) return;
      const message = typeof params['message'] === 'string' ? params['message'] : '';
      this.open.set(tabId, {
        type: 'dialog',
        tabId,
        at: Date.now(),
        payload: { kind, message: this.clean(message) },
      });
      return;
    }

    if (method !== 'Page.javascriptDialogClosed') return;
    const pending = this.open.get(tabId);
    if (!pending) return;
    this.open.delete(tabId);

    const accepted = params['result'] === true;
    pending.payload.accepted = accepted;
    const answer = params['userInput'];
    if (pending.payload.kind === 'prompt' && accepted && typeof answer === 'string') {
      const secret =
        this.getSettings().redactionEnabled && SECRET_QUESTION.test(pending.payload.message);
      pending.payload.input = secret && answer !== '' ? REDACTED : this.clean(answer);
    }
    this.emit(pending);
  }

  /** Record dialogs that are still open, without an answer (stop or detach). */
  flush(tabId?: number): void {
    for (const [id, raw] of this.open) {
      if (tabId !== undefined && id !== tabId) continue;
      this.open.delete(id);
      this.emit(raw);
    }
  }

  /** Forget open dialogs without recording them. */
  reset(): void {
    this.open.clear();
  }

  private clean(text: string): string {
    const settings = this.getSettings();
    let out = text;
    if (settings.redactionEnabled) {
      const rules = settings.customRedaction;
      out = redactSecretsInText(redactUrlsInText(out, rules), rules);
    }
    return out.length > TEXT_CAP ? `${out.slice(0, TEXT_CAP)}…` : out;
  }
}
