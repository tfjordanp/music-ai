import os
import threading
import traceback
import yt_dlp

# Active download tasks tracking for cancellation
active_downloads = {}
download_lock = threading.Lock()

def get_info(url):
    try:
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
    except Exception as e:
        print(f"Error in get_info: {e}")
        traceback.print_exc()
        raise e

def download_media(url, output_dir, ffmpeg_location=None, audio_only=False, quality='best', quality_selection_strategy='right-first', download_id=None, progress_callback=None):
    try:
        outtmpl = os.path.join(output_dir, '%(title)s [%(id)s].%(ext)s')

        def progress_hook(d):
            if download_id:
                with download_lock:
                    task = active_downloads.get(download_id)
                    if task and task.get('aborted'):
                        raise Exception("ABORTED")

            if progress_callback and d.get('status') == 'downloading':
                total = d.get('total_bytes') or d.get('total_bytes_estimate') or 0
                downloaded = d.get('downloaded_bytes') or 0
                pct = (downloaded / total * 100) if total > 0 else 0
                try:
                    progress_callback({
                        'status': 'downloading',
                        'progress': round(pct, 2),
                        'downloadedBytes': downloaded,
                        'totalBytes': total,
                        'speed': d.get('_speed_str', '0KiB/s'),
                        'eta': d.get('_eta_str', '00:00')
                    })
                except Exception:
                    pass

        # Advanced format selector with ffmpeg merging support
        if audio_only:
            format_spec = 'bestaudio/best'
            postprocessors = [{
                'key': 'FFmpegExtractAudio',
                'preferredcodec': 'mp3',
                'preferredquality': '1920',
            }]
        else:
            if quality == 'best':
                format_spec = 'bv*+ba/b'
            else:
                h = int(quality)
                p1_video = f"bv*[height<={h}]"
                p1_fallback = f"b[height<={h}]"
                p2_video = "wv*"
                p2_fallback = "w"

                if quality_selection_strategy == 'left-first':
                    format_spec = f"{p1_fallback}+ba / {p2_video}+ba / {p1_video}+ba / {p2_fallback} / b"
                else:
                    format_spec = f"{p1_video}+ba / {p2_video}+ba / {p1_fallback} / {p2_fallback} / b"
            postprocessors = []

        ydl_opts = {
            'format': format_spec,
            'outtmpl': outtmpl,
            'progress_hooks': [progress_hook],
            'postprocessors': postprocessors,
            'noplaylist': True,
        }

        if ffmpeg_location and os.path.exists(ffmpeg_location):
            ydl_opts['ffmpeg_location'] = ffmpeg_location
            print(f"Using ffmpeg at: {ffmpeg_location}")

        if download_id:
            with download_lock:
                active_downloads[download_id] = {'aborted': False}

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
        print(f"Error in download_media: {e}")
        traceback.print_exc()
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
