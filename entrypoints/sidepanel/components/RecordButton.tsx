/**
 * The idle-state Record control: a split button. The main area starts a
 * recording of the active tab; the caret on its right opens the capture-setup
 * popover: a detail slider (screenshot frequency, pointer sensitivity, network
 * body caps) plus extras — start tab video (which includes the tab's sound) and
 * mic narration with the session, and build an OpenAPI spec from captured
 * requests. All choices persist into the global capture defaults.
 */

import React, { useId, useRef } from 'react';
import { ChevronDown, Video, Mic, FileJson2 } from 'lucide-react';
import { CAPTURE_DETAIL_LEVELS } from '@/lib/session/settings';
import { VoiceSetupModal } from './VoiceSetupModal';
import { useRecordSetup } from './useRecordSetup';

/** A compact switch row inside the popover: icon, label + hint, toggle. */
function OptionRow({
  icon,
  label,
  hint,
  on,
  onChange,
}: {
  icon: React.ReactNode;
  label: string;
  hint: string;
  on: boolean;
  onChange: (on: boolean) => void;
}): React.JSX.Element {
  const hintId = useId();
  return (
    <button
      type="button"
      className="detail-opt"
      role="switch"
      aria-label={label}
      aria-describedby={hintId}
      aria-checked={on}
      onClick={() => onChange(!on)}
    >
      <span className={`detail-opt__icon${on ? ' detail-opt__icon--on' : ''}`}>
        {icon}
      </span>
      <span className="detail-opt__text">
        <span className="detail-opt__label">{label}</span>
        <span className="detail-opt__hint" id={hintId}>{hint}</span>
      </span>
      <span className={`sw${on ? ' sw--on' : ''}`} aria-hidden="true">
        <span className="sw__knob" />
      </span>
    </button>
  );
}

export function RecordButton(): React.JSX.Element {
  const {
    busy,
    localError,
    detail,
    videoFromStart,
    micFromStart,
    apiSpec,
    open,
    voiceSetupOpen,
    wrapRef,
    record,
    start,
    onDetail,
    onVideo,
    onMicFromStart,
    onApiSpec,
    setVoiceSetupOpen,
    toggleOptions,
  } = useRecordSetup();
  const optionsButton = useRef<HTMLButtonElement>(null);
  const preset = CAPTURE_DETAIL_LEVELS[detail];

  return (
    <div className="record-hero">
      {voiceSetupOpen && (
        <VoiceSetupModal
          onDone={() => {
            setVoiceSetupOpen(false);
            void start();
          }}
          onCancel={() => setVoiceSetupOpen(false)}
        />
      )}
      <div
        className="record-split"
        ref={wrapRef}
        onBlur={(event) => {
          if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
            toggleOptions();
          }
        }}
        onKeyDown={(event) => {
          if (!open || event.key !== 'Escape') return;
          toggleOptions();
          optionsButton.current?.focus();
        }}
      >
        <button
          type="button"
          className="record-split__main"
          onClick={() => void record()}
          disabled={busy}
          aria-label="Start recording"
        >
          <span className="record-btn__dot" />
          {busy ? 'Starting…' : 'Record'}
        </button>
        <button
          type="button"
          className="record-split__caret"
          ref={optionsButton}
          onClick={toggleOptions}
          aria-label="Capture options"
          aria-expanded={open}
          aria-haspopup="dialog"
        >
          <ChevronDown size={16} strokeWidth={2.5} />
        </button>

        {open && (
          <div className="detail-pop" role="dialog" aria-label="Capture options">
            <div className="detail-pop__head">
              <span>Capture detail</span>
              <span className="detail-pop__level">{preset?.label}</span>
            </div>
            <input
              type="range"
              aria-label="Capture detail"
              aria-valuetext={preset?.label}
              className="detail-pop__range"
              min={0}
              max={CAPTURE_DETAIL_LEVELS.length - 1}
              step={1}
              value={detail}
              onChange={(e) => onDetail(Number(e.target.value))}
            />
            <div className="detail-pop__ticks">
              <span>Less</span>
              <span>More</span>
            </div>
            <p className="detail-pop__hint">{preset?.hint}</p>

            <div className="detail-pop__sep" role="separator" />
            <div className="detail-pop__head">
              <span>Also capture</span>
            </div>
            <OptionRow
              icon={<Video size={15} strokeWidth={1.9} />}
              label="Video"
              hint="Record the tab, with its sound, from the start"
              on={videoFromStart}
              onChange={onVideo}
            />
            <OptionRow
              icon={<Mic size={15} strokeWidth={1.9} />}
              label="Mic"
              hint="Narrate with your microphone from the start"
              on={micFromStart}
              onChange={onMicFromStart}
            />
            <OptionRow
              icon={<FileJson2 size={15} strokeWidth={1.9} />}
              label="API spec"
              hint="Full bodies → openapi.json in the export"
              on={apiSpec}
              onChange={onApiSpec}
            />
          </div>
        )}
      </div>
      {localError && <p className="record-hero__error">{localError}</p>}
    </div>
  );
}
