// Rendering one screening programme into one continuous master.
//
// The shape of the work, in order:
//   1. Ask the app for the programme, one short-lived address per film.
//   2. Render each element to its own segment, fitting it into the 1920x1080 canvas.
//      Each segment is encoded once and kept, so a retry resumes instead of restarting.
//   3. Join the segments with stream copy. Nothing is re-encoded twice.
//   4. Measure each segment to get the chapters the master really has.
//   5. Send the master to object storage and to Mux.
//
// Nothing here holds a whole programme in memory: sources are downloaded to disk, ffmpeg
// streams from disk, and the finished file is streamed back out.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createReadStream, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { RENDER_CANVAS, renderPreset } from './renderPresets.js';
import { putMaster } from './storage.js';

const DATA_DIR = process.env.DATA_DIR || '/data';
const APP_BASE = (process.env.APP_BASE_URL || '').replace(/\/+$/, '');
const SECRET = process.env.RENDER_WORKER_SECRET || '';

const FILM_RATES = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];

function run(command, args, { onStderr } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
      if (onStderr) onStderr(text);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} failed (${code}): ${stderr.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

async function probe(file) {
  return new Promise((resolve) => {
    const child = spawn('ffprobe', [
      '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file,
    ]);
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.on('close', () => {
      try { resolve(JSON.parse(out)); } catch (err) { resolve({ streams: [], format: {} }); }
    });
    child.on('error', () => resolve({ streams: [], format: {} }));
  });
}

function videoStream(info) {
  return (info.streams || []).find((s) => s.codec_type === 'video') || null;
}

function audioStream(info) {
  return (info.streams || []).find((s) => s.codec_type === 'audio') || null;
}

function parseRate(value) {
  const [num, den] = String(value || '0/1').split('/').map(Number);
  if (!num || !den) return 0;
  return num / den;
}

// One continuous file needs one frame rate. It is taken from the programme's own first
// film rather than assumed, so a 25 fps programme is never retimed to 24. Any element
// that differs is converted and reported.
function nearestRate(rate) {
  return FILM_RATES.reduce((best, candidate) => (
    Math.abs(candidate - rate) < Math.abs(best - rate) ? candidate : best
  ), FILM_RATES[0]);
}

function isHdr(stream) {
  const transfer = String(stream?.color_transfer || '').toLowerCase();
  const primaries = String(stream?.color_primaries || '').toLowerCase();
  return transfer === 'smpte2084' || transfer === 'arib-std-b67' || primaries === 'bt2020';
}

// The canvas every element is fitted into, in one chain. A film keeps its own frame
// inside it rather than being cropped. lanczos keeps detail on a 4K source, and the
// explicit rate stops a 24 fps film from being retimed to a guessed default.
function videoChain(rate, hdr) {
  const tone = hdr
    ? 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,'
    : '';
  return `${tone}scale=${RENDER_CANVAS.width}:${RENDER_CANVAS.height}:force_original_aspect_ratio=decrease:flags=lanczos,`
    + `pad=${RENDER_CANVAS.width}:${RENDER_CANVAS.height}:(ow-iw)/2:(oh-ih)/2:color=black,`
    + `fps=${rate},setsar=1,format=yuv420p`;
}

function encodeArgs(preset, rate, seconds, hasAudio, hdr) {
  const gop = Math.max(12, Math.round(rate * 2));
  const args = [
    '-c:v', 'libx264',
    '-preset', 'slow',
    '-crf', String(preset.crf),
    '-maxrate', preset.maxrate,
    '-bufsize', preset.bufsize,
    '-profile:v', 'high',
    '-level', '4.2',
    '-g', String(gop),
    '-keyint_min', String(gop),
    '-sc_threshold', '0',
    '-pix_fmt', 'yuv420p',
    // Tagged as the standard the picture is actually in. Tagging does not convert
    // anything: the tone map above is what changes an HDR source, and it is reported.
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-vf', videoChain(rate, hdr),
  ];
  if (seconds) args.push('-t', String(seconds));
  args.push('-c:a', 'aac', '-b:a', `${preset.audioKbps}k`, '-ar', '48000', '-ac', '2');
  if (!hasAudio) args.push('-shortest');
  args.push('-movflags', '+faststart', '-video_track_timescale', '90000');
  return args;
}

async function download(url, destination, onProgress) {
  const response = await fetch(url, { signal: AbortSignal.timeout(1800000) });
  if (!response.ok || !response.body) throw new Error(`A source file could not be read (HTTP ${response.status}).`);
  const total = Number(response.headers.get('content-length') || 0);
  const handle = await fs.open(destination, 'w');
  let written = 0;
  try {
    for await (const chunk of response.body) {
      await handle.write(chunk);
      written += chunk.length;
      if (onProgress) onProgress(written, total);
    }
  } finally {
    await handle.close();
  }
  return written;
}

async function freeBytes() {
  try {
    const stats = await fs.statfs(DATA_DIR);
    return stats.bavail * stats.bsize;
  } catch (err) {
    return 0;
  }
}

// One element, one segment. Everything the concat needs is fixed here: same size, same
// rate, same pixel format, same audio format, so the join can copy without re-encoding.
async function renderSegment({ element, preset, rate, dir, index, warnings, preparedSource }) {
  const segment = path.join(dir, `seg-${String(index).padStart(3, '0')}.mp4`);
  const exists = await fs.stat(segment).then(() => true).catch(() => false);
  if (exists) return segment;

  const seconds = Math.max(1, Math.round(Number(element.seconds) || 1));
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];

  if (element.kind === 'buffer') {
    args.push('-f', 'lavfi', '-i', `color=c=black:s=${RENDER_CANVAS.width}x${RENDER_CANVAS.height}:r=${rate}`,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    args.push(...encodeArgs(preset, rate, seconds, true, false));
  } else if (element.kind === 'image') {
    args.push('-loop', '1', '-i', element.source_url,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    args.push(...encodeArgs(preset, rate, seconds, true, false));
  } else {
    const source = preparedSource || path.join(dir, `source-${index}.tmp`);
    if (!preparedSource) await download(element.source_url, source);
    const info = await probe(source);
    const video = videoStream(info);
    const audio = audioStream(info);
    if (!video) {
      await fs.unlink(source).catch(() => null);
      throw new Error(`"${element.title}" has no picture in it.`);
    }
    const sourceRate = parseRate(video.avg_frame_rate || video.r_frame_rate);
    if (sourceRate && Math.abs(sourceRate - rate) > 0.5) {
      warnings.push(`"${element.title}" was ${sourceRate.toFixed(3)} fps and was converted to ${rate} fps to fit the programme.`);
    }
    const hdr = isHdr(video);
    if (hdr) {
      warnings.push(`"${element.title}" arrived in HDR and was tone mapped to standard dynamic range for exhibition. Check it against the source.`);
    }
    args.push('-i', source);
    if (!audio) args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    args.push(...encodeArgs(preset, rate, null, !!audio, hdr));
    args.push(segment);
    await run('ffmpeg', args);
    await fs.unlink(source).catch(() => null);
    return segment;
  }

  args.push(segment);
  await run('ffmpeg', args);
  return segment;
}

function putFile(url, filePath, onProgress) {
  return new Promise((resolve, reject) => {
    const size = statSync(filePath).size;
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request({
      method: 'PUT',
      hostname: target.hostname,
      path: `${target.pathname}${target.search}`,
      headers: { 'content-length': size, 'content-type': 'video/mp4' },
      timeout: 3600000,
    }, (response) => {
      response.resume();
      if (response.statusCode >= 200 && response.statusCode < 300) resolve();
      else reject(new Error(`The master was refused by Mux (HTTP ${response.statusCode}).`));
    });
    request.on('timeout', () => request.destroy(new Error('The upload to Mux timed out.')));
    request.on('error', reject);
    const stream = createReadStream(filePath);
    let sent = 0;
    stream.on('data', (chunk) => {
      sent += chunk.length;
      if (onProgress) onProgress(sent, size);
    });
    stream.pipe(request);
  });
}

async function report(jobId, patch) {
  const response = await fetch(`${APP_BASE}/functions/updateRenderJob`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-render-secret': SECRET },
    body: JSON.stringify({ job_id: jobId, ...patch }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, cancel: !!data?.cancel_requested, error: data?.error };
}

export async function runJob(jobId, { isCancelled } = {}) {
  const warnings = [];
  const dir = path.join(DATA_DIR, 'segments', jobId);
  await fs.mkdir(dir, { recursive: true });

  const manifestResponse = await fetch(`${APP_BASE}/functions/getRenderManifest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-render-secret': SECRET },
    body: JSON.stringify({ job_id: jobId }),
    signal: AbortSignal.timeout(30000),
  });
  const manifest = await manifestResponse.json().catch(() => ({}));
  if (!manifestResponse.ok) throw new Error(manifest?.error || 'The programme could not be read.');

  const preset = renderPreset(manifest.preset);
  const elements = manifest.elements || [];
  if (!elements.length) throw new Error('The programme is empty.');

  // Space is checked before anything is downloaded, so a job that cannot fit stops
  // before it fills the disk.
  const expected = elements.reduce((sum, element) => sum + (Number(element.seconds) || 0), 0);
  const needed = Math.max(6 * 1024 ** 3, Math.round(expected * preset.nominalMbps * 125000 * 2.2));
  const free = await freeBytes();
  if (free && free < needed) {
    throw new Error(`Not enough disk space on the renderer: ${(free / 1024 ** 3).toFixed(1)} GB free, about ${(needed / 1024 ** 3).toFixed(1)} GB needed. Free space or add a volume, then retry.`);
  }

  await report(jobId, {
    status: 'Rendering', stage: 'Checking sources', progress: 1,
    started_at: new Date().toISOString(), elements_total: elements.length,
  });

  // The programme rate comes from its first film, measured rather than guessed. That one
  // download is kept, so the first film is not fetched twice.
  const firstMoving = elements.findIndex((element) => element.kind === 'film' || element.kind === 'video');
  let rate = 24;
  const prepared = new Map();
  if (firstMoving >= 0) {
    const source = path.join(dir, `source-${firstMoving}.tmp`);
    await download(elements[firstMoving].source_url, source);
    const info = await probe(source);
    const found = parseRate(videoStream(info)?.avg_frame_rate || videoStream(info)?.r_frame_rate);
    if (found) rate = nearestRate(found);
    prepared.set(firstMoving, source);
  }

  const segments = [];
  for (let index = 0; index < elements.length; index += 1) {
    if (isCancelled?.()) throw new Error('Cancelled');
    const element = elements[index];
    await report(jobId, {
      status: 'Rendering',
      stage: `Rendering ${index + 1} of ${elements.length}`,
      current_element: element.title,
      progress: Math.max(2, Math.round((index / elements.length) * 88)),
    });
    // A long film can take far longer than one progress report, so the job keeps
    // signalling while it encodes. Without this a perfectly healthy render would look
    // abandoned to the app and could be started a second time.
    const beat = setInterval(() => {
      report(jobId, {
        stage: `Rendering ${index + 1} of ${elements.length}`,
        current_element: element.title,
        progress: Math.max(2, Math.round((index / elements.length) * 88)),
      }).catch(() => null);
    }, 60000);

    let segment;
    try {
      segment = await renderSegment({
        element, preset, rate, dir, index, warnings, preparedSource: prepared.get(index),
      });
    } finally {
      clearInterval(beat);
    }
    const info = await probe(segment);
    segments.push({
      file: segment,
      seconds: Number(info?.format?.duration || element.seconds || 0),
      element,
    });
    await report(jobId, {
      elements_done: index + 1,
      progress: Math.max(2, Math.round(((index + 1) / elements.length) * 88)),
      warnings,
    });
  }

  // Chapters are the measured segment lengths, accumulated. This is the only place the
  // real timestamps exist, so they are taken from the encoded files themselves.
  let at = 0;
  const chapters = segments.map((segment) => {
    const start = at;
    at += segment.seconds;
    return {
      id: segment.element.id,
      title: segment.element.title,
      subtitle: segment.element.subtitle || '',
      kind: segment.element.kind,
      start: Math.round(start * 1000) / 1000,
      end: Math.round(at * 1000) / 1000,
      ordinal: segment.element.ordinal ?? null,
      total_films: segment.element.total_films ?? null,
    };
  });

  await report(jobId, { stage: 'Assembling', progress: 90 });
  const listFile = path.join(dir, 'concat.txt');
  await fs.writeFile(listFile, segments.map((segment) => `file '${segment.file}'`).join('\n'));
  const master = path.join(dir, 'master.mp4');
  await run('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'concat', '-safe', '0', '-i', listFile,
    '-c', 'copy', '-movflags', '+faststart', '-video_track_timescale', '90000',
    master,
  ]);

  const masterInfo = await probe(master);
  const masterSeconds = Number(masterInfo?.format?.duration || at);
  const masterBytes = statSync(master).size;
  const bitrate = masterSeconds > 0 ? Math.round((masterBytes * 8) / masterSeconds / 1000) : 0;

  if (isCancelled?.()) throw new Error('Cancelled');

  await report(jobId, {
    status: 'Uploading',
    stage: 'Uploading master',
    progress: 92,
    chapters,
    output_seconds: Math.round(masterSeconds * 1000) / 1000,
    output_bitrate: bitrate,
    warnings,
  });

  // The original, at full quality, kept as the exhibition and offline copy.
  let lastReport = 0;
  await putMaster(manifest.output.master_key, master, (loaded) => {
    const now = Date.now();
    if (now - lastReport < 5000) return;
    lastReport = now;
    report(jobId, {
      stage: 'Uploading master',
      progress: Math.min(97, 92 + Math.round((loaded / masterBytes) * 3)),
      master_bytes: masterBytes,
    }).catch(() => null);
  });

  await report(jobId, {
    master_bytes: masterBytes,
    master_stored_at: new Date().toISOString(),
    stage: 'Ingesting into Mux',
    progress: 98,
  });

  // The same master, once, to Mux. No second encode of it is asked for.
  await putFile(manifest.output.mux_upload_url, master, (sent, size) => {
    const now = Date.now();
    if (now - lastReport < 5000) return;
    lastReport = now;
    report(jobId, {
      stage: 'Ingesting into Mux',
      progress: Math.min(99, 97 + Math.round((sent / size) * 2)),
    }).catch(() => null);
  });

  await report(jobId, {
    status: 'Ingesting',
    stage: 'Ingesting into Mux',
    progress: 99,
    chapters,
    output_seconds: Math.round(masterSeconds * 1000) / 1000,
    output_bitrate: bitrate,
    master_bytes: masterBytes,
    warnings,
  });

  // Segments are scratch space. The master is safely in storage and in Mux by now.
  await fs.rm(dir, { recursive: true, force: true }).catch(() => null);

  return { chapters, masterSeconds, masterBytes, bitrate, warnings };
}