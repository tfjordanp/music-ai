# TODO — Comprehensive yt-dlp Error Handling

> **Status:** Planned · **Area:** Downloader error handling
> **Files:** `ytdlp_helper.py`, `YtdlPlugin.java`, `ytdl-plugin.ts`, `main.ts`, `style.css`

## Background

The downloader currently maps failures with fragile **string matching** on the Java side
(`ABORTED`, `urlopen error`, `Unsupported URL`, else `OTHER_ERROR`). This collapses many
distinct, actionable failures — geo-blocks, private/age-restricted videos, format
unavailability, ffmpeg merge failures, disk errors, SSL issues — into a generic
"Download failed". This task replaces that with **type-based classification** in Python
(the authoritative source) and propagates a structured error code all the way to the UI.

## yt-dlp exception taxonomy (verified against source)

Source: `yt_dlp/utils/_utils.py`, `yt_dlp/networking/exceptions.py`.

**Base:** `YoutubeDLError(Exception)`

### Extraction / info errors (`ExtractorError` subclasses)

| Class | Meaning | Notes |
|---|---|---|
| `ExtractorError` | Generic extraction failure | `.expected` (True = user error, False = likely yt-dlp bug), `.cause`, `.orig_msg`, `.ie`, `.video_id` |
| `UnsupportedError` | No extractor matches URL | "Unsupported URL" |
| `RegexNotFoundError` | Page couldn't be parsed | Site change / bot wall |
| `GeoRestrictedError` | Geo-blocked | `.countries` |
| `UserNotLive` | Channel not currently live | |

### Download errors

| Class | Meaning |
|---|---|
| `DownloadError` | Wraps most download failures (`.exc_info`) |
| `UnavailableVideoError` | Requested format not available |
| `ContentTooShortError` | Connection interrupted (downloaded < expected) |
| `ThrottledDownload` / `ReExtractInfo` | Server throttling / re-extract (usually retried internally) |
| `DownloadCancelled` (+ `ExistingVideoReached`, `RejectedVideoReached`, `MaxDownloadsReached`) | Our abort path |

### Post-processing errors (ffmpeg merge)

| Class | Meaning |
|---|---|
| `PostProcessingError` | ffmpeg/merge failed |
| `SameFileError` | Output collides with input |
| `XAttrMetadataError` / `XAttrUnavailableError` | Metadata write (rare on Android) |

### Network errors (`networking/exceptions.py`)

`RequestError` → `TransportError` (DNS/connection/timeout), `HTTPError` (4xx/5xx),
`IncompleteRead`, `SSLError` / `CertificateVerifyError`, `ProxyError`,
`UnsupportedRequest`, `NoSupportingHandlers`.

### Our own

`Exception("ABORTED")` raised from the abort flag.

## Error code mapping (target)

| Condition | Code | Friendly message | Retry? |
|---|---|---|---|
| Abort flag / `DownloadCancelled` | `ABORTED` | (cancel state) | — |
| `UnsupportedError` | `UNSUPPORTED_URL` | "This site isn't supported" | no |
| `GeoRestrictedError` | `GEO_BLOCKED` | "Not available in your region" | no |
| `UserNotLive` | `NOT_LIVE` | "This channel isn't live" | no |
| `UnavailableVideoError` | `FORMAT_UNAVAILABLE` | "That quality isn't available" | yes |
| `ContentTooShortError` / `IncompleteRead` | `NETWORK_ERROR` | "Connection dropped — try again" | yes |
| `HTTPError` 401/403 | `ACCESS_DENIED` | "Access denied (private/age-restricted)" | no |
| `HTTPError` 404 | `NOT_FOUND` | "Video not found or removed" | no |
| `HTTPError` 429 | `RATE_LIMITED` | "Too many requests — wait a bit" | yes |
| `TransportError` / `SSLError` / `ProxyError` | `NETWORK_ERROR` | "Network problem — check connection" | yes |
| `PostProcessingError` / `SameFileError` | `PROCESSING_ERROR` | "Couldn't finish the file (merge failed)" | yes |
| `ExtractorError` msg ~ "Private"/"members-only" | `PRIVATE` | "This video is private" | no |
| `ExtractorError` msg ~ "age"/"confirm your age" | `AGE_RESTRICTED` | "Age-restricted — can't download" | no |
| `ExtractorError` msg ~ "removed"/"unavailable"/"does not exist" | `UNAVAILABLE` | "Video unavailable" | no |
| `OSError` / `PermissionError` / disk full | `STORAGE_ERROR` | "Not enough space / can't write file" | yes |
| anything else | `OTHER_ERROR` | raw message | yes |

## Implementation steps

- [ ] **Python — `ytdlp_helper.py`**
  - [ ] Add `class YtdlDownloadError(Exception)` carrying `(code, message)`.
  - [ ] Add `_classify_error(e) -> (code, message)` using `isinstance` against the real
        yt-dlp classes (import from `yt_dlp.utils` / `yt_dlp.networking.exceptions`),
        with message-substring fallbacks only for `ExtractorError` variants.
  - [ ] Wrap `download()` and `get_info()` bodies; raise `YtdlDownloadError` on failure.
  - [ ] Keep the abort flag check first so cancel always wins.

- [ ] **Java — `YtdlPlugin.java`**
  - [ ] In the `download()` / `getInfo()` catch blocks, read the structured code from the
        Python exception (e.g. `YTDLE:<code>:<msg>` prefix or Chaquopy attribute) and
        `call.reject(msg, code, null, {details})`.
  - [ ] Keep existing heuristics only as a fallback.

- [ ] **JS — `ytdl-plugin.ts`**
  - [ ] Extend `YtdlError.code` union to the full set above.

- [ ] **UI — `main.ts`**
  - [ ] Extend `friendlyError()` to return `{ headline, hint, retryable }` per code.
  - [ ] Show the hint under the headline in the error card.
  - [ ] Hide **Try again** for non-retryable codes (geo/private/age/unsupported/not-found).

- [ ] **CSS — `style.css`**
  - [ ] Per-category accent (network = amber, access = red, unavailable = grey,
        processing = purple) on the error card ring/border.

- [ ] **Verify**
  - [ ] `npm run build-sync` passes.
  - [ ] Manually test: bad URL, geo-blocked, private, 404, network drop, cancel mid-merge.

## Acceptance criteria

- Every realistic yt-dlp failure produces an accurate, actionable, animated error state.
- No user-facing "Download failed" for cases we can classify.
- Cancel remains instant and is never shown as an error.
