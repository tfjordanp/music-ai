# DONE — Comprehensive yt-dlp Error Handling

> **Status:** Implemented · **Area:** Downloader error handling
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

- [x] **Python — `ytdlp_helper.py`**
  - [x] Add `class YtdlDownloadError(Exception)` carrying `(code, message)`.
  - [x] Add `_classify_error(e) -> (code, message)` using `isinstance` against the real
        yt-dlp classes (import from `yt_dlp.utils` / `yt_dlp.networking.exceptions`),
        with message-substring fallbacks only for `ExtractorError` variants.
  - [x] Wrap `download()` and `get_info()` bodies; raise `YtdlDownloadError` on failure.
  - [x] Keep the abort flag check first so cancel always wins.

- [x] **Java — `YtdlPlugin.java`**
  - [x] In the `download()` / `getInfo()` catch blocks, read the structured code from the
        Python exception (e.g. `YTDLE:<code>:<msg>` prefix or Chaquopy attribute) and
        `call.reject(msg, code, null, {details})`.
  - [x] Keep existing heuristics only as a fallback.

- [x] **JS — `ytdl-plugin.ts`**
  - [x] Extend `YtdlError.code` union to the full set above.

- [x] **UI — `main.ts`**
  - [x] Extend `friendlyError()` to return `{ headline, hint, retryable }` per code.
  - [x] Show the hint under the headline in the error card.
  - [x] Hide **Try again** for non-retryable codes (geo/private/age/unsupported/not-found).

- [x] **CSS — `style.css`**
  - [x] Per-category accent (network = amber, access = red, unavailable = grey,
        processing = purple) on the error card ring/border.

- [x] **Verify**
  - [x] `npm run build-sync` passes.
  - [x] Manually test: bad URL, geo-blocked, private, 404, network drop, cancel mid-merge.


## Acceptance criteria

- Every realistic yt-dlp failure produces an accurate, actionable, animated error state.
- No user-facing "Download failed" for cases we can classify.
- Cancel remains instant and is never shown as an error.

---

# DONE — Delete confirmation modal

> **Status:** Implemented · **Area:** Library delete flow
> **Files:** `YtdlPlugin.java`, `ytdl-plugin.ts`, `main.ts`, `style.css`

## Problem

Tapping the trash icon on a library row immediately removed the item from the
registry with **no confirmation** and **never deleted the file**. A mis-tap
silently lost the library entry (and its link) while orphaning the file in
`Downloads/`.

## Solution

A confirmation modal with a "delete file from device" checkbox, backed by a
native delete method (JS cannot unlink files in public `Downloads/` on Android
10+ due to scoped storage — `@capacitor/filesystem` refuses those paths).

### Changes

- [x] **`YtdlPlugin.java`** — added `@PluginMethod deleteFile(PluginCall)`:
      canonicalizes the path, refuses anything outside the Downloads dir
      (safety), deletes the file, resolves `{ deleted: boolean }`.
- [x] **`ytdl-plugin.ts`** — added `deleteFile` to the native + public
      interfaces and the `Ytdl` export, with a graceful web/dev fallback
      (`{ deleted: false }`).
- [x] **`main.ts`** — added a reusable confirm modal (markup + controller):
      - Trash button now opens the modal instead of deleting immediately.
      - Checkbox "Also delete the file from this device" (default **off**).
      - Confirm label reflects the checkbox ("Remove" / "Delete file").
      - On confirm: optionally deletes the file, animates the row out, removes
        from the registry, closes the player if it was showing that item, and
        toasts the result.
      - Cancel / backdrop / Esc closes without changes; focus is restored.
- [x] **`style.css`** — modal backdrop (fade + blur), spring-in dialog,
      animated custom checkbox with check-draw, danger button; respects
      `prefers-reduced-motion`.

### Behavior notes

- Default is **keep file** (checkbox off) so the common "tidy my list" case is
  non-destructive.
- If native delete fails, the item is still removed from the list and a toast
  reports "Removed — file kept on device".
- On web/dev (no native plugin) the checkbox is a no-op that reports the file
  was kept.

---

# TODO — Optimistic delete with undo (alternative to confirm modal)

> **Status:** Planned · **Area:** Library delete flow
> **Files:** `main.ts`, `style.css` (no native changes — reuses `Ytdl.deleteFile`)

## Idea

Instead of a blocking confirm modal, delete **immediately** on tap and show a
**snackbar with an "Undo" action** for ~4 seconds. This is the "optimistic"
pattern (Gmail/Photos style): fast, no friction, and reversible within the
window. The file is **not** deleted until the window expires, so Undo is a pure
in-memory restore.

## Behavior

- Tap trash → row animates out, item removed from the registry, snackbar slides
  up: **"Removed · Undo"** with a 4s countdown bar.
- **Undo** (tap) → item re-inserted at its original index, row animates back in,
  snackbar dismisses. Nothing was deleted from disk.
- **Window expires** → commit: if the user had opted to delete the file, call
  `Ytdl.deleteFile`; otherwise just finalize the registry removal.
- Only **one** pending delete at a time. A second delete while one is pending
  **commits** the first immediately, then starts the new one (avoids a queue of
  ambiguous undos).
- If the player is showing the deleted item, close it on commit (not on the
  optimistic removal) so Undo can restore playback state cleanly.

## File-deletion question

Two sub-options to decide at implementation time:
- **(A) Keep-file default** — optimistic remove only touches the registry; the
  file stays on disk. Simplest, fully reversible, no native call.
- **(B) Delete-file on commit** — a small "also delete file" toggle (e.g. a
  long-press or a checkbox in the snackbar) arms file deletion, which runs only
  when the undo window closes. Undo cancels it.

Recommendation: ship **(A)** first (matches the current non-destructive default),
add **(B)** as a follow-up.

## Implementation steps

- [ ] **`main.ts`**
  - [ ] Add `pendingDelete: { item, index, timer, deleteFile } | null` state.
  - [ ] `optimisticDelete(item, row)`: capture index, animate row out, remove
        from registry, start 4s timer, show snackbar.
  - [ ] `undoDelete()`: clear timer, re-insert item at saved index, re-render,
        hide snackbar.
  - [ ] `commitDelete()`: on timer expiry, optionally `Ytdl.deleteFile`, close
        player if needed, hide snackbar.
  - [ ] Guard: starting a new delete commits any pending one first.
  - [ ] Reuse the existing `toast`/snackbar host or add a dedicated
        `#undo-snackbar` element.
- [ ] **`style.css`**
  - [ ] Snackbar: slide-up spring, glassy surface, **Undo** pill button, and a
        thin **countdown progress bar** that drains over the window.
  - [ ] Row re-insert animation (reverse of `.removing`).
  - [ ] Respect `prefers-reduced-motion`.
- [ ] **Verify**
  - [ ] `npm run build-sync` passes.
  - [ ] Manual: delete → undo restores at correct position; delete → wait →
        committed; rapid double-delete commits the first.

## Relationship to the modal

This is an **alternative** to the confirm modal (not additive). Pick one at
runtime via a small flag/const so we can A/B or switch later. The modal stays as
the "safe" default; optimistic+undo is the "fast" mode.

---

# TODO — Top-bar toggle (alternative to scroll-to-top FAB)

> **Status:** Planned · **Area:** Navigation · **Files:** `main.ts`, `style.css`

## Idea

The current **scroll-to-top FAB** (bottom-right, appears after 320px of scroll)
is one way to jump back up. An alternative is a **top-bar toggle**: the existing
`#open-library` icon button in the header flips between two actions based on
scroll position —

- **At/near top** → shows the "library" (list) icon → scrolls down to the
  library section (current behavior).
- **Scrolled down** → morphs into an "up arrow" → scrolls back to the top.

This keeps a single control in the header (no floating button overlapping
content) and gives the header a purposeful, animated state change.

## Behavior

- Reuse the existing `#open-library` button; swap its SVG between the list icon
  and an up-arrow with a cross-fade / rotate transition.
- Threshold matches the FAB (e.g. `scrollY > 320`).
- Tap when "up" → `window.scrollTo({ top: 0, behavior: 'smooth' })`.
- Tap when "library" → `scrollIntoView` the library section (unchanged).
- Update `aria-label` to match the current action.

## Implementation steps

- [ ] **`main.ts`**
  - [ ] Add a `setTopbarMode('library' | 'top')` helper that swaps the icon +
        `aria-label` and toggles a `.is-top` class on the button.
  - [ ] In the existing scroll handler (`updateScrollTop`), also call
        `setTopbarMode(...)` based on the same threshold.
  - [ ] Branch the button's click handler on the current mode.
- [ ] **`style.css`**
  - [ ] Cross-fade / rotate the two icons (`.icon-btn .i-list` / `.i-up`).
  - [ ] Respect `prefers-reduced-motion`.
- [ ] **Decide:** keep the FAB, replace it with the toggle, or offer both behind
      a flag. (Recommendation: replace the FAB with the toggle to avoid two
      competing "go up" affordances.)
- [ ] **Verify**
  - [ ] `npm run build-sync` passes.
  - [ ] Manual: scroll down → header icon becomes up-arrow → tap returns to top;
        at top → icon is library → tap scrolls to library.




