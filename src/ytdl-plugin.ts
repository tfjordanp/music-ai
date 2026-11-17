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
  }): Promise<{ filePath: string; webPath: string; title: string; downloadId: string }>;
  abort(options: { downloadId: string }): Promise<void>;
  addListener(eventName: 'ytdlpProgress', listenerFunc: (event: YtdlProgress) => void): Promise<PluginListenerHandle>;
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
}

export interface DownloadTask extends EventTarget {
  result: Promise<{ filePath: string; webPath: string; title: string }>;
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

export class YtdlError extends Error {
  code: 'ABORTED' | 'NETWORK_ERROR' | 'INVALID_URL' | 'OTHER_ERROR';
  details?: string;

  constructor(
    message: string,
    code: 'ABORTED' | 'NETWORK_ERROR' | 'INVALID_URL' | 'OTHER_ERROR',
    details?: string
  ) {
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
  progress: number;
  downloadedBytes?: number;
  totalBytes?: number;
  speed?: string;
  eta?: string;
}

function download(options: {
  url: string;
  audioOnly?: boolean;
  quality?: 'best' | 144 | 240 | 360 | 480 | 720 | 1080 | 1440 | 2160;
  qualitySelectionStrategy?: 'left-first' | 'right-first';
}): DownloadTask {
  log('download() called with options:', options);
  const eventTarget = new EventTarget();
  let downloadId: string | undefined;
  let listenerHandle: PluginListenerHandle | undefined;

  const resultPromise = new Promise<{ filePath: string; webPath: string; title: string }>(async (resolve, reject) => {
    try {
      log('Attaching ytdlpProgress listener...');
      listenerHandle = await NativeYtdl.addListener('ytdlpProgress', (data: any) => {
        if (data.downloadId === downloadId) {
          const event = new CustomEvent('progress', { detail: data });
          //console.log(data);
          eventTarget.dispatchEvent(event);
        }
      });

      log('Invoking NativeYtdl.download()...');
      const res = await NativeYtdl.download(options);
      downloadId = res.downloadId;
      log('NativeYtdl.download() succeeded, downloadId:', downloadId);

      resolve({
        filePath: res.filePath,
        webPath: res.webPath,
        title: res.title
      });
    } catch (err: any) {
      const code = err.code || 'OTHER_ERROR';
      const details = err.details || err.message;
      error('Download failed:', err, '| code:', code, '| details:', details);
      reject(new YtdlError(err.message || 'Download failed', code, details));
    } finally {
      if (listenerHandle) {
        log('Removing progress listener handle.');
        listenerHandle.remove();
      }
    }
  });

  const task = eventTarget as unknown as DownloadTask;
  task.result = resultPromise;
  task.abort = async () => {
    log('abort() called. downloadId:', downloadId);
    if (downloadId) {
      try {
        await NativeYtdl.abort({ downloadId });
        log('NativeYtdl.abort() completed.');
      } catch (err) {
        error('NativeYtdl.abort() failed:', err);
      }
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
};
