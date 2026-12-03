import './style.css';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Clipboard } from '@capacitor/clipboard';

import { Ytdl, YtdlError, type DownloadTask, type YtdlProgress } from './ytdl-plugin';
import {
  addToLibrary,
  loadLibrary,
  makeId,
  removeFromLibrary,
  saveLibrary,
  type LibraryItem,
} from './library';
import { MediaPlayer } from './player';

import eruda from 'eruda';
eruda.init();

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector<T>(sel);

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** Deterministic hue (0-359) from a string, used to tint audio art. */
function hueFor(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 360;
  return h;
}

/** Deterministic gradient from a string, used as placeholder album art. */
function gradientFor(seed: string): string {
  const h = hueFor(seed);
  const h2 = (h + 60) % 360;
  return `linear-gradient(135deg, hsl(${h} 85% 55%), hsl(${h2} 85% 45%))`;
}

function escapeHtml(str: string): string {
  const map: Record<string, string> = {
    '&': '&' + 'amp;',
    '<': '&' + 'lt;',
    '>': '&' + 'gt;',
    '"': '&' + 'quot;',
  };
  return str.replace(/[&<>"]/g, (c) => map[c]);
}

/** Derive an uppercase container/format label from a file path (e.g. "MP4"). */
function formatFromPath(path: string): string | undefined {
  if (!path) return undefined;
  const clean = path.split(/[?#]/)[0];
  const m = clean.match(/\.([a-z0-9]{2,5})$/i);
  return m ? m[1].toUpperCase() : undefined;
}

/**
 * Convert a native file path into a WebView-loadable URL. Mirrors the logic in
 * player.ts: strip any file:// prefix, URL-encode each path segment (so spaces
 * and special chars survive), then hand it to Capacitor.convertFileSrc.
 */
function toSafeCapacitorSrc(rawPath: string): string {
  if (!rawPath) return '';
  if (/^https?:/i.test(rawPath)) return rawPath;
  const cleanPath = rawPath.replace(/^file:\/\//, '');
  const encodedPath = cleanPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return Capacitor.convertFileSrc(encodedPath);
}

/** True if the canvas is (almost) entirely black — a sign the frame isn't ready. */
function isMostlyBlack(ctx: CanvasRenderingContext2D, w: number, h: number): boolean {
  try {
    const step = Math.max(1, Math.floor(Math.min(w, h) / 32));
    const data = ctx.getImageData(0, 0, w, h).data;
    let bright = 0;
    let total = 0;
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4;
        if (data[i] + data[i + 1] + data[i + 2] > 24) bright++;
        total++;
      }
    }
    return total > 0 && bright / total < 0.02;
  } catch {
    return false;
  }
}

/**
 * Grab a preview frame from a downloaded video file and return it as a small
 * JPEG data URL (or null if it can't be captured). Used to show real thumbnails
 * in the library instead of a gradient. The frame is downscaled so the data URL
 * stays tiny enough for localStorage.
 *
 * Mirrors player.ts's proven capture flow: wait for a decoded frame
 * (readyState >= 2 + videoWidth), nudge the decoder with a tiny seek, draw on
 * `seeked`, and skip all-black frames.
 */
function captureVideoThumbnail(rawPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const src = toSafeCapacitorSrc(rawPath);
    if (!src) return resolve(null);

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    video.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';

    let settled = false;
    let seekPending = false;
    let drew = false;
    let started = false;
    // Seek positions to try, in order. A black frame at 0.1s is usually just a
    // fade-in/intro, so we retry deeper into the clip before giving up.
    let targets: number[] = [];
    let targetIdx = 0;

    const finish = (result: string | null) => {
      if (settled) return;
      settled = true;
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        /* ignore */
      }
      video.remove();
      resolve(result);
    };

    const draw = () => {
      if (drew || settled) return;
      try {
        const w = video.videoWidth;
        const h = video.videoHeight;
        if (!w || !h) return finish(null);
        // Downscale to a max width of 160px, preserving aspect ratio.
        const maxW = 160;
        const scale = Math.min(1, maxW / w);
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (!ctx) return finish(null);
        ctx.drawImage(video, 0, 0, cw, ch);
        // All-black frame (fade-in / decoder not ready): try the next seek
        // position instead of giving up immediately.
        if (isMostlyBlack(ctx, cw, ch)) return tryNext();
        drew = true;
        finish(canvas.toDataURL('image/jpeg', 0.7));
      } catch {
        // Tainted canvas / decode error — fall back to the gradient.
        finish(null);
      }
    };

    // Seek to the next target position and draw on `seeked`. When targets are
    // exhausted, give up (gradient fallback).
    const tryNext = () => {
      if (settled || drew) return;
      if (targetIdx >= targets.length) return finish(null);
      seekPending = true;
      try {
        video.currentTime = targets[targetIdx++];
      } catch {
        seekPending = false;
        tryNext();
      }
    };

    // Build the seek targets once metadata (duration) is known.
    const start = () => {
      if (started || settled) return;
      if (video.readyState < 1) return;
      started = true;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const raw = [0.1, Math.min(5, dur || 5), dur ? dur * 0.5 : 0];
      // Clamp to [0, dur] and drop near-duplicates (e.g. very short clips).
      targets = raw
        .map((t) => Math.max(0, dur ? Math.min(t, dur) : t))
        .filter((t, i, a) => i === 0 || Math.abs(t - a[i - 1]) > 0.25);
      tryNext();
    };

    // Ensure a real (non-black) frame is decoded before drawing. loadeddata /
    // canplay can fire before any frame exists on Android WebView, so we seek
    // (which forces the decoder to produce a frame) and draw on `seeked`.
    const ensureFrame = () => {
      if (settled || drew) return;
      if (video.readyState < 2 || !video.videoWidth) return;
      if (seekPending) return;
      start();
    };

    video.addEventListener('loadedmetadata', start);
    video.addEventListener('loadeddata', ensureFrame);
    video.addEventListener('canplay', ensureFrame);
    video.addEventListener('seeked', () => {
      if (seekPending) {
        seekPending = false;
        draw();
      }
    });
    video.addEventListener('error', () => finish(null));
    // Safety net: never hang the download flow.
    setTimeout(() => finish(null), 8000);

    video.src = src;
    video.load();
  });
}

interface MediaProbe {
  duration?: number;
  width?: number;
  height?: number;
}

/**
 * Read duration + intrinsic dimensions straight from a downloaded file by
 * loading it into a hidden media element and waiting for `loadedmetadata`.
 * Works for audio too (dimensions come back 0). Resolves {} on failure/timeout.
 */
function probeMedia(rawPath: string, audioOnly: boolean): Promise<MediaProbe> {
  return new Promise((resolve) => {
    const src = toSafeCapacitorSrc(rawPath);
    if (!src) return resolve({});

    const el = document.createElement(audioOnly ? 'audio' : 'video') as HTMLMediaElement;
    el.preload = 'metadata';
    el.muted = true;
    el.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';

    let settled = false;
    const finish = (probe: MediaProbe) => {
      if (settled) return;
      settled = true;
      el.removeAttribute('src');
      try {
        el.load();
      } catch {
        /* ignore */
      }
      el.remove();
      resolve(probe);
    };

    el.addEventListener('loadedmetadata', () => {
      const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined;
      const v = el as HTMLVideoElement;
      const width = v.videoWidth || undefined;
      const height = v.videoHeight || undefined;
      finish({ duration, width, height });
    });
    el.addEventListener('error', () => finish({}));
    setTimeout(() => finish({}), 6000);

    el.src = src;
    el.load();
  });
}

/* ------------------------------------------------------------------ */
/*  App shell                                                          */
/* ------------------------------------------------------------------ */

const app = $('#app')!;
app.innerHTML = `
  <div class="aurora" aria-hidden="true">
    <span class="blob b1"></span>
    <span class="blob b2"></span>
    <span class="blob b3"></span>
  </div>
  <div class="particles" aria-hidden="true"></div>

  <header class="topbar">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3z" fill="currentColor"/></svg>
      </span>
      <span class="brand-name">MusicAI</span>
    </div>
    <button class="icon-btn" id="open-library" aria-label="Open library">
      <svg viewBox="0 0 24 24" width="22" height="22"><path d="M4 6h16M4 12h16M4 18h10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
    </button>
  </header>

  <main class="screen" id="home">
    <section class="hero">
      <h1 class="hero-title">Grab any <span class="grad">beat</span></h1>
      <p class="hero-sub">Paste a link, pick your vibe, and let it flow.</p>
    </section>

    <section class="card downloader">
      <label class="field">
        <span class="field-label">Media URL</span>
        <div class="input-wrap">
          <input id="url" type="url" inputmode="url" autocomplete="off" spellcheck="false"
                 placeholder="https://youtube.com/watch?v=…" />
          <button class="mini-btn" id="paste" type="button" aria-label="Paste">
            <svg viewBox="0 0 24 24" width="18" height="18"><path d="M9 3h6a2 2 0 0 1 2 2v1h1a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h1V5a2 2 0 0 1 2-2z" stroke="currentColor" stroke-width="1.8" fill="none"/></svg>
          </button>
          <button class="mini-btn" id="clear" type="button" aria-label="Clear" hidden>
            <svg viewBox="0 0 24 24" width="18" height="18"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
          </button>
        </div>
        <span class="field-hint" id="field-hint" role="alert" hidden></span>
      </label>


      <div class="segmented" id="mode" role="tablist" aria-label="Download mode">
        <span class="seg-thumb" aria-hidden="true"></span>
        <button class="seg" data-mode="audio" role="tab" aria-selected="true">Audio</button>
        <button class="seg" data-mode="video" role="tab" aria-selected="false">Video</button>
      </div>

      <div class="quality" id="quality" aria-label="Quality">
        <button class="chip" data-q="best">Best</button>
        <button class="chip" data-q="1080">1080p</button>
        <button class="chip" data-q="720">720p</button>
        <button class="chip" data-q="480">480p</button>
        <button class="chip" data-q="360">360p</button>
      </div>

      <button class="cta" id="download" type="button">
        <span class="cta-label">Download</span>
        <span class="cta-spinner" aria-hidden="true"></span>
      </button>
    </section>

    <section class="progress-card" id="progress-card" hidden>
      <div class="ring-wrap">
        <svg class="ring" viewBox="0 0 120 120">
          <circle class="ring-track" cx="60" cy="60" r="52" />
          <circle class="ring-fill" cx="60" cy="60" r="52" />
        </svg>
        <div class="ring-center">
          <span class="ring-pct" id="pct">0%</span>
          <span class="ring-status" id="status">Starting…</span>
        </div>
      </div>

      <div class="stream-stack" id="stream-stack"></div>

      <div class="progress-meta">
        <div class="meta-row"><span>Speed</span><b id="speed">—</b></div>
        <div class="meta-row"><span>ETA</span><b id="eta">—</b></div>
        <div class="meta-row"><span>Size</span><b id="size">—</b></div>
      </div>

      <div class="error-detail" id="error-detail" hidden>
        <button class="error-detail-toggle" id="error-detail-toggle" type="button">
          <span>Details</span>
          <svg viewBox="0 0 24 24" width="14" height="14"><path d="M6 9l6 6 6-6" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <pre class="error-detail-body" id="error-detail-body"></pre>
      </div>

      <div class="progress-actions">
        <button class="ghost-btn" id="cancel" type="button">Cancel</button>
        <button class="retry-btn" id="retry" type="button" hidden>
          <svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 12a8 8 0 1 1 2.34 5.66M4 12V6m0 6h6" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span>Try again</span>
        </button>
        <button class="ghost-btn" id="dismiss" type="button" hidden>Dismiss</button>
      </div>
    </section>

    <section class="library" id="library-section">
      <div class="section-head">
        <h2>Your Library</h2>
        <span class="count" id="lib-count">0</span>
      </div>
      <div class="lib-list" id="lib-list"></div>
      <div class="empty" id="lib-empty">
        <div class="empty-art" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="34" height="34"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3z" fill="currentColor"/></svg>
        </div>
        <p>Nothing here yet.<br/>Download something to get started.</p>
      </div>
    </section>
  </main>

  <!-- Player bottom sheet -->
  <div class="sheet-backdrop" id="sheet-backdrop" hidden></div>
  <section class="player-sheet" id="player" aria-hidden="true">
    <div class="sheet-head">
      <div class="sheet-grab" id="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-actions">
        <button class="sheet-icon" id="player-open" type="button" aria-label="Open with another app">
          <svg viewBox="0 0 24 24" width="20" height="20"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" stroke="currentColor" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button class="sheet-icon" id="player-share" type="button" aria-label="Share">
          <svg viewBox="0 0 24 24" width="20" height="20"><path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92-1.31-2.92-2.92-2.92z" fill="currentColor"/></svg>
        </button>

      </div>
    </div>
    <div class="player-art" id="player-art">

      <div class="vinyl" aria-hidden="true"></div>
      <div class="eq" aria-hidden="true">
        <span></span><span></span><span></span><span></span><span></span>
      </div>
    </div>
    <div class="player-info">
      <h3 id="player-title">—</h3>
      <p id="player-sub">—</p>
    </div>
    <div class="scrubber">
      <input type="range" id="seek" min="0" max="1000" value="0" step="1" aria-label="Seek" />
      <div class="times"><span id="t-cur">0:00</span><span id="t-dur">0:00</span></div>
    </div>
    <div class="controls">
      <button class="ctrl" id="back10" aria-label="Back 10 seconds">
        <svg viewBox="0 0 24 24" width="26" height="26"><path d="M11 5L4 12l7 7M4 12h9a6 6 0 1 1 0 12" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button class="ctrl play" id="play" aria-label="Play">
        <svg class="i-play" viewBox="0 0 24 24" width="30" height="30"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>
        <svg class="i-pause" viewBox="0 0 24 24" width="30" height="30"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor"/></svg>
      </button>
      <button class="ctrl" id="fwd10" aria-label="Forward 10 seconds">
        <svg viewBox="0 0 24 24" width="26" height="26"><path d="M13 5l7 7-7 7M20 12h-9a6 6 0 1 0 0 12" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </div>
  </section>

  <!-- Confirm-delete modal -->
  <div class="modal-backdrop" id="modal-backdrop" hidden></div>
  <div class="modal" id="delete-modal" role="dialog" aria-modal="true" aria-labelledby="delete-modal-title" hidden>
    <div class="modal-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="26" height="26"><path d="M6 7h12M9 7V5h6v2M8 7l1 12h6l1-12" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </div>
    <h3 class="modal-title" id="delete-modal-title">Remove from library?</h3>
    <p class="modal-body" id="delete-modal-body">This removes it from your list.</p>
    <label class="modal-check" id="delete-file-check">
      <input type="checkbox" id="delete-file-input" />
      <span class="check-box" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="14" height="14"><path d="M5 12l5 5L20 7" stroke="currentColor" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </span>
      <span class="check-label">Also delete the file from this device</span>
    </label>
    <div class="modal-actions">
      <button class="ghost-btn" id="delete-cancel" type="button">Cancel</button>
      <button class="danger-btn" id="delete-confirm" type="button">Remove</button>
    </div>
  </div>

  <!-- Per-item action sheet -->
  <div class="action-backdrop" id="action-backdrop" hidden></div>
  <div class="action-sheet" id="action-sheet" role="dialog" aria-modal="true" aria-labelledby="action-sheet-title" hidden>
    <div class="action-grab" aria-hidden="true"></div>
    <h3 class="action-title" id="action-sheet-title">—</h3>
    <div class="action-list">
      <button class="action-item" id="action-open" type="button">
        <span class="action-ico open" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" stroke="currentColor" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </span>
        <span class="action-label">Open with…</span>
      </button>
      <button class="action-item" id="action-share" type="button">
        <span class="action-ico share" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20"><path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92-1.31-2.92-2.92-2.92z" fill="currentColor"/></svg>
        </span>

        <span class="action-label">Share</span>
      </button>
      <button class="action-item danger" id="action-delete" type="button">
        <span class="action-ico del" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20"><path d="M6 7h12M9 7V5h6v2M8 7l1 12h6l1-12" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </span>
        <span class="action-label">Delete</span>
      </button>
    </div>
  </div>


  <div class="toast" id="toast" role="status" aria-live="polite"></div>
  <div class="confetti" id="confetti" aria-hidden="true"></div>


  <button class="scroll-top" id="scroll-top" type="button" aria-label="Scroll to top" hidden>
    <svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 19V5M5 12l7-7 7 7" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>
`;


/* ------------------------------------------------------------------ */
/*  Particles                                                          */
/* ------------------------------------------------------------------ */

(function spawnParticles() {
  const host = $('.particles')!;
  const count = 18;
  for (let i = 0; i < count; i++) {
    const p = document.createElement('span');
    p.style.left = `${Math.random() * 100}%`;
    p.style.animationDelay = `${Math.random() * 12}s`;
    p.style.animationDuration = `${10 + Math.random() * 10}s`;
    p.style.opacity = `${0.15 + Math.random() * 0.4}`;
    const size = 2 + Math.random() * 4;
    p.style.width = `${size}px`;
    p.style.height = `${size}px`;
    host.appendChild(p);
  }
})();

/* ------------------------------------------------------------------ */
/*  Toast                                                              */
/* ------------------------------------------------------------------ */

let toastTimer: number | undefined;
function toast(message: string, kind: 'info' | 'error' = 'info') {
  const el = $('#toast')!;
  el.textContent = message;
  el.className = `toast show ${kind}`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.className = 'toast';
  }, 3200);
}

/* ------------------------------------------------------------------ */
/*  Downloader state                                                   */
/* ------------------------------------------------------------------ */

type Mode = 'audio' | 'video';
type Quality = 'best' | 1080 | 720 | 480 | 360;

let mode: Mode = 'audio';
let quality: Quality = 'best';


const urlInput = $('#url') as HTMLInputElement;
const clearBtn = $('#clear') as HTMLButtonElement;
const downloadBtn = $('#download') as HTMLButtonElement;
const progressCard = $('#progress-card') as HTMLElement;
// Declared here (before autoSwitchMode) so the helper can reference it safely.
const modeEl = $('#mode')!;

let autoSwitchTimer: number | undefined;

urlInput.addEventListener('input', () => {
  clearBtn.hidden = urlInput.value.length === 0;
  // Clear any stale validation hint as soon as the user edits.
  showFieldHint(null);
  // Debounced platform detection so pasting/typing a link auto-picks the mode
  // once the user pauses — feels like they tapped the segment themselves.
  window.clearTimeout(autoSwitchTimer);
  autoSwitchTimer = window.setTimeout(() => {
    if (urlInput.value.trim()) autoSwitchMode(urlInput.value);
  }, 400);
});



clearBtn.addEventListener('click', () => {
  urlInput.value = '';
  clearBtn.hidden = true;
  urlInput.focus();
});

/**
 * Read the clipboard. On a native platform the WebView blocks the browser
 * Clipboard API, so we use Capacitor's native plugin; on web/dev we fall back
 * to navigator.clipboard. Returns '' if nothing could be read.
 */
async function readClipboard(): Promise<string> {
  try {
    if (Capacitor.isNativePlatform()) {
      const { value } = await Clipboard.read();
      return value ?? '';
    }
    return (await navigator.clipboard.readText()) ?? '';
  } catch {
    return '';
  }
}

/**
 * Detect the platform of a URL and the mode it implies.
 * Returns the platform's display name + suggested mode, or null if unknown.
 * Video-first platforms → 'video'; audio-first platforms → 'audio'.
 */
function detectPlatform(raw: string): { name: string; mode: Mode } | null {
  let host: string;
  try {
    const input = raw.trim();
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input);
    host = new URL(hasScheme ? input : `https://${input}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  // Strip a leading "www." / "m." / "music." etc. for matching.
  const bare = host.replace(/^(www\.|m\.|mobile\.|music\.)/, '');

  const VIDEO: Array<[RegExp, string]> = [
    [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/, 'YouTube'],
    [/(^|\.)facebook\.com$|(^|\.)fb\.watch$/, 'Facebook'],
    [/(^|\.)instagram\.com$/, 'Instagram'],
    [/(^|\.)tiktok\.com$/, 'TikTok'],
    [/(^|\.)twitter\.com$|(^|\.)x\.com$/, 'X'],
    [/(^|\.)vimeo\.com$/, 'Vimeo'],
    [/(^|\.)dailymotion\.com$/, 'Dailymotion'],
    [/(^|\.)twitch\.tv$/, 'Twitch'],
    [/(^|\.)reddit\.com$|(^|\.)redd\.it$/, 'Reddit'],
    [/(^|\.)pinterest\.[a-z.]+$/, 'Pinterest'],
    [/(^|\.)snapchat\.com$/, 'Snapchat'],
    [/(^|\.)linkedin\.com$/, 'LinkedIn'],
    [/(^|\.)rumble\.com$/, 'Rumble'],
    [/(^|\.)bilibili\.com$/, 'Bilibili'],
  ];
  const AUDIO: Array<[RegExp, string]> = [
    [/(^|\.)spotify\.com$/, 'Spotify'],
    [/(^|\.)soundcloud\.com$/, 'SoundCloud'],
    [/(^|\.)music\.apple\.com$|(^|\.)itunes\.apple\.com$/, 'Apple Music'],
    [/(^|\.)deezer\.com$/, 'Deezer'],
    [/(^|\.)tidal\.com$/, 'Tidal'],
    [/(^|\.)bandcamp\.com$/, 'Bandcamp'],
    [/(^|\.)audiomack\.com$/, 'Audiomack'],
    [/(^|\.)mixcloud\.com$/, 'Mixcloud'],
    [/(^|\.)pandora\.com$/, 'Pandora'],
  ];

  for (const [re, name] of VIDEO) if (re.test(bare)) return { name, mode: 'video' };
  for (const [re, name] of AUDIO) if (re.test(bare)) return { name, mode: 'audio' };
  return null;
}

/**
 * Switch the download mode by "clicking" the matching segment button, so the
 * change reuses the exact same handler a real tap would — the thumb slides,
 * aria-selected updates, and the quality chips dim/undim identically. Only
 * acts when the mode actually differs, so it never fights the user.
 */
function autoSwitchMode(raw: string) {
  const platform = detectPlatform(raw);
  if (!platform || platform.mode === mode) return;
  const segBtn = modeEl.querySelector<HTMLButtonElement>(`.seg[data-mode="${platform.mode}"]`);
  if (!segBtn) return;
  segBtn.click();
  toast(`Switched to ${platform.mode === 'video' ? 'Video' : 'Audio'} for ${platform.name}`, 'info');
}

$('#paste')!.addEventListener('click', async () => {
  const text = (await readClipboard()).trim();
  if (text) {
    urlInput.value = text;
    clearBtn.hidden = false;
    urlInput.focus();
    autoSwitchMode(text);
  } else {
    toast('Clipboard is empty', 'error');
  }
});


// Mode segmented control
modeEl.querySelectorAll<HTMLButtonElement>('.seg').forEach((btn) => {

  btn.addEventListener('click', () => {
    mode = btn.dataset.mode as Mode;
    modeEl.querySelectorAll<HTMLButtonElement>('.seg').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    modeEl.classList.toggle('is-video', mode === 'video');
    // Quality only matters for video; dim it for audio.
    $('#quality')!.classList.toggle('disabled', mode === 'audio');
  });
});
modeEl.querySelector<HTMLButtonElement>('.seg[data-mode="audio"]')!.classList.add('active');
$('#quality')!.classList.add('disabled');

// Quality chips
const qualityEl = $('#quality')!;
qualityEl.querySelectorAll<HTMLButtonElement>('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    if (mode === 'audio') return;
    const q = chip.dataset.q!;
    quality = (q === 'best' ? 'best' : (Number(q) as Quality));
    qualityEl.querySelectorAll<HTMLButtonElement>('.chip').forEach((c) => {
      c.classList.toggle('active', c === chip);
    });
  });
});
qualityEl.querySelector<HTMLButtonElement>('.chip[data-q="best"]')!.classList.add('active');

/* ------------------------------------------------------------------ */
/*  Progress ring                                                      */
/* ------------------------------------------------------------------ */

const RING_CIRC = 2 * Math.PI * 52;
const ringFill = $('.ring-fill') as unknown as SVGCircleElement;
ringFill.style.strokeDasharray = `${RING_CIRC}`;
ringFill.style.strokeDashoffset = `${RING_CIRC}`;

let maxPct = 0;
function setProgress(pct: number) {
  const clamped = Math.max(0, Math.min(100, pct));
  // Monotonic: never let the ring move backward (guards against wobbling
  // downloaded_bytes and the denominator growing when a 2nd stream appears).
  maxPct = Math.max(maxPct, clamped);
  ringFill.style.strokeDashoffset = `${RING_CIRC * (1 - maxPct / 100)}`;
  $('#pct')!.textContent = `${Math.round(maxPct)}%`;
}

/* ------------------------------------------------------------------ */
/*  Stream stack (generic N-bar progress)                              */
/* ------------------------------------------------------------------ */

type StreamKey = 'video' | 'audio' | 'merged' | 'unknown';

interface StreamBar {
  key: StreamKey;
  downloaded: number;
  total: number;
  el: HTMLElement;
  fill: HTMLElement;
  pctEl: HTMLElement;
  sizeEl: HTMLElement;
  done: boolean;
  _shownPct?: number;
  totalIsEstimate?: boolean;
  frac: number; // 0..1, sourced from YtdlProgress.progress
}

const STREAM_META: Record<StreamKey, { label: string; color: string }> = {
  video: { label: 'Video', color: '#7c5cff' },
  audio: { label: 'Audio', color: '#22d3ee' },
  merged: { label: 'Download', color: '#f472b6' },
  unknown: { label: 'Download', color: '#facc15' },
};

let streamBars: StreamBar[] = [];
let currentKey: StreamKey | null = null;
const streamStack = $('#stream-stack') as HTMLElement;

function resetStreamStack() {
  streamBars = [];
  currentKey = null;
  streamStack.innerHTML = '';
}

/** Get (or create) the bar for a given stream, revealing it with a stagger. */
function ensureBar(key: StreamKey): StreamBar {
  const existing = streamBars.find((b) => b.key === key);
  if (existing) return existing;

  const meta = STREAM_META[key];
  const row = document.createElement('div');
  row.className = 'stream-row';
  row.style.animationDelay = `${streamBars.length * 90}ms`;
  row.innerHTML = `
    <div class="stream-head">
      <span class="stream-label">${meta.label}</span>
      <span class="stream-pct">0%</span>
    </div>
    <div class="stream-track">
      <div class="stream-fill" style="background:${meta.color}; box-shadow:0 0 12px -2px ${meta.color}"></div>
    </div>
    <div class="stream-size">—</div>
  `;
  streamStack.appendChild(row);

  const bar: StreamBar = {
    key,
    downloaded: 0,
    total: 0,
    el: row,
    fill: row.querySelector('.stream-fill') as HTMLElement,
    pctEl: row.querySelector('.stream-pct') as HTMLElement,
    sizeEl: row.querySelector('.stream-size') as HTMLElement,
    done: false,
    frac: 0,
  };
  streamBars.push(bar);
  return bar;
}

function renderStreamBar(bar: StreamBar) {
  // Percentage comes straight from the native progress field (bar.frac).
  // Monotonic: the bar fill never shrinks.
  const shown = Math.max(bar._shownPct ?? 0, bar.frac * 100);
  bar._shownPct = shown;
  bar.fill.style.width = `${shown}%`;
  bar.pctEl.textContent = `${Math.round(shown)}%`;
  bar.sizeEl.textContent =
    bar.total > 0
      ? `${formatBytes(bar.downloaded)} / ${formatBytes(bar.total)}`
      : formatBytes(bar.downloaded);

  const isDone = bar.frac >= 0.999;
  if (isDone && !bar.done) {
    bar.done = true;
    bar.el.classList.add('complete');
  } else if (!isDone && bar.done) {
    bar.done = false;
    bar.el.classList.remove('complete');
  }
  // Highlight the active bar.
  streamBars.forEach((b) => b.el.classList.toggle('active', b === bar && !b.done));
}

function combinedProgress(): { downloaded: number; total: number; pct: number } {
  if (streamBars.length === 0) return { downloaded: 0, total: 0, pct: 0 };

  const hasVideo = streamBars.some((b) => b.key === 'video');
  const hasAudio = streamBars.some((b) => b.key === 'audio');
  const twoStreams = hasVideo && hasAudio;

  const share = (bar: StreamBar) => {
    if (mode === 'audio') return 1.0;
    // Video mode, only one stream seen so far: a lone video bar is "undecided"
    // (audio may still arrive) → soft-cap at 80% so the ring doesn't hit 100%
    // before audio starts. A lone merged/audio bar gets full weight.
    if (!twoStreams) return bar.key === 'video' ? 0.80 : 1.0;
    return bar.key === 'audio' ? 0.20 : 0.80;
  };

  const downloaded = streamBars.reduce((a, b) => a + b.downloaded, 0);
  const total = streamBars.reduce((a, b) => a + b.total, 0);
  // Blend each stream's native fraction (from YtdlProgress.progress) by weight.
  const pct = streamBars.reduce((a, b) => a + b.frac * share(b), 0) * 100;
  return { downloaded, total, pct };
}

const cancelBtn = $('#cancel') as HTMLButtonElement;
const retryBtn = $('#retry') as HTMLButtonElement;
const dismissBtn = $('#dismiss') as HTMLButtonElement;
const errorDetail = $('#error-detail') as HTMLElement;
const errorDetailBody = $('#error-detail-body') as HTMLElement;

/* ------------------------------------------------------------------ */
/*  Download state machine                                             */
/* ------------------------------------------------------------------ */

/**
 * Single source of truth for the download flow. Every async continuation and
 * timer checks `runId` against `currentRunId` before touching the DOM, so a
 * stale timer from a previous run can never mutate a newer run's UI.
 *
 *   idle ──start──▶ downloading ──result──▶ finalizing ──▶ done
 *                      │                        │
 *                      ├─abort──▶ cancelled      └─(probe/thumbnail)
 *                      └─error──▶ error
 */
type DownloadPhase = 'idle' | 'downloading' | 'finalizing' | 'done' | 'cancelled' | 'error';

interface DownloadState {
  phase: DownloadPhase;
  runId: number;
  /** Snapshot of the options captured at start (so mid-flight toggles don't
   *  corrupt the saved item). */
  mode: Mode;
  quality: Quality;
  task: DownloadTask | null;
}

let currentRunId = 0;
let dlState: DownloadState = {
  phase: 'idle',
  runId: 0,
  mode: 'audio',
  quality: 'best',
  task: null,
};

/** True while a run is in flight (downloading or finalizing). */
function isBusy(): boolean {
  return dlState.phase === 'downloading' || dlState.phase === 'finalizing';
}

/** True if `runId` is still the active run. */
function isCurrentRun(runId: number): boolean {
  return runId === currentRunId;
}

/** Reset the card to a clean "downloading" state (clears cancel/error/done). */
function resetProgressUI() {
  maxPct = 0;
  setProgress(0);
  $('#status')!.textContent = 'Starting…';
  $('#speed')!.textContent = '—';
  $('#eta')!.textContent = '—';
  $('#size')!.textContent = '—';
  resetStreamStack();
  progressCard.classList.remove('cancelling', 'cancelled', 'error', 'done', 'merging', 'shake');
  cancelBtn.hidden = false;
  cancelBtn.disabled = false;
  cancelBtn.textContent = 'Cancel';
  retryBtn.hidden = true;
  dismissBtn.hidden = true;
  errorDetail.hidden = true;
  errorDetail.classList.remove('open');
  errorDetailBody.textContent = '';
}

/** Optimistic cancel: react instantly, before native confirms. */
function enterCancellingState() {
  progressCard.classList.add('cancelling');
  progressCard.classList.remove('merging');
  $('#status')!.textContent = 'Cancelling…';
  cancelBtn.disabled = true;
  cancelBtn.textContent = 'Cancelling…';
  // Dissolve the stream bars with a stagger.
  streamBars.forEach((b, i) => {
    b.el.style.animationDelay = `${i * 90}ms`;
    b.el.classList.add('dissolve');
  });
}

/** Calm "cancelled" end-state — neutral, not an error. */
function enterCancelledState(runId: number) {
  progressCard.classList.remove('cancelling');
  progressCard.classList.add('cancelled');
  $('#status')!.textContent = 'Cancelled';
  cancelBtn.hidden = true;
  retryBtn.hidden = true;
  dismissBtn.hidden = true;
  setTimeout(() => {
    if (!isCurrentRun(runId)) return;
    progressCard.classList.remove('show');
    setTimeout(() => {
      if (!isCurrentRun(runId)) return;
      progressCard.hidden = true;
      progressCard.classList.remove('cancelled');
    }, 300);
  }, 900);
}

/** Error end-state — red, shake, retry/dismiss. */
function enterErrorState(headline: string, detail: string) {
  progressCard.classList.remove('cancelling', 'merging');
  progressCard.classList.add('error');
  $('#status')!.textContent = headline;
  cancelBtn.hidden = true;
  retryBtn.hidden = false;
  dismissBtn.hidden = false;
  if (detail) {
    errorDetail.hidden = false;
    errorDetailBody.textContent = detail;
  } else {
    errorDetail.hidden = true;
  }
  // Re-trigger the shake animation.
  progressCard.classList.remove('shake');
  void progressCard.offsetWidth;
  progressCard.classList.add('shake');
}


/* ------------------------------------------------------------------ */
/*  URL pre-validation                                                 */
/* ------------------------------------------------------------------ */

type UrlCheck = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Cheap, offline sanity check so obviously-invalid input (phone numbers, bare
 * words, non-http schemes, hostless strings) fails instantly instead of waiting
 * for yt-dlp to reject it. We deliberately do NOT whitelist domains — yt-dlp
 * supports 1000+ sites, so anything that parses to a real host is allowed
 * through and left for yt-dlp to decide.
 */
function validateUrl(raw: string): UrlCheck {
  const input = raw.trim();

  // 1. Empty
  if (!input) return { ok: false, reason: 'Paste a media URL first' };

  // 2. Phone number: only digits, spaces, +, -, (), . and at least 7 digits.
  //    e.g. "+1 555 123 4567", "07911 123456", "(555) 123-4567"
  const digits = input.replace(/\D/g, '');
  if (/^[+\d][\d\s().-]+$/.test(input) && digits.length >= 7) {
    return { ok: false, reason: 'That looks like a phone number, not a link' };
  }

  // 3. Has a scheme? If so it must be http(s).
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input);
  if (hasScheme && !/^https?:\/\//i.test(input)) {
    return { ok: false, reason: 'Only http(s) links are supported' };
  }

  // 4. No scheme and no dot → a bare word / random name ("lofi beats", "myvideo")
  if (!hasScheme && !input.includes('.')) {
    return { ok: false, reason: "That doesn't look like a link" };
  }

  // 5. Parse it. Prepend https:// if the user omitted the scheme
  //    (e.g. "youtube.com/watch?v=…").
  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? input : `https://${input}`);
  } catch {
    return { ok: false, reason: "That doesn't look like a valid link" };
  }

  // 6. Host must be a real domain (has a dot) or localhost.
  const host = parsed.hostname;
  const hostOk = host === 'localhost' || /^[^\s.]+(\.[^\s.]+)+$/.test(host);
  if (!hostOk) return { ok: false, reason: "That doesn't look like a valid link" };

  // 7. Accept — return the normalized URL (with scheme) for the native call.
  return { ok: true, url: parsed.href };
}

/** Show/clear the inline hint under the URL input. */
function showFieldHint(message: string | null) {
  const hint = $('#field-hint');
  if (!hint) return;
  if (message) {
    hint.textContent = message;
    hint.hidden = false;
    hint.classList.add('show');
  } else {
    hint.classList.remove('show');
    hint.hidden = true;
  }
}

/** Map an error code to a friendly headline + detail. */
function friendlyError(err: unknown): { headline: string; detail: string } {
  if (err instanceof YtdlError) {
    const detail = err.details || err.message;
    switch (err.code) {
      case 'NETWORK_ERROR':
        return { headline: 'Connection problem', detail };
      case 'INVALID_URL':
        return { headline: "That link doesn't look right", detail };
      case 'UNSUPPORTED_URL':
        return { headline: "This site isn't supported", detail };
      case 'GEO_BLOCKED':
        return { headline: 'Not available in your region', detail };
      case 'NOT_LIVE':
        return { headline: "This channel isn't live", detail };
      case 'FORMAT_UNAVAILABLE':
        return { headline: "That quality isn't available", detail };
      case 'PROCESSING_ERROR':
        return { headline: "Couldn't finish the file", detail };
      case 'ACCESS_DENIED':
        return { headline: 'Access denied', detail };
      case 'NOT_FOUND':
        return { headline: 'Video not found', detail };
      case 'RATE_LIMITED':
        return { headline: 'Too many requests', detail };
      case 'STORAGE_ERROR':
        return { headline: 'Storage problem', detail };
      case 'PRIVATE':
        return { headline: 'This video is private', detail };
      case 'AGE_RESTRICTED':
        return { headline: 'Age-restricted', detail };
      case 'UNAVAILABLE':
        return { headline: 'Video unavailable', detail };
      default:
        return { headline: 'Download failed', detail };
    }
  }
  return { headline: 'Download failed', detail: err instanceof Error ? err.message : '' };
}


/* ------------------------------------------------------------------ */
/*  Download flow                                                      */
/* ------------------------------------------------------------------ */

downloadBtn.addEventListener('click', startDownload);

async function startDownload() {
  // Fail fast on obviously-invalid input (phone numbers, bare words, non-http
  // schemes, hostless strings) before touching the native layer.
  const check = validateUrl(urlInput.value);
  if (!check.ok) {
    urlInput.focus();
    const wrap = urlInput.closest('.input-wrap');
    wrap?.classList.add('shake');
    setTimeout(() => wrap?.classList.remove('shake'), 500);
    showFieldHint(check.reason);
    toast(check.reason, 'error');
    return;
  }

  // Guard against double-start (rapid taps / Retry + Download). Checked
  // synchronously BEFORE any await so two calls can't both slip through.
  if (isBusy()) return;

  const url = check.url;

  // Snapshot the options now — a mid-flight Audio/Video toggle must not change
  // what we save for this run.
  const runMode = mode;
  const runQuality = quality;
  const runId = ++currentRunId;

  dlState = { phase: 'downloading', runId, mode: runMode, quality: runQuality, task: null };

  resetProgressUI();
  progressCard.hidden = false;
  requestAnimationFrame(() => {
    if (isCurrentRun(runId)) progressCard.classList.add('show');
  });
  downloadBtn.classList.add('loading');
  downloadBtn.disabled = true;

  const task = Ytdl.download({
    url,
    audioOnly: runMode === 'audio',
    quality: runMode === 'audio' ? undefined : runQuality,
  });
  dlState.task = task;

  const onProgress = (e: Event) => {
    // Ignore late events from a superseded/cancelled run.
    if (!isCurrentRun(runId) || dlState.phase !== 'downloading') return;
    const p = (e as CustomEvent<YtdlProgress>).detail;
    if (p.status === 'downloading') {

      // The stream (video / audio / merged) is identified natively from the
      // top-level info_dict codecs; each stream gets its own bar.
      const key: StreamKey = p.stream ?? 'unknown';

      // When a new stream starts, the previous one is definitively finished —
      // snap it to 100% even if it never emitted a final 100% event.
      if (currentKey && currentKey !== key) {
        const prev = streamBars.find((b) => b.key === currentKey);
        if (prev) {
          // Snap the finished stream to a full bar. renderStreamBar derives the
          // fill from `frac`, so set it (and the monotonic shown value) to 1 —
          // otherwise the bar stays at its last partial % even though it's done.
          prev.frac = 1;
          prev._shownPct = 100;
          prev.downloaded = prev.total || prev.downloaded;
          prev.done = true;
          prev.el.classList.add('complete');
          renderStreamBar(prev);
        }
      }
      currentKey = key;

      const bar = ensureBar(key);
      // Percentage comes straight from the native progress field. Monotonic so
      // the fill never shrinks.
      bar.frac = Math.max(bar.frac, Math.max(0, Math.min(100, p.progress ?? 0)) / 100);
      // Raw bytes for the size readout only — never locked or clamped.
      bar.downloaded = p.downloadedBytes ?? bar.downloaded;
      bar.total = p.totalBytes ?? bar.total;
      renderStreamBar(bar);

      // Ring + size reflect the combined total across all streams.
      const combined = combinedProgress();
      setProgress(combined.pct);
      $('#size')!.textContent =
        combined.total > 0
          ? `${formatBytes(combined.downloaded)} / ${formatBytes(combined.total)}`
          : formatBytes(combined.downloaded);

      // Merge phase: both video and audio streams are present and complete.
      const hasVideo = streamBars.some((b) => b.key === 'video');
      const hasAudio = streamBars.some((b) => b.key === 'audio');
      const merging =
        hasVideo &&
        hasAudio &&
        streamBars.filter((b) => b.key === 'video' || b.key === 'audio').every((b) => b.done);
      if (merging) {
        $('#status')!.textContent = 'Finishing…';
        progressCard.classList.add('merging');
      } else if (combined.total === 0) {
        // Unknown total size (e.g. live/streamed): show an indeterminate ring
        // instead of a stuck 0%.
        $('#status')!.textContent = 'Downloading…';
        progressCard.classList.add('merging');
      } else {
        $('#status')!.textContent = STREAM_META[key].label === 'Download'
          ? 'Downloading…'
          : `Downloading ${STREAM_META[key].label.toLowerCase()}…`;
        progressCard.classList.remove('merging');
      }

      $('#speed')!.textContent = p.speed || '—';
      $('#eta')!.textContent = p.eta || '—';
    } else if (p.status === 'finished') {
      // Guarantee every bar is complete even if a stream never emitted a final event.
      streamBars.forEach((b) => {
        b.frac = 1;
        b.done = true;
        b.el.classList.add('complete');
        renderStreamBar(b);
      });
      setProgress(100);
      $('#status')!.textContent = 'Finishing…';
    }
  };
  task.addEventListener('progress', onProgress);

  try {
    const result = await task.result;
    // The native promise resolved — we're past the point of no return. If the
    // run was superseded (shouldn't happen, but be safe), bail without touching
    // the UI.
    if (!isCurrentRun(runId)) return;

    // Enter the finalizing phase: result is in hand, but we still need to
    // capture a thumbnail + probe metadata. Cancel is no longer meaningful here.
    dlState.phase = 'finalizing';
    setProgress(100);
    $('#status')!.textContent = 'Done!';
    progressCard.classList.add('done');
    // Hide the cancel affordance — aborting a resolved task is a no-op and
    // would otherwise leave the card stuck on "Cancelling…".
    cancelBtn.hidden = true;
    burstConfetti();

    const audioOnly = runMode === 'audio';
    const mediaPath = result.filePath || result.webPath;
    // For videos, grab a real preview frame so the library shows a thumbnail
    // instead of a gradient. Audio items keep the vinyl look.
    let thumbnail: string | undefined;
    if (!audioOnly) {
      thumbnail = (await captureVideoThumbnail(mediaPath)) ?? undefined;
    }
    // Read duration + resolution straight from the downloaded file.
    const probe = await probeMedia(mediaPath, audioOnly);

    // A newer run may have started while we were probing — don't clobber it.
    if (!isCurrentRun(runId)) return;

    const item: LibraryItem = {
      id: makeId(),
      title: result.title || 'Untitled',
      webPath: result.webPath,
      filePath: result.filePath,
      audioOnly,
      createdAt: Date.now(),
      thumbnail,
      format: formatFromPath(mediaPath),
      duration: probe.duration,
      width: probe.width,
      height: probe.height ?? (result.height ? Number(result.height) || undefined : undefined),
    };
    // Mark the run done BEFORE rendering, so the collapse timer scheduled in
    // `finally` is guaranteed even if renderLibrary/toast were to throw.
    dlState.phase = 'done';
    renderLibrary(addToLibrary(item));
    toast('Download complete', 'info');

    // Auto-open the player for the freshly downloaded item. Don't autoplay —

    // a timer isn't a user gesture, so play() would be blocked. The user taps
    // Play (a real gesture) to start. Guard against the item being deleted or a
    // new run starting before the timer fires.
    setTimeout(() => {
      if (!isCurrentRun(runId)) return;
      if (!loadLibrary().some((i) => i.id === item.id)) return;
      openPlayer(item, false);
    }, 650);
  } catch (err) {
    if (!isCurrentRun(runId)) return;
    if (err instanceof YtdlError && err.code === 'ABORTED') {
      // User cancel — neutral end-state, not an error.
      dlState.phase = 'cancelled';
      enterCancelledState(runId);
    } else {
      dlState.phase = 'error';
      const { headline, detail } = friendlyError(err);
      enterErrorState(headline, detail);
    }
  } finally {
    // Only clear the task if this run is still the active one — a newer run
    // owns its own task.
    if (isCurrentRun(runId)) {
      dlState.task = null;
      downloadBtn.classList.remove('loading');
      downloadBtn.disabled = false;
      // Collapse the progress card shortly after success.
      if (dlState.phase === 'done') {
        setTimeout(() => {
          if (!isCurrentRun(runId)) return;
          progressCard.classList.remove('show');
          setTimeout(() => {
            if (!isCurrentRun(runId)) return;
            progressCard.hidden = true;
          }, 300);
        }, 1400);
      }
    }
  }
}

// Cancel: optimistic — react instantly, then abort (which rejects locally).
// Only valid while actually downloading; in the finalizing phase the task has
// already resolved and abort is a no-op.
cancelBtn.addEventListener('click', () => {
  if (dlState.phase !== 'downloading' || !dlState.task) return;
  enterCancellingState();
  void dlState.task.abort();
});

// Retry: re-run the same URL/mode/quality. Only from a terminal state.
retryBtn.addEventListener('click', () => {
  if (isBusy()) return;
  void startDownload();
});

// Dismiss: collapse the error card.
dismissBtn.addEventListener('click', () => {
  const runId = currentRunId;
  progressCard.classList.remove('show');
  setTimeout(() => {
    if (!isCurrentRun(runId)) return;
    progressCard.hidden = true;
    progressCard.classList.remove('error', 'shake');
  }, 300);
});


// Toggle the collapsible error detail.
$('#error-detail-toggle')!.addEventListener('click', () => {
  errorDetail.classList.toggle('open');
});

/* ------------------------------------------------------------------ */
/*  Confetti                                                           */
/* ------------------------------------------------------------------ */

function burstConfetti() {
  const host = $('#confetti')!;
  const colors = ['#7c5cff', '#22d3ee', '#f472b6', '#facc15', '#34d399'];
  for (let i = 0; i < 40; i++) {
    const piece = document.createElement('span');
    piece.className = 'confetti-piece';
    piece.style.left = '50%';
    piece.style.top = '40%';
    piece.style.background = colors[i % colors.length];
    const angle = Math.random() * Math.PI * 2;
    const dist = 80 + Math.random() * 220;
    piece.style.setProperty('--dx', `${Math.cos(angle) * dist}px`);
    piece.style.setProperty('--dy', `${Math.sin(angle) * dist}px`);
    piece.style.setProperty('--rot', `${Math.random() * 720 - 360}deg`);
    piece.style.animationDelay = `${Math.random() * 0.1}s`;
    host.appendChild(piece);
    setTimeout(() => piece.remove(), 1200);
  }
}

/* ------------------------------------------------------------------ */
/*  Library                                                            */
/* ------------------------------------------------------------------ */

const libList = $('#lib-list')!;
const libEmpty = $('#lib-empty')!;
const libCount = $('#lib-count')!;

function renderLibrary(items: LibraryItem[]) {
  libCount.textContent = String(items.length);
  libEmpty.hidden = items.length > 0;
  libList.innerHTML = '';

  items.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'lib-item';
    row.style.animationDelay = `${Math.min(index * 60, 400)}ms`;
    row.dataset.id = item.id;

    // Build the art tile:
    //  - video with a captured frame → real thumbnail
    //  - audio → vinyl record + mini equalizer (music look & feel)
    //  - video without a frame → gradient + play icon
    let artClass = 'lib-art';
    let artStyle = '';
    let artInner = '';
    if (item.thumbnail) {
      artClass += ' has-thumb';
      artInner = `<img class="lib-thumb" src="${item.thumbnail}" alt="" loading="lazy" />`;
    } else if (item.audioOnly) {
      artClass += ' audio';
      artStyle = ` style="--art-hue:${hueFor(item.title)}"`;
      artInner = `
        <span class="vinyl-mini" aria-hidden="true"></span>
        <span class="eq-mini" aria-hidden="true">
          <span></span><span></span><span></span><span></span>
        </span>`;
    } else {
      artStyle = ` style="background:${gradientFor(item.title)}"`;
      artInner = `<svg viewBox="0 0 24 24" width="20" height="20"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>`;
    }

    // Subtitle: the type is obvious from the art, so show useful, non-repetitive
    // info instead.
    //  - Audio: format (varies: M4A/WEBM/OPUS…) + duration.
    //  - Video: resolution (W×H, else Hp); fall back to the format (MP4) when
    //    resolution is unknown. Never the word "Video".
    const fmt = item.format || formatFromPath(item.filePath || item.webPath);
    const dur = item.duration ? formatTime(item.duration) : '';
    let sub: string;
    if (item.audioOnly) {
      sub = ['♪ ' + (fmt || 'Audio'), dur].filter(Boolean).join(' · ');
    } else {
      const res = item.width && item.height ? `${item.width}×${item.height}` : item.height ? `${item.height}p` : '';
      sub = res || fmt || '';
    }

    row.innerHTML = `
      <div class="${artClass}"${artStyle}>
        ${artInner}
      </div>
      <div class="lib-text">
        <span class="lib-title">${escapeHtml(item.title)}</span>
        <span class="lib-sub">${escapeHtml(sub)}</span>
      </div>
      <button class="lib-more" aria-label="More actions">
        <svg viewBox="0 0 24 24" width="20" height="20"><circle cx="5" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="19" cy="12" r="1.8" fill="currentColor"/></svg>
      </button>
    `;

    // Tap → open player. Long-press (~450ms) → open the action sheet.
    // `longPressFired` suppresses the click that follows a long-press so the
    // player doesn't also open.
    let longPressTimer: number | undefined;
    let longPressFired = false;

    const cancelLongPress = () => {
      if (longPressTimer !== undefined) {
        window.clearTimeout(longPressTimer);
        longPressTimer = undefined;
      }
      row.classList.remove('pressing');
    };

    row.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('.lib-more')) return;
      longPressFired = false;
      row.classList.add('pressing');
      longPressTimer = window.setTimeout(() => {
        longPressFired = true;
        row.classList.remove('pressing');
        openActionSheet(item, row);
      }, 450);
    });
    row.addEventListener('pointerup', cancelLongPress);
    row.addEventListener('pointerleave', cancelLongPress);
    row.addEventListener('pointercancel', cancelLongPress);

    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.lib-more')) return;
      if (longPressFired) {
        longPressFired = false;
        return;
      }
      openPlayer(item);
    });

    row.querySelector('.lib-more')!.addEventListener('click', (e) => {
      e.stopPropagation();
      openActionSheet(item, row);
    });


    libList.appendChild(row);

  });
}

/* ------------------------------------------------------------------ */
/*  Confirm-delete modal                                               */
/* ------------------------------------------------------------------ */

const modalBackdrop = $('#modal-backdrop') as HTMLElement;
const deleteModal = $('#delete-modal') as HTMLElement;
const deleteBody = $('#delete-modal-body') as HTMLElement;
const deleteFileInput = $('#delete-file-input') as HTMLInputElement;
const deleteConfirmBtn = $('#delete-confirm') as HTMLButtonElement;
const deleteCancelBtn = $('#delete-cancel') as HTMLButtonElement;

let pendingDelete: { item: LibraryItem; row: HTMLElement } | null = null;
let lastFocused: HTMLElement | null = null;

function openDeleteModal(item: LibraryItem, row: HTMLElement) {
  pendingDelete = { item, row };
  lastFocused = document.activeElement as HTMLElement | null;

  deleteBody.textContent = `“${item.title}” will be removed from your list. The downloaded file stays on your device unless you check the box below.`;
  deleteFileInput.checked = false;
  deleteConfirmBtn.textContent = 'Remove';

  modalBackdrop.hidden = false;
  deleteModal.hidden = false;
  // Next frame so the CSS transition runs from the hidden state.
  requestAnimationFrame(() => {
    modalBackdrop.classList.add('show');
    deleteModal.classList.add('show');
  });
  // Focus the safe action first.
  setTimeout(() => deleteCancelBtn.focus(), 60);
}

function closeDeleteModal() {
  modalBackdrop.classList.remove('show');
  deleteModal.classList.remove('show');
  setTimeout(() => {
    modalBackdrop.hidden = true;
    deleteModal.hidden = true;
  }, 220);
  pendingDelete = null;
  lastFocused?.focus?.();
}

// Reflect the checkbox in the confirm button label.
deleteFileInput.addEventListener('change', () => {
  deleteConfirmBtn.textContent = deleteFileInput.checked ? 'Delete file' : 'Remove';
});

deleteCancelBtn.addEventListener('click', closeDeleteModal);
modalBackdrop.addEventListener('click', closeDeleteModal);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !deleteModal.hidden) closeDeleteModal();
});

deleteConfirmBtn.addEventListener('click', async () => {
  if (!pendingDelete) return;
  const { item, row } = pendingDelete;
  const alsoDeleteFile = deleteFileInput.checked;
  const filePath = item.filePath || item.webPath;

  // Lock the modal while we work.
  deleteConfirmBtn.disabled = true;
  deleteCancelBtn.disabled = true;
  deleteConfirmBtn.textContent = alsoDeleteFile ? 'Deleting…' : 'Removing…';

  let fileDeleted = false;
  if (alsoDeleteFile && filePath) {
    try {
      const res = await Ytdl.deleteFile({ filePath });
      fileDeleted = res.deleted;
    } catch {
      fileDeleted = false;
    }
  }

  // Animate the row out, then drop it from the registry.
  row.classList.add('removing');
  setTimeout(() => {
    renderLibrary(removeFromLibrary(item.id));
    if (player.item?.id === item.id) closePlayer();
  }, 260);

  deleteConfirmBtn.disabled = false;
  deleteCancelBtn.disabled = false;
  closeDeleteModal();

  if (alsoDeleteFile) {
    toast(fileDeleted ? 'Removed & deleted file' : 'Removed — file kept on device', fileDeleted ? 'info' : 'error');
  } else {
    toast('Removed from library', 'info');
  }
});

$('#open-library')!.addEventListener('click', () => {
  $('#library-section')!.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

/* ------------------------------------------------------------------ */
/*  Per-item action sheet (Open with… / Share / Delete)                */
/* ------------------------------------------------------------------ */

const actionBackdrop = $('#action-backdrop') as HTMLElement;
const actionSheet = $('#action-sheet') as HTMLElement;
const actionTitle = $('#action-sheet-title') as HTMLElement;
const actionOpenBtn = $('#action-open') as HTMLButtonElement;
const actionShareBtn = $('#action-share') as HTMLButtonElement;
const actionDeleteBtn = $('#action-delete') as HTMLButtonElement;

let pendingAction: { item: LibraryItem; row: HTMLElement } | null = null;


function openActionSheet(item: LibraryItem, row: HTMLElement) {
  pendingAction = { item, row };
  actionTitle.textContent = item.title;

  actionBackdrop.hidden = false;
  actionSheet.hidden = false;
  requestAnimationFrame(() => {
    actionBackdrop.classList.add('show');
    actionSheet.classList.add('show');
  });
}

function closeActionSheet() {
  actionBackdrop.classList.remove('show');
  actionSheet.classList.remove('show');
  setTimeout(() => {
    actionBackdrop.hidden = true;
    actionSheet.hidden = true;
  }, 260);
  pendingAction = null;
}

actionBackdrop.addEventListener('click', closeActionSheet);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !actionSheet.hidden) closeActionSheet();
});

actionOpenBtn.addEventListener('click', async () => {
  if (!pendingAction) return;
  const { item } = pendingAction;
  const filePath = item.filePath || item.webPath;
  closeActionSheet();
  if (!filePath) {
    toast('File path unavailable', 'error');
    return;
  }
  const res = await Ytdl.openFile({ filePath });
  if (!res.opened) toast('No app can open this file', 'error');
});

actionShareBtn.addEventListener('click', async () => {
  if (!pendingAction) return;
  const { item } = pendingAction;
  const filePath = item.filePath || item.webPath;
  closeActionSheet();
  if (!filePath) {
    toast('File path unavailable', 'error');
    return;
  }
  const res = await Ytdl.shareFile({ filePath });
  if (!res.shared) toast('Could not share this file', 'error');
});

actionDeleteBtn.addEventListener('click', () => {
  if (!pendingAction) return;
  const { item, row } = pendingAction;
  closeActionSheet();
  // Reuse the existing confirm-delete modal.
  setTimeout(() => openDeleteModal(item, row), 180);
});


/* ------------------------------------------------------------------ */
/*  Player                                                             */
/* ------------------------------------------------------------------ */

const playerSheet = $('#player')!;
const backdrop = $('#sheet-backdrop')!;
const seek = $('#seek') as HTMLInputElement;
const playBtn = $('#play')!;
let seeking = false;

const player = new MediaPlayer({
  onTimeUpdate: (current, duration) => {
    if (!seeking) {
      const ratio = duration > 0 ? current / duration : 0;
      seek.value = String(Math.round(ratio * 1000));
    }
    $('#t-cur')!.textContent = formatTime(current);
    $('#t-dur')!.textContent = formatTime(duration);
  },
  onPlayStateChange: (playing) => {
    playerSheet.classList.toggle('playing', playing);
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  },
  onEnded: () => {
    playerSheet.classList.remove('playing');
  },
  onError: (msg) => toast(msg, 'error'),
});

// Mount the player's <video> element into the art area so video items render
// their picture (audio items keep the vinyl/eq placeholder).
const playerArt = $('#player-art')!;
playerArt.appendChild(player.videoEl);

function openPlayer(item: LibraryItem, autoplay = true) {
  player.load(item);
  $('#player-title')!.textContent = item.title;
  $('#player-sub')!.textContent = item.audioOnly ? 'Audio track' : 'Video';
  const art = playerArt;
  art.style.background = gradientFor(item.title);
  // Show the video surface for video items; keep the vinyl/eq for audio.
  playerSheet.classList.toggle('is-video', !item.audioOnly);
  seek.value = '0';
  $('#t-cur')!.textContent = '0:00';
  $('#t-dur')!.textContent = '0:00';

  backdrop.hidden = false;
  backdrop.classList.add('show');
  playerSheet.classList.add('open');
  playerSheet.setAttribute('aria-hidden', 'false');

  // Play synchronously inside the user gesture (a tap). Calling play() from a
  // timer or requestAnimationFrame breaks the gesture chain and gets blocked.
  if (autoplay) void player.play();
}

function closePlayer() {
  player.pause();
  // Clear any in-progress swipe transform so the sheet doesn't reopen offset.
  dragging = false;
  playerSheet.style.transition = '';
  playerSheet.style.transform = '';
  playerSheet.classList.remove('open', 'playing');
  playerSheet.setAttribute('aria-hidden', 'true');
  backdrop.classList.remove('show');
  setTimeout(() => (backdrop.hidden = true), 300);
}


backdrop.addEventListener('click', closePlayer);

playBtn.addEventListener('click', () => player.toggle());
$('#back10')!.addEventListener('click', () => player.skip(-10));
$('#fwd10')!.addEventListener('click', () => player.skip(10));

// Direct share / open-with actions for the currently-playing item.
$('#player-share')!.addEventListener('click', async () => {
  const item = player.item;
  const filePath = item?.filePath || item?.webPath;
  if (!filePath) {
    toast('File path unavailable', 'error');
    return;
  }
  const res = await Ytdl.shareFile({ filePath });
  if (!res.shared) toast('Could not share this file', 'error');
});

$('#player-open')!.addEventListener('click', async () => {
  const item = player.item;
  const filePath = item?.filePath || item?.webPath;
  if (!filePath) {
    toast('File path unavailable', 'error');
    return;
  }
  const res = await Ytdl.openFile({ filePath });
  if (!res.opened) toast('No app can open this file', 'error');
});


seek.addEventListener('input', () => {
  seeking = true;
  const dur = player.duration;
  if (dur > 0) {
    const t = (Number(seek.value) / 1000) * dur;
    $('#t-cur')!.textContent = formatTime(t);
  }
});
seek.addEventListener('change', () => {
  const dur = player.duration;
  if (dur > 0) player.seek((Number(seek.value) / 1000) * dur);
  seeking = false;
});

// Swipe-down to dismiss the sheet.
let dragStartY = 0;
let dragging = false;
playerSheet.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('.scrubber, .controls')) return;
  dragging = true;
  dragStartY = e.clientY;
  playerSheet.style.transition = 'none';
});
window.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dy = Math.max(0, e.clientY - dragStartY);
  playerSheet.style.transform = `translateY(${dy}px)`;
});
window.addEventListener('pointerup', (e) => {
  if (!dragging) return;
  dragging = false;
  playerSheet.style.transition = '';
  playerSheet.style.transform = '';
  const dy = e.clientY - dragStartY;
  if (dy > 120) closePlayer();
});

/* ------------------------------------------------------------------ */
/*  Android hardware / gesture back button                             */
/* ------------------------------------------------------------------ */

// Intercept the Android back button so it closes the topmost overlay instead
// of exiting the app. Priority (topmost first): delete modal → action sheet →
// player sheet. Only when nothing is open do we actually exit.
if (Capacitor.isNativePlatform()) {
  App.addListener('backButton', () => {
    if (!deleteModal.hidden) {
      closeDeleteModal();
    } else if (!actionSheet.hidden) {
      closeActionSheet();
    } else if (playerSheet.classList.contains('open')) {
      closePlayer();
    } else {
      void App.exitApp();
    }
  });
}

/* ------------------------------------------------------------------ */
/*  Boot                                                               */
/* ------------------------------------------------------------------ */

renderLibrary(loadLibrary());


/* ------------------------------------------------------------------ */
/*  Scroll-to-top FAB                                                  */
/* ------------------------------------------------------------------ */

const scrollTopBtn = $('#scroll-top') as HTMLButtonElement;
let scrollTopVisible = false;

function updateScrollTop() {
  const shouldShow = window.scrollY > 320;
  if (shouldShow === scrollTopVisible) return;
  scrollTopVisible = shouldShow;
  if (shouldShow) {
    scrollTopBtn.hidden = false;
    // Next frame so the transition runs from the hidden state.
    requestAnimationFrame(() => scrollTopBtn.classList.add('show'));
  } else {
    scrollTopBtn.classList.remove('show');
    setTimeout(() => {
      if (!scrollTopVisible) scrollTopBtn.hidden = true;
    }, 260);
  }
}

window.addEventListener('scroll', updateScrollTop, { passive: true });
updateScrollTop();

scrollTopBtn.addEventListener('click', () => {
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

// Backfill metadata for items downloaded before thumbnails/duration/resolution

// existed. Runs in the background, one at a time, and re-renders as each lands.
(async function backfillMedia() {
  const items = loadLibrary();
  const needsWork = (i: LibraryItem) =>
    (!i.audioOnly && !i.thumbnail) || !i.duration || (!i.audioOnly && !i.height);
  const missing = items.filter(needsWork);
  if (missing.length === 0) return;

  for (const item of missing) {
    const path = item.filePath || item.webPath;
    const thumb =
      !item.audioOnly && !item.thumbnail ? await captureVideoThumbnail(path) : null;
    const probe = await probeMedia(path, item.audioOnly);

    // Re-read the library so we don't clobber concurrent edits (deletes).
    const current = loadLibrary();
    const target = current.find((i) => i.id === item.id);
    if (!target) continue;

    let changed = false;
    if (thumb && !target.thumbnail) {
      target.thumbnail = thumb;
      changed = true;
    }
    if (probe.duration && !target.duration) {
      target.duration = probe.duration;
      changed = true;
    }
    if (probe.width && !target.width) {
      target.width = probe.width;
      changed = true;
    }
    if (probe.height && !target.height) {
      target.height = probe.height;
      changed = true;
    }
    if (changed) {
      saveLibrary(current);
      renderLibrary(current);
    }
  }
})();
