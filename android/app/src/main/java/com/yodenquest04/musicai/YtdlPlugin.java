package com.yodenquest04.musicai;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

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

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    @PluginMethod
    public void getInfo(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("Missing 'url' parameter", "INVALID_URL");
            return;
        }

        executor.execute(() -> {
            try {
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

                mainHandler.post(() -> call.resolve(result));
            } catch (Exception e) {
                mainHandler.post(() -> {
                    String msg = e.getMessage() != null ? e.getMessage() : "Unknown error";
                    String code = msg.contains("urlopen error") || msg.contains("Network") ? "NETWORK_ERROR" : "EXTRACTION_ERROR";
                    call.reject(msg, code, e);
                });
            }
        });
    }

    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("Missing 'url' parameter", "INVALID_URL");
            return;
        }

        Boolean audioOnlyBox = call.getBoolean("audioOnly");
        boolean audioOnly = audioOnlyBox != null && audioOnlyBox;

        Object qualityObj = call.getData().opt("quality");
        Object quality = qualityObj != null ? qualityObj : "best";

        String downloadId = UUID.randomUUID().toString();

        executor.execute(() -> {
            try {
                Python py = Python.getInstance();
                PyObject helper = py.getModule("ytdlp_helper");

                Object progressCallback = new Object() {
                    public void call(PyObject progressDict) {
                        JSObject progressObj = new JSObject();
                        progressObj.put("downloadId", downloadId);
                        progressObj.put("status", progressDict.get("status").toString());
                        progressObj.put("progress", progressDict.get("progress").toDouble());
                        progressObj.put("downloadedBytes", progressDict.get("downloadedBytes").toLong());
                        progressObj.put("totalBytes", progressDict.get("totalBytes").toLong());
                        progressObj.put("speed", progressDict.get("speed").toString());
                        progressObj.put("eta", progressDict.get("eta").toString());

                        notifyListeners("ytdlpProgress", progressObj);
                    }
                };

                File filesDir = getContext().getFilesDir();
                PyObject resultObj = helper.callAttr("download_media", url, filesDir.getAbsolutePath(), audioOnly, quality, downloadId, progressCallback);

                String filePath = resultObj.get("filePath").toString();
                String title = resultObj.get("title").toString();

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
                mainHandler.post(() -> {
                    String msg = e.getMessage() != null ? e.getMessage() : "Unknown error";
                    if (msg.contains("ABORTED")) {
                        call.reject("Download aborted", "ABORTED");
                    } else if (msg.contains("urlopen error") || msg.contains("Network")) {
                        call.reject(msg, "NETWORK_ERROR", e);
                    } else {
                        call.reject(msg, "EXTRACTION_ERROR", e);
                    }
                });
            }
        });
    }

    @PluginMethod
    public void abort(PluginCall call) {
        String downloadId = call.getString("downloadId");
        if (downloadId != null && !downloadId.isEmpty()) {
            executor.execute(() -> {
                try {
                    Python py = Python.getInstance();
                    PyObject helper = py.getModule("ytdlp_helper");
                    helper.callAttr("cancel_download", downloadId);
                } catch (Exception ignored) {}
            });
        }
        // Errorless like free() in C
        call.resolve();
    }
}
