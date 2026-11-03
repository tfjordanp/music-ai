import { registerPlugin, WebPlugin } from '@capacitor/core';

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
  status: 'downloading' | 'finished' | 'error';
  progress: number;
  downloadedBytes?: number;
  totalBytes?: number;
  speed?: string;
  eta?: string;
}

class YtdlWebPlugin extends WebPlugin implements YtdlPlugin {
  async getInfo(_options: { url: string }): Promise<YtdlVideoInfo> {
    throw new Error('Method not implemented on web.');
  }

  download(options: {
    url: string;
    audioOnly?: boolean;
    quality?: 'best' | 144 | 240 | 360 | 480 | 720 | 1080 | 1440 | 2160;
    qualitySelectionStrategy?: 'left-first' | 'right-first';
  }): DownloadTask {
    const eventTarget = new EventTarget();
    let downloadId: string | undefined;

    const nativePlugin = this as unknown as {
      addListener: (event: string, cb: (data: any) => void) => Promise<{ remove: () => void }>;
      invoke: (method: string, options?: any) => Promise<any>;
    };

    const resultPromise = new Promise<{ filePath: string; webPath: string; title: string }>(async (resolve, reject) => {
      let listener: any;
      try {
        listener = await nativePlugin.addListener('ytdlpProgress', (data: any) => {
          if (data.downloadId === downloadId) {
            const event = new CustomEvent('progress', { detail: data });
            eventTarget.dispatchEvent(event);
          }
        });

        const res: any = await nativePlugin.invoke('download', options);
        downloadId = res.downloadId;

        resolve({
          filePath: res.filePath,
          webPath: res.webPath,
          title: res.title
        });
      } catch (err: any) {
        const code = err.code || 'OTHER_ERROR';
        const details = err.details || err.message;
        reject(new YtdlError(err.message || 'Download failed', code, details));
      } finally {
        if (listener) {
          listener.remove();
        }
      }
    });

    const task = eventTarget as unknown as DownloadTask;
    task.result = resultPromise;
    task.abort = async () => {
      if (downloadId) {
        try {
          await nativePlugin.invoke('abort', { downloadId });
        } catch {}
      }
    };

    return task;
  }
}

export const Ytdl = registerPlugin<YtdlPlugin>('Ytdl', {
  web: () => new YtdlWebPlugin(),
});
