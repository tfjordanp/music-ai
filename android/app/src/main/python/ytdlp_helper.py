import os
import threading
import yt_dlp

# Active download tasks tracking for cancellation
active_downloads = {}
download_lock = threading.Lock()

def get_info(url):
    ydl_opts = {
        'extract_flat': False,
        'skip_download': True,
    }
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=False)
        formats = []
        for f in info.get('formats', []):
            res = f.get('resolution')
            if not res and f.get('height'):
                res = f"{f.get('height')}p"
            elif not res:
                res = "audio only"
            formats.append({
                'formatId': f.get('format_id'),
                'ext': f.get('ext'),
                'resolution': res,
                'filesize': f.get('filesize') or f.get('filesize_approx'),
                'acodec': f.get('acodec'),
                'vcodec': f.get('vcodec')
            })
        return {
            'id': info.get('id'),
            'title': info.get('title'),
            'duration': info.get('duration'),
            'thumbnail': info.get('thumbnail'),
            'uploader': info.get('uploader'),
            'formats': formats
        }

def download_media(url, output_dir, audio_only=False, quality='best', download_id=None, progress_callback=None):
    ext = 'mp3' if audio_only else 'mp4'
    outtmpl = os.path.join(output_dir, '%(title)s.%(ext)s')

    def progress_hook(d):
        if download_id:
            with download_lock:
                task = active_downloads.get(download_id)
                if task and task.get('aborted'):
                    raise Exception("Download aborted by user")

        if progress_callback and d.get('status') == 'downloading':
            total = d.get('total_bytes') or d.get('total_bytes_estimate') or 0
            downloaded = d.get('downloaded_bytes') or 0
            pct = (downloaded / total * 100) if total > 0 else 0
            progress_callback({
                'status': 'downloading',
                'progress': round(pct, 2),
                'downloadedBytes': downloaded,
                'totalBytes': total,
                'speed': d.get('_speed_str', '0KiB/s'),
                'eta': d.get('_eta_str', '00:00')
            })

    # Format selector logic
    if audio_only:
        format_spec = 'bestaudio/best'
        postprocessors = [{
            'key': 'FFmpegExtractAudio',
            'preferredcodec': 'mp3',
            'preferredquality': '1920',
        }]
    else:
        if quality == 'best':
            format_spec = 'bestvideo+bestaudio/best'
        else:
            h = int(quality)
            format_spec = f"best[height<={h}]/worst[height>={h}]"
        postprocessors = []

    ydl_opts = {
        'format': format_spec,
        'outtmpl': outtmpl,
        'progress_hooks': [progress_hook],
        'postprocessors': postprocessors,
        'noplaylist': True,
    }

    if download_id:
        with download_lock:
            active_downloads[download_id] = {'aborted': False}

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            filename = ydl.prepare_filename(info)
            if audio_only:
                base, _ = os.path.splitext(filename)
                filename = base + '.mp3'
            title = info.get('title', 'Unknown')
            return {
                'filePath': filename,
                'title': title
            }
    except Exception as e:
        if download_id:
            with download_lock:
                task = active_downloads.get(download_id)
                if task and task.get('aborted'):
                    raise Exception("ABORTED")
        raise e
    finally:
        if download_id:
            with download_lock:
                active_downloads.pop(download_id, None)

def cancel_download(download_id):
    with download_lock:
        task = active_downloads.get(download_id)
        if task:
            task['aborted'] = True
