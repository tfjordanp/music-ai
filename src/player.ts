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
    this.video.style.display = 'none';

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
        this.callbacks.onError?.('Unable to play this file.');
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

  get isPlaying(): boolean {
    return !this.activeEl().paused;
  }

  /** Load a new item. Does not auto-play. */
  load(item: LibraryItem): void {
    this.stop();
    this.current = item;
    const el = this.activeEl();
    el.src = item.webPath;
    el.load();
  }

  async play(): Promise<void> {
    if (!this.current) return;
    try {
      await this.activeEl().play();
    } catch {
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
