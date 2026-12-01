import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

const LOG_PREFIX = '[Ytdl]';
const log = (...args: unknown[]) => console.log(LOG_PREFIX, ...args);
const error = (...args: unknown[]) => console.error(LOG_PREFIX, ...args);

export interface YtdlNativePlugin {
  getInfo(options: { url: string }): Promise<YtdlVideoInfo>;
  download(options: {
    url: string;
    audioOnly?: boolean;
    quality?: 'best' | 144 | 240 | 360 | 480 | 720 | 1080 | 1440 | 2160;
    qualitySelectionStrategy?: 'left-first' | 'right-first';
  }): Promise<{ filePath: string; webPath: string; title: string; downloadId: string; height?: string }>;
  abort(options: { downloadId: string }): Promise<void>;
  deleteFile(options: { filePath: string }): Promise<{ deleted: boolean }>;
  shareFile(options: { filePath: string }): Promise<{ shared: boolean }>;
  openFile(options: { filePath: string }): Promise<{ opened: boolean }>;
  addListener(eventName: 'ytdlpProgress' | 'ytdlpDownloadIdReady', listenerFunc: (event: YtdlProgress) => void): Promise<PluginListenerHandle>;
}


const NativeYtdl = registerPlugin<YtdlNativePlugin>('Ytdl');

export interface YtdlPlugin {
  getInfo(options: { url: string }): Promise<YtdlVideoInfo>;
  download(options: {
    url: string;
    audioOnly?: boolean;
    quality?: 'best' | 144 | 240 | 360 | 480 | 720 | 1080 | 1440 | 2160;
    qualitySelectionStrategy?: 'left-first' | 'right-first';
  }): DownloadTask;
  /** Delete a downloaded file from the device (native only; no-op on web). */
  deleteFile(options: { filePath: string }): Promise<{ deleted: boolean }>;
  /** Share a downloaded file via the system share sheet (native only). */
  shareFile(options: { filePath: string }): Promise<{ shared: boolean }>;
  /** Open a downloaded file with any app via the system "Open with" chooser (native only). */
  openFile(options: { filePath: string }): Promise<{ opened: boolean }>;
}


export interface DownloadTask extends EventTarget {
  result: Promise<{ filePath: string; webPath: string; title: string; height?: string }>;
  abort(): Promise<void>;

  addEventListener(
    type: 'progress',
    callback: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void;
  removeEventListener(
    type: 'progress',
    callback: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ): void;
}

/** Stable error codes emitted by the native yt-dlp layer. */
export type YtdlErrorCode =
  | 'ABORTED'
  | 'NETWORK_ERROR'
  | 'INVALID_URL'
  | 'UNSUPPORTED_URL'
  | 'GEO_BLOCKED'
  | 'NOT_LIVE'
  | 'FORMAT_UNAVAILABLE'
  | 'PROCESSING_ERROR'
  | 'ACCESS_DENIED'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'STORAGE_ERROR'
  | 'PRIVATE'
  | 'AGE_RESTRICTED'
  | 'UNAVAILABLE'
  | 'OTHER_ERROR';

export class YtdlError extends Error {
  code: YtdlErrorCode;
  details?: string;

  constructor(message: string, code: YtdlErrorCode, details?: string) {

    super(message);
    this.name = 'YtdlError';
    this.code = code;
    this.details = details;
  }
}

export interface YtdlVideoInfo {
  id: string;
  title: string;
  duration: number;
  thumbnail: string;
  uploader: string;
  formats: YtdlFormat[];
}

export interface YtdlFormat {
  formatId: string;
  ext: string;
  resolution: string;
  filesize?: number;
  acodec?: string;
  vcodec?: string;
}

export interface YtdlProgress {
  downloadId: string;
  status: 'downloading' | 'finished' | 'error';
  stream?: 'video' | 'audio' | 'merged' | 'unknown';
  progress: number;
  downloadedBytes?: number;
  totalBytes?: number;
  totalIsEstimate?: boolean;
  speed?: string;
  eta?: string;
  fragmentIndex?: number;
  fragmentCount?: number;
}

function download(options: {
  url: string;
  audioOnly?: boolean;
  quality?: 'best' | 144 | 240 | 360 | 480 | 720 | 1080 | 1440 | 2160;
  qualitySelectionStrategy?: 'left-first' | 'right-first';
}): DownloadTask {
  log('download() called with options:', options);
  const eventTarget = new EventTarget();
  let downloadIdG: string | undefined;
  let listenerHandle: PluginListenerHandle | undefined;
  let listenerHandle2: PluginListenerHandle | undefined;
  // Guards against settling the result promise twice (e.g. local abort reject
  // followed by the native promise rejecting later).
  let settled = false;
  // Captured so abort() can reject the result promise immediately.
  let rejectRef: ((reason?: unknown) => void) | undefined;
  // Set when the user cancels before the native downloadId has reached JS.
  // The native abort is id-scoped, so we must defer it until the id is known
  // (otherwise the cancel would be a silent no-op and the file would still
  // download). Flushed as soon as the id arrives.
  let abortRequested = false;
  const flushPendingAbort = () => {
    if (!abortRequested || !downloadIdG) return;
    abortRequested = false;
    void NativeYtdl.abort({ downloadId: downloadIdG }).catch((err) =>
      error('Deferred NativeYtdl.abort() failed:', err)
    );
  };


  const resultPromise = new Promise<{ filePath: string; webPath: string; title: string; height?: string }>(async (resolve, reject) => {
    rejectRef = reject;
    try {
      //log('Attaching ytdlpProgress listener...');
      listenerHandle2 = await NativeYtdl.addListener('ytdlpDownloadIdReady', ({downloadId}: any) => {
        downloadIdG = downloadId;
        // If the user cancelled before the id arrived, fire the deferred abort
        // now that we know which download to stop.
        flushPendingAbort();
      });


      listenerHandle = await NativeYtdl.addListener('ytdlpProgress', (data: any) => {
        // Only forward progress that belongs to THIS task. The native layer
        // tags every event with its downloadId; if two downloads ever overlap
        // (e.g. a fast retry while the old one is still unwinding), this keeps
        // each task's UI stream isolated. Before the id arrives we let events
        // through (downloadIdG is undefined) so the very first progress tick
        // isn't dropped.
        if (downloadIdG && data?.downloadId && data.downloadId !== downloadIdG) return;
        const event = new CustomEvent('progress', { detail: data });
        eventTarget.dispatchEvent(event);
      });



      log('Invoking NativeYtdl.download()...');
      const res = await NativeYtdl.download(options);
      downloadIdG = res.downloadId;
      log('NativeYtdl.download() succeeded, downloadId:', downloadIdG);

      // If the user cancelled before the id arrived and the id event was missed
      // or delayed, flush the deferred abort now that we have the id. Without
      // this, a cancel could be stranded and the file would still complete.
      flushPendingAbort();

      if (settled) return;

      settled = true;
      resolve({
        filePath: res.filePath,
        webPath: res.webPath,
        title: res.title,
        height: res.height
      });
    } catch (err: any) {
      // If we already rejected locally (abort), ignore the late native error.
      if (settled) return;
      settled = true;
      const code = err.code || 'OTHER_ERROR';
      const details = err.details || err.message;
      error('Download failed:', err, '| code:', code, '| details:', details);
      reject(new YtdlError(err.message || 'Download failed', code, details));
    } finally {
      if (listenerHandle) {
        log('Removing progress listener handle.');
        listenerHandle.remove();
      }
      if (listenerHandle2) {
        log('Removing downloadIdReady listener handle.');
        listenerHandle2.remove();
      }
    }
  });

  const task = eventTarget as unknown as DownloadTask;
  task.result = resultPromise;
  task.abort = async () => {
    log('abort() called. downloadId:', downloadIdG);
    // Reject locally right away so the UI reacts instantly, regardless of how
    // long the native side takes to unwind.
    if (!settled) {
      settled = true;
      rejectRef?.(new YtdlError('Download cancelled', 'ABORTED'));
    }
    // The native abort is id-scoped. If the id hasn't reached JS yet, defer the
    // native cancel until it does (flushPendingAbort runs from the id listener
    // and after download() resolves). Otherwise the cancel would be a silent
    // no-op and the file would still download.
    if (!downloadIdG) {
      abortRequested = true;
      log('abort() deferred until downloadId arrives.');
      return;
    }
    try {
      await NativeYtdl.abort({ downloadId: downloadIdG });
      log('NativeYtdl.abort() completed.');
    } catch (err) {
      error('NativeYtdl.abort() failed:', err);
    }
  };


  return task;
}

export const Ytdl: YtdlPlugin = {
  getInfo: async (options: { url: string }) => {
    log('getInfo() called:', options);
    return NativeYtdl.getInfo(options);
  },
  download,
  deleteFile: async (options: { filePath: string }) => {
    log('deleteFile() called:', options);
    try {
      return await NativeYtdl.deleteFile(options);
    } catch (err) {
      // On web/dev (no native plugin) this throws "not implemented" — treat as
      // a graceful no-op so the UI can still remove the item from the list.
      error('deleteFile() failed:', err);
      return { deleted: false };
    }
  },
  shareFile: async (options: { filePath: string }) => {
    log('shareFile() called:', options);
    try {
      return await NativeYtdl.shareFile(options);
    } catch (err) {
      error('shareFile() failed:', err);
      return { shared: false };
    }
  },
  openFile: async (options: { filePath: string }) => {
    log('openFile() called:', options);
    try {
      return await NativeYtdl.openFile(options);
    } catch (err) {
      error('openFile() failed:', err);
      return { opened: false };
    }
  },
};


