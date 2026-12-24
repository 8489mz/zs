package com.zsystems.pos;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.ServiceWorkerController;
import android.webkit.ValueCallback;
import android.webkit.WebBackForwardList;
import android.webkit.WebChromeClient;
import android.webkit.WebHistoryItem;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public class MainActivity extends AppCompatActivity {
    private static final int PERMISSION_REQ_CODE = 1001;
    private static final int FILE_CHOOSER_REQ_CODE = 1002;

    private WebView webView;
    private VanPrinterBridge printerBridge;
    private ValueCallback<Uri[]> uploadMessage;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private String allowedVanRepHost;
    private String vanRepEntryUrl;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        if (getWindow() != null) {
            getWindow().setStatusBarColor(Color.parseColor("#170e5e"));
        }

        String baseUrl = BuildConfig.VAN_REP_BASE_URL != null
                ? BuildConfig.VAN_REP_BASE_URL.replaceAll("/+$", "")
                : "https://app.zsystemai.com";
        vanRepEntryUrl = baseUrl + "/van-sales?van-rep-shell=1";
        Uri parsedBase = Uri.parse(baseUrl);
        allowedVanRepHost = parsedBase.getHost() != null
                ? parsedBase.getHost().toLowerCase(Locale.US)
                : "app.zsystemai.com";

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#f8fafc"));
        setContentView(webView);

        // INV-VANREP-PRINTER-BRIDGE-1: native Bluetooth printer bridge +
        // unforgeable van-rep shell marker (window.VanPrinter).
        printerBridge = new VanPrinterBridge(
                this,
                webView,
                BuildConfig.VAN_REP_ONLY,
                this::loadEntryUrl
        );
        webView.addJavascriptInterface(printerBridge, "VanPrinter");

        requestAppPermissions();

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setGeolocationEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportMultipleWindows(false);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        updateOfflineCacheMode(isNetworkAvailable());
        registerNetworkMonitor();

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> request.grant(request.getResources()));
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                callback.invoke(origin, true, false);
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (uploadMessage != null) {
                    uploadMessage.onReceiveValue(null);
                }
                uploadMessage = filePathCallback;

                Intent intent = fileChooserParams.createIntent();
                try {
                    startActivityForResult(intent, FILE_CHOOSER_REQ_CODE);
                } catch (Exception e) {
                    uploadMessage = null;
                    return false;
                }
                return true;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                String url = uri.toString();

                // Always hand phone calls, WhatsApp receipt sharing, email and GPS maps to native apps.
                if (isExternalAppUri(uri, url)) {
                    openExternally(uri);
                    return true;
                }

                // INV-VANREP-SHELL-1: in the dedicated Van Rep flavor, keep the rep
                // hermetically inside /van-sales on the SaaS origin.
                if (BuildConfig.VAN_REP_ONLY) {
                    String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
                    if (host.equals(allowedVanRepHost)) {
                        if (!isAllowedVanRepPath(uri.getPath())) {
                            view.loadUrl(vanRepEntryUrl);
                            return true;
                        }
                        return false;
                    }
                    if ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme())) {
                        openExternally(uri);
                        return true;
                    }
                }
                return false;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                // NEVER disturb an already-loaded SPA when background API requests fail underground.
                // Only render the recovery card if the top-level document itself could not be served
                // from either network, Workbox Service Worker, or WebView HTTP cache.
                if (BuildConfig.VAN_REP_ONLY && request != null && request.isForMainFrame()) {
                    String failingUrl = request.getUrl() != null ? request.getUrl().toString() : "";
                    if (!failingUrl.startsWith("about:")) {
                        showOfflineRecoveryPage();
                    }
                }
            }
        });

        loadEntryUrl();
    }

    private void loadEntryUrl() {
        updateOfflineCacheMode(isNetworkAvailable());
        if (BuildConfig.VAN_REP_ONLY) {
            webView.loadUrl(vanRepEntryUrl);
        } else {
            webView.loadUrl("file:///android_asset/public/index.html");
        }
    }

    private void updateOfflineCacheMode(boolean online) {
        if (webView == null) return;
        int mode = online ? WebSettings.LOAD_DEFAULT : WebSettings.LOAD_CACHE_ELSE_NETWORK;
        webView.getSettings().setCacheMode(mode);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                ServiceWorkerController swController = ServiceWorkerController.getInstance();
                swController.getServiceWorkerWebSettings().setAllowContentAccess(true);
                swController.getServiceWorkerWebSettings().setAllowFileAccess(true);
                swController.getServiceWorkerWebSettings().setCacheMode(mode);
            } catch (Exception ignored) {
            }
        }
    }

    private boolean isNetworkAvailable() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            Network active = cm.getActiveNetwork();
            if (active == null) return false;
            NetworkCapabilities caps = cm.getNetworkCapabilities(active);
            return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        } catch (Exception e) {
            return true;
        }
    }

    private void registerNetworkMonitor() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(@NonNull Network network) {
                    runOnUiThread(() -> updateOfflineCacheMode(true));
                }

                @Override
                public void onLost(@NonNull Network network) {
                    runOnUiThread(() -> updateOfflineCacheMode(isNetworkAvailable()));
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {
        }
    }

    private boolean isExternalAppUri(Uri uri, String url) {
        if (url.startsWith("tel:") || url.startsWith("mailto:") || url.startsWith("whatsapp:") || url.startsWith("geo:")) {
            return true;
        }
        String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
        String path = uri.getPath() != null ? uri.getPath() : "";
        if ("wa.me".equals(host) || "api.whatsapp.com".equals(host) || "maps.google.com".equals(host)) {
            return true;
        }
        return ("www.google.com".equals(host) || "google.com".equals(host)) && path.startsWith("/maps");
    }

    private boolean isAllowedVanRepPath(String path) {
        if (path == null || path.isEmpty()) return false;
        return "/van-sales".equals(path) || path.startsWith("/van-sales/") || "/van".equals(path);
    }

    private void openExternally(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            startActivity(intent);
        } catch (Exception ignored) {
        }
    }

    private void showOfflineRecoveryPage() {
        String html = "<!doctype html><html lang='ar' dir='rtl'><head>"
                + "<meta charset='utf-8'/>"
                + "<meta name='viewport' content='width=device-width,initial-scale=1'/>"
                + "<style>"
                + "body{margin:0;min-height:100vh;background:#f8fafc;font-family:sans-serif;"
                + "display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;color:#0f172a;}"
                + ".card{max-width:380px;width:100%;background:#ffffff;border:1px solid #e2e8f0;"
                + "border-radius:16px;padding:28px 22px;text-align:center;box-shadow:0 4px 16px rgba(15,23,42,.06);}"
                + "h1{margin:0 0 10px;font-size:18px;font-weight:800;color:#170e5e;}"
                + "p{margin:0 0 20px;font-size:13.5px;line-height:1.7;color:#475569;}"
                + "button{width:100%;height:46px;border:none;border-radius:10px;background:#170e5e;"
                + "color:#ffffff;font-size:14.5px;font-weight:700;cursor:pointer;}"
                + "</style></head><body><div class='card'>"
                + "<h1>تطبيق مندوب الفان — غير متصل</h1>"
                + "<p>تعذر تحميل بوابة المندوب لعدم توفر اتصال بالإنترنت في أول تشغيل. "
                + "افتح التطبيق مرة واحدة أثناء الاتصال لتحميل بيانات الرحلة والتخزين المحلي، "
                + "وبعدها يمكنك البيع والطباعة بالبلوتوث بالكامل بدون إنترنت.</p>"
                + "<button type='button' onclick='window.VanPrinter && window.VanPrinter.retryLoad()'>إعادة المحاولة</button>"
                + "</div></body></html>";
        webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    private void requestAppPermissions() {
        List<String> perms = new ArrayList<>();
        perms.add(Manifest.permission.CAMERA);
        perms.add(Manifest.permission.ACCESS_FINE_LOCATION);
        perms.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // INV-VANREP-PRINTER-BRIDGE-1: Android 12+ runtime Bluetooth permissions.
            perms.add(Manifest.permission.BLUETOOTH_CONNECT);
            perms.add(Manifest.permission.BLUETOOTH_SCAN);
        }

        List<String> missing = new ArrayList<>();
        for (String perm : perms) {
            if (ContextCompat.checkSelfPermission(this, perm) != PackageManager.PERMISSION_GRANTED) {
                missing.add(perm);
            }
        }

        if (!missing.isEmpty()) {
            ActivityCompat.requestPermissions(this, missing.toArray(new String[0]), PERMISSION_REQ_CODE);
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        try {
            CookieManager.getInstance().flush();
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onDestroy() {
        if (connectivityManager != null && networkCallback != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
        }
        if (printerBridge != null) {
            printerBridge.cleanup();
        }
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_CHOOSER_REQ_CODE) {
            if (uploadMessage == null) return;
            uploadMessage.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            uploadMessage = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null) {
            // INV-VAN-REP-DEVICE-GUARDS: in-app back first (close modal,
            // then previous tab). Only when the page reports unhandled
            // may the shell step back in WebView history, and at the
            // root it minimizes instead of exiting to the home screen.
            webView.evaluateJavascript(
                "(function(){ try { return window.__zsVanBack ? String(!!window.__zsVanBack()) : 'false'; } catch(e) { return 'false'; } })()",
                value -> {
                    if ("\"true\"".equals(value)) return;
                    if (webView.canGoBack()) {
                        if (BuildConfig.VAN_REP_ONLY) {
                            WebBackForwardList list = webView.copyBackForwardList();
                            int prevIndex = list.getCurrentIndex() - 1;
                            if (prevIndex >= 0) {
                                WebHistoryItem prevItem = list.getItemAtIndex(prevIndex);
                                String prevUrl = prevItem != null ? prevItem.getUrl() : null;
                                if (prevUrl != null && !prevUrl.startsWith("about:")) {
                                    Uri prevUri = Uri.parse(prevUrl);
                                    String host = prevUri.getHost() != null ? prevUri.getHost().toLowerCase(Locale.US) : "";
                                    if (host.equals(allowedVanRepHost) && isAllowedVanRepPath(prevUri.getPath())) {
                                        webView.goBack();
                                        return;
                                    }
                                }
                            }
                        } else {
                            webView.goBack();
                            return;
                        }
                    }
                    moveTaskToBack(true);
                }
            );
            return;
        }
        moveTaskToBack(true);
    }
}
