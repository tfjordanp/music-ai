import { Capacitor } from '@capacitor/core';
import type { LibraryItem } from './library';

export interface PlayerCallbacks {
  onTimeUpdate?: (current: number, duration: number) => void;
  onPlayStateChange?: (playing: boolean) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
}

/**
 * How the video surface is presented before/while the first frame decodes:
 * - 'fade'    : keep the video hidden (opacity 0) until its first frame is
 *               ready, then fade it in. The art-area gradient shows meanwhile.
 * - 'capture' : draw the first frame to a canvas and use it as the poster, so
 *               a real thumbnail (natural aspect ratio) is shown immediately.
 */
export type ThumbMode = 'fade' | 'capture';

/**
 * Thin wrapper around a single hidden <audio>/<video> element that powers the
 * bottom-sheet player. Handles loading a LibraryItem, play/pause, seeking and
 * time reporting.
 */
export class MediaPlayer {
  private audio: HTMLAudioElement;
  private video: HTMLVideoElement;
  private current: LibraryItem | null = null;
  private callbacks: PlayerCallbacks;
  private thumbMode: ThumbMode = 'capture';

  constructor(callbacks: PlayerCallbacks = {}) {
    this.callbacks = callbacks;

    this.audio = document.createElement('audio');
    this.audio.preload = 'metadata';
    this.audio.style.display = 'none';

    this.video = document.createElement('video');
    this.video.preload = 'metadata';
    this.video.playsInline = true;
    this.video.setAttribute('playsinline', '');
    this.video.setAttribute('webkit-playsinline', '');
    // Visibility is controlled by CSS (.player-sheet.is-video .player-art video),
    // so no inline display:none here — an inline style would override the sheet.

    // When the first frame is decoded, reveal the video (fade mode) and/or
    // capture a poster (capture mode).
    this.video.addEventListener('loadeddata', () => this.onFirstFrame());

    document.body.append(this.audio, this.video);

    for (const el of [this.audio, this.video] as HTMLMediaElement[]) {
      el.addEventListener('timeupdate', () => {
        if (el !== this.activeEl()) return;
        this.callbacks.onTimeUpdate?.(el.currentTime, this.safeDuration(el));
      });
      el.addEventListener('loadedmetadata', () => {
        if (el !== this.activeEl()) return;
        this.callbacks.onTimeUpdate?.(el.currentTime, this.safeDuration(el));
      });
      el.addEventListener('play', () => {
        if (el !== this.activeEl()) return;
        this.callbacks.onPlayStateChange?.(true);
      });
      el.addEventListener('pause', () => {
        if (el !== this.activeEl()) return;
        this.callbacks.onPlayStateChange?.(false);
      });
      el.addEventListener('ended', () => {
        if (el !== this.activeEl()) return;
        this.callbacks.onPlayStateChange?.(false);
        this.callbacks.onEnded?.();
      });
      el.addEventListener('error', () => {
        if (el !== this.activeEl()) return;
        const code = el.error?.code;
        this.callbacks.onError?.(
          code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
            ? 'This file format can’t be played here.'
            : 'Unable to play this file.'
        );
      });
    }
  }

  private activeEl(): HTMLMediaElement {
    return this.current?.audioOnly ? this.audio : this.video;
  }

  private safeDuration(el: HTMLMediaElement): number {
    return Number.isFinite(el.duration) ? el.duration : 0;
  }

  get item(): LibraryItem | null {
    return this.current;
  }

  /** The underlying <video> element, so the UI can mount it into the sheet. */
  get videoEl(): HTMLVideoElement {
    return this.video;
  }

  get isPlaying(): boolean {
    return !this.activeEl().paused;
  }

  /** Switch how the video thumbnail is presented. Re-applies to current item. */
  setThumbMode(mode: ThumbMode): void {
    this.thumbMode = mode;
    // Re-evaluate the current video: in capture mode, grab a poster now if a
    // frame is already available; in fade mode, drop any captured poster.
    if (this.current && !this.current.audioOnly) {
      if (mode === 'capture') {
        if (this.video.readyState >= 2) this.onFirstFrame();
      } else {
        this.video.removeAttribute('poster');
      }
    }
  }

  get thumbModeValue(): ThumbMode {
    return this.thumbMode;
  }

  /** Called when the video's first frame is decoded. */
  private onFirstFrame(): void {
    if (this.current?.audioOnly) return;
    if (this.thumbMode === 'capture') {
      this.capturePoster();
    }
    // Reveal the video (fade mode relies on this; capture mode also shows the
    // real frame once playing).
    this.video.classList.add('has-frame');
  }

  /** Draw the current frame to a canvas and use it as the poster. */
  private capturePoster(): void {
    const w = this.video.videoWidth;
    const h = this.video.videoHeight;
    if (!w || !h) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(this.video, 0, 0, w, h);
      this.video.poster = canvas.toDataURL('image/jpeg', 0.8);
    } catch {
      /* tainted canvas / unsupported — fall back to fade behaviour */
    }
  }

  /** Load a new item. Does not auto-play. */
  load(item: LibraryItem): void {
    this.stop();
    this.current = item;
    const el = this.activeEl();
    // Reset the video surface so a new item re-hides until its first frame.
    this.video.classList.remove('has-frame');
    this.video.removeAttribute('poster');
    // A native file path (file:// or /storage/...) can't be loaded directly by
    // the WebView (served from https://localhost). convertFileSrc rewrites it
    // into a WebView-loadable URL (https://localhost/_capacitor_file_/...).
    const raw = item.filePath || item.webPath;
    const src = /^https?:/i.test(raw) ? raw : Capacitor.convertFileSrc(raw);
    el.src = src;
    el.load();
  }

  async play(): Promise<void> {
    if (!this.current) return;
    const el = this.activeEl();
    try {
      await el.play();
    } catch (err) {
      if ((err as DOMException)?.name === 'NotAllowedError') {
        // Autoplay blocked — retry muted (always permitted), then unmute on the
        // next user interaction.
        el.muted = true;
        try {
          await el.play();
          const unmute = () => {
            el.muted = false;
          };
          document.addEventListener('pointerdown', unmute, { once: true });
          return;
        } catch {
          /* fall through to error */
        }
      }
      this.callbacks.onError?.('Playback was blocked.');
    }
  }

  pause(): void {
    this.activeEl().pause();
  }

  toggle(): void {
    if (this.isPlaying) this.pause();
    else void this.play();
  }

  seek(seconds: number): void {
    const el = this.activeEl();
    const dur = this.safeDuration(el);
    if (dur <= 0) return;
    el.currentTime = Math.max(0, Math.min(dur, seconds));
    this.callbacks.onTimeUpdate?.(el.currentTime, dur);
  }

  skip(delta: number): void {
    const el = this.activeEl();
    this.seek(el.currentTime + delta);
  }

  get currentTime(): number {
    return this.activeEl().currentTime;
  }

  get duration(): number {
    return this.safeDuration(this.activeEl());
  }

  stop(): void {
    for (const el of [this.audio, this.video] as HTMLMediaElement[]) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
  }
}
