package com.yodenquest04.musicai;

import android.net.Uri;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.chaquo.python.PyObject;
import com.chaquo.python.Python;

import java.io.File;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "Ytdl")
public class YtdlPlugin extends Plugin {

    private static final String TAG = "YtdlPlugin";

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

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
                
                JSObject result = new JSObject();
                result.put("id", info.get("id"));
                result.put("title", info.get("title"));
                result.put("duration", info.get("duration"));
                result.put("thumbnail", info.get("thumbnail"));
                result.put("uploader", info.get("uploader"));
                result.put("formats", info.get("formats").asList());

                Log.d(TAG, "getInfo: Successfully retrieved info for title: " + info.get("title"));
                mainHandler.post(() -> call.resolve(result));
            } catch (Exception e) {
                Log.e(TAG, "getInfo: Error executing get_info", e);
                mainHandler.post(() -> {
                    String msg = e.getMessage() != null ? e.getMessage() : "Unknown error";
                    String code;
                    if (msg.contains("urlopen error") || msg.contains("Network")) {
                        code = "NETWORK_ERROR";
                    } else if (msg.contains("Unsupported URL") || msg.contains("is not a valid URL")) {
                        code = "INVALID_URL";
                    } else {
                        code = "OTHER_ERROR";
                    }
                    JSObject errData = new JSObject();
                    errData.put("details", msg);
                    call.reject(msg, code, null, errData);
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

        Log.d(TAG, "download options -> audioOnly: " + audioOnly + ", quality: " + quality + ", strategy: " + qualitySelectionStrategy + ", downloadId: " + downloadId);

        executor.execute(() -> {
            try {
                Python py = Python.getInstance();
                PyObject helper = py.getModule("ytdlp_helper");

                Object progressCallback = new Object() {
                    public void call(PyObject progressDict) {
                        try {
                            JSObject progressObj = new JSObject();
                            progressObj.put("downloadId", downloadId);
                            progressObj.put("status", progressDict.get("status").toString());
                            progressObj.put("progress", progressDict.get("progress").toDouble());
                            progressObj.put("downloadedBytes", progressDict.get("downloadedBytes").toLong());
                            progressObj.put("totalBytes", progressDict.get("totalBytes").toLong());
                            progressObj.put("speed", progressDict.get("speed").toString());
                            progressObj.put("eta", progressDict.get("eta").toString());

                            notifyListeners("ytdlpProgress", progressObj);
                        } catch (Exception ex) {
                            Log.e(TAG, "Error in progress callback", ex);
                        }
                    }
                };

                // Public shared Downloads directory
                File downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (!downloadsDir.exists()) {
                    downloadsDir.mkdirs();
                }
                String outputDir = downloadsDir.getAbsolutePath();
                Log.d(TAG, "Download output directory: " + outputDir);

                PyObject resultObj = helper.callAttr("download_media", url, outputDir, audioOnly, quality, qualitySelectionStrategy, downloadId, progressCallback);

                PyObject filePathObj = resultObj.get("filePath");
                String filePath = filePathObj != null ? filePathObj.toString() : "";

                PyObject titleObj = resultObj.get("title");
                String title = (titleObj != null && !titleObj.toString().equals("None")) ? titleObj.toString() : "Unknown";

                Log.d(TAG, "Download finished successfully. Title: " + title + ", Path: " + filePath);

                File file = new File(filePath);
                Uri fileUri = Uri.fromFile(file);
                String webPath = fileUri.toString();

                JSObject res = new JSObject();
                res.put("filePath", filePath);
                res.put("webPath", webPath);
                res.put("title", title);
                res.put("downloadId", downloadId);

                mainHandler.post(() -> call.resolve(res));
            } catch (Exception e) {
                Log.e(TAG, "download: Error executing download_media", e);
                mainHandler.post(() -> {
                    String msg = e.getMessage() != null ? e.getMessage() : "Unknown error";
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
                    JSObject errData = new JSObject();
                    errData.put("details", msg);
                    call.reject(msg, code, null, errData);
                });
            }
        });
    }

    @PluginMethod
    public void abort(PluginCall call) {
        String downloadId = call.getString("downloadId");
        Log.d(TAG, "abort called for downloadId: " + downloadId);
        if (downloadId != null && !downloadId.isEmpty()) {
            executor.execute(() -> {
                try {
                    Python py = Python.getInstance();
                    PyObject helper = py.getModule("ytdlp_helper");
                    helper.callAttr("cancel_download", downloadId);
                    Log.d(TAG, "Successfully invoked cancel_download for: " + downloadId);
                } catch (Exception e) {
                    Log.e(TAG, "Error aborting download", e);
                }
            });
        }
        call.resolve();
    }
}
