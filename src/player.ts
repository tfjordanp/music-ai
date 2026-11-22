import { Capacitor } from '@capacitor/core';
import type { LibraryItem } from './library';

export interface PlayerCallbacks {
  onTimeUpdate?: (current: number, duration: number) => void;
  onPlayStateChange?: (playing: boolean) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
}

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

  /** Load a new item. Does not auto-play. */
  load(item: LibraryItem): void {
    this.stop();
    this.current = item;
    const el = this.activeEl();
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
