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














# =====================================================================
# Structured error classification
# =====================================================================
# yt-dlp raises a rich hierarchy of exceptions. We map them to a small set of
# stable, machine-readable codes so the Java/JS layers can show accurate,
# actionable messages instead of a generic "Download failed". The code is
# embedded in the exception message as "YTDLE:<code>:<message>" so it survives
# the Chaquopy boundary without needing custom exception attributes.

class YtdlDownloadError(Exception):
    """Carries a stable error code + human message across the native bridge."""
    def __init__(self, code, message):
        self.code = code
        self.message = message
        super().__init__(f"YTDLE:{code}:{message}")


def _classify_error(e):
    """Map a yt-dlp / OS exception to (code, friendly_message)."""
    # Import lazily so a missing module never breaks classification.
    try:
        from yt_dlp.utils import (
            UnsupportedError, GeoRestrictedError, UserNotLive,
            UnavailableVideoError, ContentTooShortError,
            PostProcessingError, SameFileError, ExtractorError,
            DownloadError,
        )
    except Exception:
        UnsupportedError = GeoRestrictedError = UserNotLive = ()
        UnavailableVideoError = ContentTooShortError = ()
        PostProcessingError = SameFileError = ExtractorError = ()
        DownloadError = ()

    try:
        from yt_dlp.networking.exceptions import (
            HTTPError, TransportError, IncompleteRead,
            SSLError, CertificateVerifyError, ProxyError,
        )
    except Exception:
        HTTPError = TransportError = IncompleteRead = ()
        SSLError = CertificateVerifyError = ProxyError = ()

    msg = str(e) or e.__class__.__name__
    low = msg.lower()

    # --- Abort (our own flag) -------------------------------------------
    if "aborted" in low:
        return ("ABORTED", "Cancelled")

    # --- Extraction / info errors ---------------------------------------
    if UnsupportedError and isinstance(e, UnsupportedError):
        return ("UNSUPPORTED_URL", "This site isn't supported")
    if GeoRestrictedError and isinstance(e, GeoRestrictedError):
        return ("GEO_BLOCKED", "Not available in your region")
    if UserNotLive and isinstance(e, UserNotLive):
        return ("NOT_LIVE", "This channel isn't live")

    # --- Download errors -------------------------------------------------
    if UnavailableVideoError and isinstance(e, UnavailableVideoError):
        return ("FORMAT_UNAVAILABLE", "That quality isn't available")
    if ContentTooShortError and isinstance(e, ContentTooShortError):
        return ("NETWORK_ERROR", "Connection dropped — try again")
    if IncompleteRead and isinstance(e, IncompleteRead):
        return ("NETWORK_ERROR", "Connection dropped — try again")

    # --- Post-processing (ffmpeg merge) ---------------------------------
    if PostProcessingError and isinstance(e, PostProcessingError):
        return ("PROCESSING_ERROR", "Couldn't finish the file (merge failed)")
    if SameFileError and isinstance(e, SameFileError):
        return ("PROCESSING_ERROR", "Couldn't finish the file (merge failed)")

    # --- Network ---------------------------------------------------------
    if HTTPError and isinstance(e, HTTPError):
        status = getattr(e, "status", None)
        if status in (401, 403):
            return ("ACCESS_DENIED", "Access denied (private/age-restricted)")
        if status == 404:
            return ("NOT_FOUND", "Video not found or removed")
        if status == 429:
            return ("RATE_LIMITED", "Too many requests — wait a bit")
        return ("NETWORK_ERROR", f"Server error ({status})" if status else "Network problem")
    if (SSLError and isinstance(e, SSLError)) or \
       (CertificateVerifyError and isinstance(e, CertificateVerifyError)) or \
       (ProxyError and isinstance(e, ProxyError)) or \
       (TransportError and isinstance(e, TransportError)):
        return ("NETWORK_ERROR", "Network problem — check connection")

    # --- Storage ---------------------------------------------------------
    if isinstance(e, (OSError, PermissionError)):
        return ("STORAGE_ERROR", "Not enough space / can't write file")

    # --- ExtractorError message fallbacks (private / age / removed) ------
    if ExtractorError and isinstance(e, ExtractorError):
        if "private" in low or "members-only" in low or "members only" in low:
            return ("PRIVATE", "This video is private")
        if "age" in low and ("confirm" in low or "restrict" in low or "sign in" in low):
            return ("AGE_RESTRICTED", "Age-restricted — can't download")
        if any(k in low for k in ("removed", "unavailable", "does not exist", "no longer")):
            return ("UNAVAILABLE", "Video unavailable")

    # --- DownloadError wrapping an HTTP status ---------------------------
    if DownloadError and isinstance(e, DownloadError):
        if "403" in low or "forbidden" in low:
            return ("ACCESS_DENIED", "Access denied (private/age-restricted)")
        if "404" in low or "not found" in low:
            return ("NOT_FOUND", "Video not found or removed")
        if "429" in low or "too many requests" in low:
            return ("RATE_LIMITED", "Too many requests — wait a bit")

    # --- Generic network hints ------------------------------------------
    if any(k in low for k in ("urlopen error", "timed out", "connection", "ssl", "certificate", "proxy")):
        return ("NETWORK_ERROR", "Network problem — check connection")

    return ("OTHER_ERROR", msg)


# Active download tasks tracking for cancellation.
# Maps download_id -> threading.Event. Each run owns its own abort event so a
# cancel targets exactly one download and can never leak into a newer run.
active_downloads = {}
download_lock = threading.Lock()


def _get_abort_event(download_id):
    """Return the abort Event for a download, creating it if needed.

    Falls back to a throwaway Event when no id is supplied (shouldn't happen in
    practice) so the hooks always have something to check.
    """
    if not download_id:
        return threading.Event()
    with download_lock:
        ev = active_downloads.get(download_id)
        if ev is None:
            ev = threading.Event()
            active_downloads[download_id] = ev
        return ev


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
        code, friendly = _classify_error(e)
        raise YtdlDownloadError(code, friendly)


def download_media(url, output_dir, ffmpeg_location=None, audio_only=False, quality='best', quality_selection_strategy='right-first', download_id=None, progress_callback=None, potoken_json=None):
    FFmpegPostProcessor._ffmpeg_location.set(ffmpeg_location)
    # Each run owns its own abort Event, keyed by download_id. This means a
    # cancel targets exactly one download and can never leak into a newer run
    # (the old global flag could resurrect a cancelled download or kill a fresh
    # one). The event is created here and removed in `finally`.
    abort_event = _get_abort_event(download_id)
    try:
        # Bail out immediately if the user already cancelled before we started.
        if abort_event.is_set():
            raise Exception("ABORTED")
        if audio_only:

            outtmpl = os.path.join(output_dir, '%(title)s [%(id)s] [audio].%(ext)s')
        else:
            outtmpl = os.path.join(output_dir, '%(title)s [%(id)s] [%(height)sp].%(ext)s')

        def progress_hook(d):
            # Per-download abort flag — only this run's cancel can stop it.
            if abort_event.is_set():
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
            if abort_event.is_set():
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

        # Inject YouTube PoToken (visitor_data + po_token) when supplied.
        if potoken_json:
            try:
                pot = json.loads(potoken_json)
                visitor_data = pot.get('visitorData')
                player_pot = pot.get('poToken')
                streaming_pot = pot.get('streamingPoToken')
                print(f"[POTOKEN] visitor_data={visitor_data!r}")
                print(f"[POTOKEN] player_pot={player_pot!r}")
                print(f"[POTOKEN] streaming_pot={streaming_pot!r}")
                youtube_args = {}
                if visitor_data:
                    youtube_args['visitor_data'] = [visitor_data]
                tokens = []
                if streaming_pot:
                    tokens.append(f"web.gvs+{streaming_pot}")
                if player_pot:
                    tokens.append(f"web.player+{player_pot}")
                if tokens:
                    # Pass a LIST of separate "CLIENT.CONTEXT+TOKEN" strings, NOT a
                    # single comma-joined string. yt-dlp's _get_config_po_token()
                    # iterates the list and partition()s each element on '+', so a
                    # comma-joined string would leave the comma + 2nd token inside
                    # the first token's value and fail base64url validation.
                    youtube_args['po_token'] = tokens
                if youtube_args:
                    ydl_opts['extractor_args'] = {'youtube': youtube_args}
                    print(f"[POTOKEN] injected YouTube extractor args: {list(youtube_args.keys())}")
            except Exception as e:
                print(f"[POTOKEN] failed to parse potoken_json: {e}")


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

        # NOTE: the abort Event is already registered in active_downloads by
        # _get_abort_event() above — do NOT overwrite it here (that would
        # replace the Event with a dict and break cancellation).

        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            #print(info)
            # Prefer the actual downloaded file path; fall back to the prepared
            # filename when requested_downloads is absent (some extractors /
            # playlist edge cases), so we never crash on a missing key.
            filename = None
            requested = info.get('requested_downloads') or []
            if requested and isinstance(requested, list):
                filename = requested[0].get('filepath')
            if not filename:
                try:
                    filename = ydl.prepare_filename(info)
                except Exception:
                    filename = info.get('_filename') or info.get('filepath')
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
        # If this run's abort flag is set, surface a clean ABORTED error so the
        # Java layer can map it to the ABORTED code regardless of how yt-dlp
        # wrapped the original exception.
        if abort_event.is_set():
            raise YtdlDownloadError("ABORTED", "Cancelled")
        # Already-classified errors pass straight through.
        if isinstance(e, YtdlDownloadError):
            raise e
        code, friendly = _classify_error(e)
        raise YtdlDownloadError(code, friendly)

    finally:
        if download_id:
            with download_lock:
                active_downloads.pop(download_id, None)

def cancel_download(download_id=None):
    # Cancel exactly one download by id. If no id is supplied (legacy callers),
    # fall back to cancelling every active download so behaviour is still sane.
    print(f"[CANCEL] abort requested (download_id={download_id})")
    with download_lock:
        if download_id:
            ev = active_downloads.get(download_id)
            if ev is not None:
                ev.set()
            else:
                # The run may not have registered yet — create a pre-set event
                # so download_media() sees the abort immediately on entry.
                ev = threading.Event()
                ev.set()
                active_downloads[download_id] = ev
        else:
            for ev in active_downloads.values():
                ev.set()


