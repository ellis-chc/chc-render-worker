// The four exhibition quality presets, in one place.
//
// This file is the single source of truth for both renderers: the browser exporter and
// the cloud FFmpeg worker read the same values, so a program prepared either way comes
// out the same. Each preset is capped CRF rather than a fixed bitrate, because a fixed
// bitrate wastes bits on slides and starves grain.
//
// The nominal bitrate is only used to estimate an output size before rendering. It is
// an estimate, never a target: the encoder decides.

export const RENDER_PRESETS = {
  Compact: {
    key: 'Compact',
    label: 'Compact',
    summary: 'Smaller file, good for previews and travel copies.',
    crf: 22,
    maxrate: '5M',
    bufsize: '10M',
    audioKbps: 192,
    nominalMbps: 4,
  },
  Standard: {
    key: 'Standard',
    label: 'Standard',
    summary: 'Balanced. Right for most single screenings.',
    crf: 20,
    maxrate: '12M',
    bufsize: '24M',
    audioKbps: 256,
    nominalMbps: 9,
  },
  'High Quality': {
    key: 'High Quality',
    label: 'High Quality',
    summary: 'Recommended for exhibition. Holds grain and shadow detail.',
    crf: 19,
    maxrate: '16M',
    bufsize: '32M',
    audioKbps: 256,
    nominalMbps: 13,
  },
  Premium: {
    key: 'Premium',
    label: 'Premium',
    summary: 'Largest file. For archival and full-length programmes.',
    crf: 18,
    maxrate: '25M',
    bufsize: '50M',
    audioKbps: 320,
    nominalMbps: 20,
  },
};

export const RENDER_PRESET_ORDER = ['Compact', 'Standard', 'High Quality', 'Premium'];
export const DEFAULT_RENDER_PRESET = 'High Quality';

export function renderPreset(name) {
  return RENDER_PRESETS[name] || RENDER_PRESETS[DEFAULT_RENDER_PRESET];
}

// A rough size before anything is encoded, so the choice is not a guess.
export function estimateRenderBytes(presetName, seconds) {
  const preset = renderPreset(presetName);
  const total = Math.max(0, Number(seconds) || 0);
  const bitsPerSecond = (preset.nominalMbps + preset.audioKbps / 1000) * 1_000_000;
  return Math.round((bitsPerSecond * total) / 8);
}

export function formatRenderBytes(bytes) {
  const value = Number(bytes) || 0;
  if (!value) return '—';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(0)} MB`;
  return `${Math.round(value / 1024)} KB`;
}

// The canvas every element is fitted into. A film keeps its own frame inside it, so a
// scope film keeps its full width with bars rather than being cropped.
export const RENDER_CANVAS = { width: 1920, height: 1080 };

// What a finished job can be doing, in the order it happens.
export const RENDER_JOB_STAGES = [
  'Queued',
  'Checking sources',
  'Rendering',
  'Assembling',
  'Uploading master',
  'Ingesting into Mux',
  'Ready',
];