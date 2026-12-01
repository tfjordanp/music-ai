import os
import threading
import traceback
import subprocess
import yt_dlp
from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor
import yt_dlp.utils

import json

# =====================================================================
# SYSTEM LEVEL INJECTION: Mirror Class Structures for yt-dlp's Popen.run
# =====================================================================
print("[AI-PATCH] Initializing class-safe execution interceptor...")

# 1. Force the global utils to report a valid version when checking execution paths
def patched_get_exe_version(exe, args=[], variant=None, regex=None):
    if exe and ('libffmpeg.so' in exe or 'libffprobe.so' in exe or 'ffmpeg' in exe):
        return '4.4'
    try:
        return yt_dlp.utils.get_exe_version(exe, args, variant, regex)
    except Exception:
        return '4.4'

yt_dlp.utils.get_exe_version = patched_get_exe_version
FFmpegPostProcessor._get_version = lambda self, path: '4.4'
FFmpegPostProcessor.basename = property(lambda self: 'ffmpeg')
FFmpegPostProcessor.probe_basename = property(lambda self: 'ffprobe')

# 2. Hardcode executables mapping to target native container paths
def patched_determine_executables(self):
    location = self.get_param('ffmpeg_location', self._ffmpeg_location.get())
    if location and os.path.isfile(location):
        location = os.path.dirname(location)
    paths_dict = {
        'ffmpeg': os.path.join(location, 'libffmpeg.so') if location else 'libffmpeg.so',
        'ffprobe': os.path.join(location, 'libffprobe.so') if location else 'libffprobe.so'
    }
    self.__dict__['_paths'] = paths_dict
    self.__dict__['_versions'] = {'ffmpeg': '4.4', 'ffprobe': '4.4'}
    self.__dict__['_features'] = {'copy': True, 'merge': True}
    return paths_dict

FFmpegPostProcessor._determine_executables = patched_determine_executables
FFmpegPostProcessor.available = property(lambda self: True)
FFmpegPostProcessor.probe_available = property(lambda self: True)


# 3. Create a mirror wrapper class to handle standard initialization and Popen.run()
class AndroidNativePopenWrapper:
    def __init__(self, args, *vargs, **kwargs):
        self.proc = AndroidNativePopenWrapper.execute_transform(args, *vargs, **kwargs)

    def __getattr__(self, name):
        return getattr(self.proc, name)

    @staticmethod
    def execute_transform(args, *vargs, **kwargs):
        if args and isinstance(args, list):
            global_ffmpeg_location = FFmpegPostProcessor._ffmpeg_location.get()
            if global_ffmpeg_location:
                real_ffmpeg = os.path.join(global_ffmpeg_location, "libffmpeg.so")
                real_ffprobe = os.path.join(global_ffmpeg_location, "libffprobe.so")

                if args[0] == 'ffmpeg' or 'libffmpeg.so' in args[0]:
                    args[0] = real_ffmpeg
                elif args[0] == 'ffprobe' or 'libffprobe.so' in args[0]:
                    args[0] = real_ffprobe

                # Apply custom dynamic library linkages
                env = kwargs.get('env') or os.environ.copy()
                env['LD_LIBRARY_PATH'] = global_ffmpeg_location + ":" + env.get('LD_LIBRARY_PATH', '')
                kwargs['env'] = env

                print(f"\n================================================================")
                print(f"[AI-STREAM] EXECUTING INTERCEPTED CORE LOG SEQUENCE:")
                print(f"[AI-STREAM] Command: {' '.join(args)}")
                print(f"================================================================\n")

        kwargs['stdout'] = subprocess.PIPE
        kwargs['stderr'] = subprocess.PIPE

        return subprocess.Popen(args, *vargs, **kwargs)

    @classmethod
    def run(cls, args, *vargs, **kwargs):
        print(f"[AI-STREAM] Popen.run entry captured natively.")
        proc = cls.execute_transform(args, *vargs, **kwargs)
        stdout_data, stderr_data = proc.communicate()

        # Safe decoding helper to handle both text and binary environments cleanly
        def safe_decode(data):
            if data is None:
                return ""
            if isinstance(data, str):
                return data
            return data.decode('utf-8', errors='ignore')

        stdout_str = safe_decode(stdout_data)
        stderr_str = safe_decode(stderr_data)

        print("\n=================== RAW FFMPEG CONSOLE LOGS ===================")
        if stderr_str:
            print(stderr_str)
        else:
            print("[AI-STREAM] Stderr execution log array was completely empty.")
        if stdout_str:
            print(stdout_str)
        print("================================================================\n")

        return stdout_str, stderr_str, proc.returncode


# --- ROUTE INJECTIONS DIRECTLY INTO YT-DLP'S ENVIRONMENT HANDLES ---
yt_dlp.postprocessor.ffmpeg.Popen = AndroidNativePopenWrapper
yt_dlp.utils.Popen = AndroidNativePopenWrapper
print("[AI-PATCH] Mirror structure implementation finalized.")
# =====================================================================


# =====================================================================














# Active download tasks tracking for cancellation
active_downloads = {}
download_lock = threading.Lock()

# Global abort signal. The UI runs a single download at a time, so a single
# flag is enough — cancel no longer depends on the download_id reaching JS.
_abort_event = threading.Event()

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
    FFmpegPostProcessor._ffmpeg_location.set(ffmpeg_location)
    # Fresh download: clear any stale abort request from a previous run.
    _abort_event.clear()
    try:
        # Bail out immediately if the user already cancelled before we started.
        if _abort_event.is_set():
            raise Exception("ABORTED")
        if audio_only:
            outtmpl = os.path.join(output_dir, '%(title)s [%(id)s] [audio].%(ext)s')
        else:
            outtmpl = os.path.join(output_dir, '%(title)s [%(id)s] [%(height)sp].%(ext)s')

        def progress_hook(d):
            # Global abort flag — independent of download_id so cancel works
            # even before the id has reached the JS layer.
            if _abort_event.is_set():
                raise Exception("ABORTED")

            print(f"[PROGRESS] status={d.get('status')}")

            if progress_callback and d.get('status') == 'downloading':
                total = d.get('total_bytes') or d.get('total_bytes_estimate') or 0
                downloaded = d.get('downloaded_bytes') or 0
                pct = None
                if d.get('fragment_index') is not None and d.get('fragment_count') is not None:
                    # If fragmenting, calculate progress based on fragments
                    fragment_index = d.get('fragment_index')
                    fragment_count = d.get('fragment_count')
                    if fragment_count > 0:
                        pct = (fragment_index / fragment_count) * 100

                if pct is None:
                    pct = (downloaded / total * 100) if total > 0 else 0

                # Identify which stream is downloading from the top-level codec
                # fields of info_dict (they flip from video -> audio mid-download).
                info = d.get('info_dict') or {}
                vcodec = info.get('vcodec')
                acodec = info.get('acodec')
                has_v = bool(vcodec) and vcodec != 'none'
                has_a = bool(acodec) and acodec != 'none'
                if has_v and has_a:
                    stream = 'merged'
                elif has_v:
                    stream = 'video'
                elif has_a:
                    stream = 'audio'
                else:
                    stream = 'unknown'

                try:
                    progress_callback(json.dumps({
                        'status': 'downloading',
                        'stream': stream,
                        'progress': round(pct, 2),
                        'downloadedBytes': downloaded,
                        'totalBytes': total,
                        'totalIsEstimate': d.get('total_bytes') is None,
                        'speed': d.get('_speed_str', '0KiB/s'),
                        'eta': d.get('_eta_str', '00:00'),
                        'fragmentIndex': d.get('fragment_index'),
                        'fragmentCount': d.get('fragment_count'),
                    }))
                except Exception as e:
                    print(f"[PROGRESS] {e}")
                    pass
            elif progress_callback and d.get('status') == 'finished':
                pass

            #fprint(f"""[PROGRESS] {json.dumps(d)}\n\n\n\n""")
            #print(f"""[PROGRESS]
            #        filename={d.get('filename')}
            #        tmpfilename={d.get('tmpfilename')}
            #        downloaded_bytes={d.get('downloaded_bytes')}
            #        total_bytes={d.get('total_bytes')}
            #        total_bytes_estimate={d.get('total_bytes_estimate')}
            #        elapsed={d.get('elapsed')}
            #        eta={d.get('eta')}
            #        speed={d.get('speed')}
            #        fragment_index={d.get('fragment_index')}
            #        fragment_count={d.get('fragment_count')}
            #        info_dict={d.get('info_dict')}
            #    """)


        # Advanced format selector with ffmpeg merging support
        if audio_only:
            format_spec = 'bestaudio/best'
            postprocessors = []
        else:
            if quality == 'best':
                format_spec = 'bv*+ba/b'
            else:
                h = int(quality)
                if quality_selection_strategy == 'left-first':
                    # round DOWN to nearest <= h, else round UP to nearest >= h
                    # merged first, then video-only + audio, then merged fallback
                    format_spec = (
                        f"b[height<={h}]"
                        f" / bv*[height<={h}]+ba"
                        f" / b[height>={h}]"
                        f" / wv*[height>={h}]+ba"
                        f" / b"
                    )
                else:  # right-first
                    # round UP to nearest >= h, else round DOWN to nearest <= h
                    # merged first, then video-only + audio, then merged fallback
                    format_spec = (
                        f"b[height>={h}]"
                        f" / wv*[height>={h}]+ba"
                        f" / b[height<={h}]"
                        f" / bv*[height<={h}]+ba"
                        f" / b"
                    )
            postprocessors = []

        # Postprocessor hook: fires around the ffmpeg merge, where no download
        # progress events occur. Lets cancel take effect during the merge too.
        def postprocessor_hook(d):
            if _abort_event.is_set():
                raise Exception("ABORTED")

        ydl_opts = {
            'format': format_spec,
            'outtmpl': outtmpl,
            'progress_hooks': [progress_hook],
            'postprocessor_hooks': [postprocessor_hook],
            'postprocessors': postprocessors,
            'noplaylist': True,
            'merge_output_format': 'mp4',
            'remote_components': ['ejs:github'],
            'js_runtimes': {
                'quickjs': {
                    'path': ffmpeg_location+'/libqjs.so'
                }
            },
        }


        # CRITICAL RE-ROUTE: Ensure ffmpeg_location maps to the containing DIRECTORY,
        # not the discrete .so file itself. (e.g. /data/app/.../lib/arm)
        if ffmpeg_location:
            if os.path.isfile(ffmpeg_location):
                ffmpeg_location = os.path.dirname(ffmpeg_location)

            if os.path.exists(ffmpeg_location):
                # Update globally for our custom popen wrapper tracking
                FFmpegPostProcessor._ffmpeg_location.set(ffmpeg_location)
                ydl_opts['ffmpeg_location'] = ffmpeg_location
                print(f"Using native execution folder at: {ffmpeg_location}")

        if download_id:
            with download_lock:
                active_downloads[download_id] = {'aborted': False}

        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            #print(info)
            filename = info.get('requested_downloads')[0].get('filepath') #ydl.prepare_filename(info)
            title = info.get('title') or info.get('fulltitle')
            height = info.get('height')
            return json.dumps({
                'filePath': filename,
                'title': title,
                #'height': height if height else 'audio'
            })
    except Exception as e:
        print(f"Error in download_media: {e}")
        traceback.print_exc()
        # If the global abort flag is set, surface a clean ABORTED error so the
        # Java layer can map it to the ABORTED code regardless of how yt-dlp
        # wrapped the original exception.
        if _abort_event.is_set():
            raise Exception("ABORTED")
        raise e
    finally:
        if download_id:
            with download_lock:
                active_downloads.pop(download_id, None)

def cancel_download(download_id=None):
    # The download_id is accepted for compatibility/logging but ignored: a
    # single global flag cancels the (single) active download immediately,
    # even if the id never reached the JS layer.
    print(f"[CANCEL] abort requested (download_id={download_id})")
    _abort_event.set()
