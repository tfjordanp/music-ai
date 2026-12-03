package com.yodenquest04.musicai;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.MimeTypeMap;

import androidx.core.content.FileProvider;


import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.chaquo.python.PyObject;
import com.chaquo.python.Python;
import com.yodenquest04.musicai.potoken.PoTokenHelper;
import com.yodenquest04.musicai.potoken.PoTokenBundle;

import org.json.JSONException;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import java.util.function.Consumer;


@CapacitorPlugin(name = "Ytdl")
public class YtdlPlugin extends Plugin {

    private static final String TAG = "YtdlPlugin";

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    /**
     * Parse a Python exception message into a stable (code, friendlyMessage).
     *
     * The Python layer raises YtdlDownloadError, whose message is formatted as
     * "YTDLE:<CODE>:<friendly message>". We extract the code so the JS layer can
     * branch on it, and strip the prefix so the user sees a clean message. If
     * the prefix is absent (e.g. an unexpected native error), we fall back to
     * the legacy substring heuristics.
     */
    private static String[] parseError(String rawMsg) {
        String msg = rawMsg != null ? rawMsg : "Unknown error";
        if (msg.startsWith("YTDLE:")) {
            // YTDLE:<CODE>:<message>
            int firstColon = "YTDLE:".length();
            int secondColon = msg.indexOf(':', firstColon);
            if (secondColon > firstColon) {
                String code = msg.substring(firstColon, secondColon);
                String friendly = msg.substring(secondColon + 1).trim();
                if (friendly.isEmpty()) friendly = code;
                return new String[]{ code, friendly };
            }
        }
        // Legacy fallback heuristics.
        String code;
        if (msg.contains("ABORTED")) {
            code = "ABORTED";
        } else if (msg.contains("urlopen error") || msg.contains("Network")) {
            code = "NETWORK_ERROR";
        } else if (msg.contains("Unsupported URL") || msg.contains("is not a valid URL")) {
            code = "INVALID_URL";
        } else {
            code = "OTHER_ERROR";
        }
        return new String[]{ code, msg };
    }


    @PluginMethod
    public void getInfo(PluginCall call) {
        String url = call.getString("url");
        Log.d(TAG, "getInfo called with url: " + url);
        if (url == null || url.isEmpty()) {
            Log.e(TAG, "getInfo: Missing 'url' parameter");
            call.reject("Missing 'url' parameter", "INVALID_URL");
            return;
        }

        executor.execute(() -> {
            try {
                Log.d(TAG, "getInfo: Starting Python execution for get_info");
                Python py = Python.getInstance();
                PyObject helper = py.getModule("ytdlp_helper");
                PyObject info = helper.callAttr("get_info", url);
                
                // Null-safe: some extractors omit fields (e.g. formats). Guard
                // each access so a missing key can't NPE the whole call.
                JSObject result = new JSObject();
                result.put("id", info.get("id"));
                result.put("title", info.get("title"));
                result.put("duration", info.get("duration"));
                result.put("thumbnail", info.get("thumbnail"));
                result.put("uploader", info.get("uploader"));
                PyObject formats = info.get("formats");
                result.put("formats", formats != null ? formats.asList() : new java.util.ArrayList<>());

                Log.d(TAG, "getInfo: Successfully retrieved info for title: " + info.get("title"));
                mainHandler.post(() -> call.resolve(result));

            } catch (Exception e) {
                Log.e(TAG, "getInfo: Error executing get_info", e);
                mainHandler.post(() -> {
                    String[] parsed = parseError(e.getMessage());
                    String code = parsed[0];
                    String friendly = parsed[1];
                    JSObject errData = new JSObject();
                    errData.put("details", friendly);
                    call.reject(friendly, code, null, errData);
                });

            }
        });
    }

    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url");
        Log.d(TAG, "download called with url: " + url);
        if (url == null || url.isEmpty()) {
            Log.e(TAG, "download: Missing 'url' parameter");
            call.reject("Missing 'url' parameter", "INVALID_URL");
            return;
        }

        Boolean audioOnlyBox = call.getBoolean("audioOnly");
        boolean audioOnly = audioOnlyBox != null && audioOnlyBox;

        Object qualityObj = call.getData().opt("quality");
        Object quality = qualityObj != null ? qualityObj : "best";

        String qualitySelectionStrategy = call.getString("qualitySelectionStrategy", "right-first");
        String downloadId = UUID.randomUUID().toString();

        {
            var obj = new JSObject();
            obj.put("downloadId",downloadId);
            notifyListeners("ytdlpDownloadIdReady",obj);
        }

        Log.d(TAG, "download options -> audioOnly: " + audioOnly + ", quality: " + quality + ", strategy: " + qualitySelectionStrategy + ", downloadId: " + downloadId);

        executor.execute(() -> {
            try {
                Python py = Python.getInstance();
                PyObject helper = py.getModule("ytdlp_helper");

                Object progressCallback = (Consumer<Object>) progressDict0 -> {
                    var val = (String)(progressDict0 instanceof Object[] ? ((Object[])progressDict0)[0] : progressDict0);
                    try{
                        var progressDict = new JSObject(val);
                        progressDict.put("downloadId", downloadId);
                        /*JSObject progressObj = new JSObject();
                        progressObj.put("downloadId", downloadId);
                        progressObj.put("status", progressDict.get("status"));
                        progressObj.put("progress", progressDict.get("progress"));
                        progressObj.put("downloadedBytes", progressDict.get("downloadedBytes"));
                        progressObj.put("totalBytes", progressDict.get("totalBytes"));
                        progressObj.put("speed", progressDict.get("speed"));
                        progressObj.put("eta", progressDict.get("eta"));*/



                        notifyListeners("ytdlpProgress", progressDict);
                    } catch (Exception ex) {
                        Log.e(TAG, "Error in progress callback", ex);
                    }

                };

                // Public shared Downloads directory
                File downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (!downloadsDir.exists()) {
                    downloadsDir.mkdirs();
                }
                String outputDir = downloadsDir.getAbsolutePath();
                Log.d(TAG, "Download output directory: " + outputDir);

                String ffmpegDirPath = this.getContext().getApplicationInfo().nativeLibraryDir;
                String ffmpegLocation = ffmpegDirPath /*+ "/libffmpeg.so"*/;

                Log.d(TAG, "ffmpegDirPath: " + ffmpegDirPath);

                Log.d(TAG,"Sub Files: " + Arrays.stream((new File(ffmpegDirPath)).list()).reduce("", (a, b) -> a + "\n" + b));

                Log.d(TAG, "ffmpegLocation: " + ffmpegLocation);

                // Generate a YouTube PoToken asynchronously. We block this worker
                // thread on the future (it is NOT the main thread), while the actual
                // WebView handshake runs on Dispatchers.Main internally — so the
                // WebView message loop is never starved.
                String potokenJson = null;
                try {
                    PoTokenBundle pot = PoTokenHelper
                            .getPoTokenAsync(getContext(), url)
                            .get();
                    if (pot != null) {
                        JSObject potObj = new JSObject();
                        potObj.put("visitorData", pot.getVisitorData());
                        potObj.put("poToken", pot.getPoToken());
                        if (pot.getStreamingPoToken() != null) {
                            potObj.put("streamingPoToken", pot.getStreamingPoToken());
                        }
                        potokenJson = potObj.toString();
                        Log.d(TAG, "PoToken generated successfully");
                    } else {
                        Log.d(TAG, "No PoToken generated (non-YouTube or generation failed)");
                    }
                } catch (Throwable t) {
                    Log.w(TAG, "PoToken generation failed (continuing without it)", t);
                }

                PyObject resultObj = helper.callAttr("download_media", url, outputDir, ffmpegLocation, audioOnly, quality, qualitySelectionStrategy, downloadId, progressCallback, potokenJson);
                var resultStr = resultObj.toString();
                JSObject resultJSObject = new JSObject(resultStr);

                String filePath = resultJSObject.get("filePath").toString();
                String title = resultJSObject.get("title").toString();

                Log.d(TAG, "Download finished successfully. Title: " + title + ", Path: " + filePath);

                File file = new File(filePath);
                // Return the raw absolute path (not a file:// URI). The JS side
                // runs it through Capacitor.convertFileSrc() so the WebView can
                // actually load it (file:// is blocked in a https://localhost origin).
                String webPath = file.getAbsolutePath();

                JSObject res = new JSObject();
                res.put("filePath", filePath);
                res.put("webPath", webPath);
                res.put("title", title);
                res.put("downloadId", downloadId);

                mainHandler.post(() -> call.resolve(res));
            } catch (Exception e) {
                Log.e(TAG, "download: Error executing download_media", e);
                mainHandler.post(() -> {
                    String[] parsed = parseError(e.getMessage());
                    String code = parsed[0];
                    String friendly = parsed[1];
                    JSObject errData = new JSObject();
                    errData.put("details", friendly);
                    call.reject(friendly, code, null, errData);
                });

            }
        });
    }

    @PluginMethod
    public void abort(PluginCall call) {
        String downloadId = call.getString("downloadId");
        Log.d(TAG, "abort called for downloadId: " + downloadId);
        // Resolve only AFTER the Python cancel flag has been set, so the JS
        // layer knows the native side has actually been signalled. This lets
        // the UI gate a retry on the abort promise instead of racing a still-
        // running download.
        //
        // If no id is supplied (the user cancelled before the id reached JS),
        // fall back to cancelling ALL active downloads. The UI runs a single
        // download at a time, so this is safe and prevents the cancel from
        // being a silent no-op that lets the file finish downloading.
        final boolean cancelAll = (downloadId == null || downloadId.isEmpty());
        executor.execute(() -> {
            try {
                Python py = Python.getInstance();
                PyObject helper = py.getModule("ytdlp_helper");
                if (cancelAll) {
                    helper.callAttr("cancel_download");
                    Log.d(TAG, "Successfully invoked cancel_download (all)");
                } else {
                    helper.callAttr("cancel_download", downloadId);
                    Log.d(TAG, "Successfully invoked cancel_download for: " + downloadId);
                }
            } catch (Exception e) {
                Log.e(TAG, "Error aborting download", e);
            } finally {
                mainHandler.post(call::resolve);
            }
        });

    }


    /**
     * Delete a downloaded media file from the device.
     *
     * JS cannot unlink files in the public Downloads folder (scoped storage),
     * so this runs natively. For safety we only allow deleting files that live
     * inside the app's Downloads directory — never arbitrary paths.
     *
     * Resolves { deleted: boolean } (false if the file was already gone).
     */
    @PluginMethod
    public void deleteFile(PluginCall call) {
        String filePath = call.getString("filePath");
        if (filePath == null || filePath.isEmpty()) {
            call.reject("Missing filePath", "INVALID_ARGUMENT");
            return;
        }
        executor.execute(() -> {
            try {
                File downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                File target = new File(filePath).getCanonicalFile();
                File base = downloadsDir.getCanonicalFile();

                // Safety: refuse to delete anything outside the Downloads dir.
                if (!target.getPath().startsWith(base.getPath() + File.separator)) {
                    Log.w(TAG, "deleteFile refused (outside Downloads): " + target.getPath());
                    call.reject("Refusing to delete a file outside Downloads", "OUT_OF_SCOPE");
                    return;
                }

                boolean deleted = false;
                if (target.exists()) {
                    deleted = target.delete();
                    if (!deleted) {
                        Log.w(TAG, "deleteFile failed to delete: " + target.getPath());
                        call.reject("Could not delete file", "DELETE_FAILED");
                        return;
                    }
                } else {
                    Log.d(TAG, "deleteFile: already gone: " + target.getPath());
                }

                JSObject res = new JSObject();
                res.put("deleted", deleted);
                call.resolve(res);
            } catch (Exception e) {
                Log.e(TAG, "deleteFile error", e);
                call.reject(e.getMessage() != null ? e.getMessage() : "Delete failed", "DELETE_FAILED");
            }
        });
    }

    /**
     * Resolve a file path to a content:// URI via FileProvider, enforcing the
     * same Downloads-scope safety check as deleteFile. Returns null (and rejects
     * the call) if the path is missing, out of scope, or doesn't exist.
     */
    private Uri resolveShareableUri(PluginCall call, String filePath) {
        try {
            File downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            File target = new File(filePath).getCanonicalFile();
            File base = downloadsDir.getCanonicalFile();

            if (!target.getPath().startsWith(base.getPath() + File.separator)) {
                Log.w(TAG, "refused (outside Downloads): " + target.getPath());
                call.reject("Refusing to access a file outside Downloads", "OUT_OF_SCOPE");
                return null;
            }
            if (!target.exists()) {
                call.reject("File not found", "NOT_FOUND");
                return null;
            }
            return FileProvider.getUriForFile(
                    getContext(),
                    getContext().getPackageName() + ".fileprovider",
                    target);
        } catch (Exception e) {
            Log.e(TAG, "resolveShareableUri error", e);
            call.reject(e.getMessage() != null ? e.getMessage() : "Could not resolve file", "RESOLVE_FAILED");
            return null;
        }
    }

    /** Best-effort MIME type from a file extension (video/audio aware). */
    private static String mimeForPath(String path) {
        String ext = MimeTypeMap.getFileExtensionFromUrl(path);
        if (ext != null && !ext.isEmpty()) {
            String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext.toLowerCase());
            if (mime != null) return mime;
        }
        // Fallback by common container.
        String lower = path.toLowerCase();
        if (lower.endsWith(".mp4") || lower.endsWith(".mkv") || lower.endsWith(".webm") || lower.endsWith(".mov")) {
            return "video/*";
        }
        if (lower.endsWith(".m4a") || lower.endsWith(".mp3") || lower.endsWith(".opus") || lower.endsWith(".ogg")) {
            return "audio/*";
        }
        return "*/*";
    }

    /**
     * Share a downloaded file with any app via the system share sheet.
     * Resolves { shared: true } once the chooser is launched.
     */
    @PluginMethod
    public void shareFile(PluginCall call) {
        String filePath = call.getString("filePath");
        if (filePath == null || filePath.isEmpty()) {
            call.reject("Missing filePath", "INVALID_ARGUMENT");
            return;
        }
        mainHandler.post(() -> {
            Uri uri = resolveShareableUri(call, filePath);
            if (uri == null) return;
            try {
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType(mimeForPath(filePath));
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

                Intent chooser = Intent.createChooser(send, "Share");
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(chooser);

                JSObject res = new JSObject();
                res.put("shared", true);
                call.resolve(res);
            } catch (Exception e) {
                Log.e(TAG, "shareFile error", e);
                call.reject(e.getMessage() != null ? e.getMessage() : "Share failed", "SHARE_FAILED");
            }
        });
    }

    /**
     * Open a downloaded file with any app that can handle it (video player,
     * file manager, gallery, editor…) via the system "Open with" chooser.
     * Resolves { opened: true } once the chooser is launched.
     */
    @PluginMethod
    public void openFile(PluginCall call) {
        String filePath = call.getString("filePath");
        if (filePath == null || filePath.isEmpty()) {
            call.reject("Missing filePath", "INVALID_ARGUMENT");
            return;
        }
        mainHandler.post(() -> {
            Uri uri = resolveShareableUri(call, filePath);
            if (uri == null) return;
            try {
                String mime = mimeForPath(filePath);
                Intent view = new Intent(Intent.ACTION_VIEW);
                view.setDataAndType(uri, mime);
                view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

                // Prioritize the format-specific MIME so the best-matched apps
                // appear first. If nothing handles that exact type, fall back to
                // */* so ANY app (file managers, generic viewers) can still open
                // it — the file should always be openable with something.
                if (view.resolveActivity(getContext().getPackageManager()) == null) {
                    Log.d(TAG, "openFile: no app for " + mime + ", falling back to */*");
                    view.setDataAndType(uri, "*/*");
                }

                Intent chooser = Intent.createChooser(view, "Open with");
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(chooser);

                JSObject res = new JSObject();
                res.put("opened", true);
                call.resolve(res);
            } catch (Exception e) {

                Log.e(TAG, "openFile error", e);
                call.reject(e.getMessage() != null ? e.getMessage() : "Open failed", "OPEN_FAILED");
            }
        });
    }

    public static String getFFmpegExecutablePath(Context context) {

        getFFmpegExecutablePath2(context, "ffmpeg");
        getFFmpegExecutablePath2(context, "ffprobe");
        return context.getFilesDir().getAbsolutePath();
    }
    private static String getFFmpegExecutablePath2(Context context, String assetName) {
        // 1. Create a destination file in the app's internal storage
        File targetFile = new File(context.getFilesDir(), assetName);

        // 2. Only copy it if it hasn't been extracted yet
        if (!targetFile.exists()) {
            // Open the asset named "ffmpeg" directly from app/src/main/assets/
            try {
                InputStream in = context.getAssets().open("ffmpeg/"+assetName);
                FileOutputStream out = new FileOutputStream(targetFile);

                byte[] buffer = new byte[4096];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                }
                out.flush();

                // 3. CRITICAL: Give the binary Linux execution permissions
                targetFile.setExecutable(true, true);

            } catch (Exception e) {
                Log.e(TAG, "Error extracting ffmpeg asset", e);
                return null; // Failed to extract asset
            }
        }

        // 4. Returns the true system path (e.g., /data/user/0/your.packagename/files/ffmpeg)
        return targetFile.getAbsolutePath();
    }
}
