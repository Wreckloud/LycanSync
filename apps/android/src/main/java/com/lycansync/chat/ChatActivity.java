package com.lycansync.chat;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.AssetManager;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.widget.FrameLayout;
import android.window.OnBackInvokedDispatcher;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.IOException;
import java.util.Collections;

/**
 * Android 群聊入口。仅向随包页面开放登录与语音操作。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
public final class ChatActivity extends Activity {
    private WebView chat;
    private VoiceBridge voice;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        chat = new WebView(this);
        WebSettings settings = chat.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        CookieManager.getInstance().setAcceptCookie(false);
        ChatOrigin origin = ChatOrigin.forPackage(getPackageName());
        chat.setWebViewClient(new ChatClient(getAssets(), origin));
        chat.addJavascriptInterface(new ChatSession(this), "lycanSession");
        if (origin == ChatOrigin.PREVIEW) chat.addJavascriptInterface(new QqBrowser(), "lycanQq");
        voice = new VoiceBridge(this, chat);
        chat.addJavascriptInterface(voice, "lycanVoice");
        FrameLayout root = new FrameLayout(this);
        root.addView(chat);
        // Android 15 强制边到边显示。输入法出现时只保留一次底部间距。
        if (Build.VERSION.SDK_INT >= 35) {
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                        | WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::returnOrBackground);
        }
        setContentView(root);
        chat.loadUrl(origin.home);
    }

    public final class QqBrowser {
        @JavascriptInterface
        public boolean open(String request) {
            String url = ChatOrigin.PREVIEW.qqAuthorization(request);
            if (url == null) return false;
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                return true;
            } catch (ActivityNotFoundException | SecurityException unavailable) {
                return false;
            }
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (!Intent.ACTION_VIEW.equals(intent.getAction())) return;
        // 只通知还在等待的页面。冷启动已丢失一次性校验值，不能用外部链接恢复授权。
        String request = ChatOrigin.forPackage(getPackageName()).qqReturn(intent.getDataString());
        if (request != null) {
            chat.evaluateJavascript("window.dispatchEvent(new CustomEvent('lycan:qq-return',{detail:'"
                    + request + "'}))", null);
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        returnOrBackground();
    }

    private void returnOrBackground() {
        chat.evaluateJavascript("window.dispatchEvent(new Event('lycan:android-back', { cancelable: true }))",
                unhandled -> {
                    if ("true".equals(unhandled) && !isDestroyed() && hasWindowFocus()) moveTaskToBack(true);
                });
    }

    @Override
    protected void onPause() {
        chat.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        chat.onResume();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        voice.permissionResult(requestCode, grantResults.length > 0);
    }

    @Override
    protected void onDestroy() {
        voice.close();
        chat.stopLoading();
        chat.removeJavascriptInterface("lycanVoice");
        chat.removeJavascriptInterface("lycanSession");
        chat.removeJavascriptInterface("lycanQq");
        ((FrameLayout) chat.getParent()).removeView(chat);
        chat.destroy();
        super.onDestroy();
    }

    private static final class ChatClient extends WebViewClient {
        private static final String POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                + "connect-src 'self' blob:; img-src 'self' blob: data:; media-src 'self' blob:; "
                + "worker-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'none'";
        private final AssetManager assets;
        private final ChatOrigin origin;

        ChatClient(AssetManager assets, ChatOrigin origin) {
            this.assets = assets;
            this.origin = origin;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            // 登录或消息里的外部链接不能替换本地页面。
            return true;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            String url = request.getUrl().toString();
            ChatOrigin.Source source = origin.source(url, request.getMethod(), request.isForMainFrame());
            if (source == ChatOrigin.Source.API) return null;
            if (source == ChatOrigin.Source.BLOCKED) {
                return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", null, null);
            }
            String name = request.isForMainFrame() ? "index.html" : request.getUrl().getPath().substring(1);
            String extension = MimeTypeMap.getFileExtensionFromUrl(name);
            String mime = extension.equals("js") ? "text/javascript" : MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
            try {
                return new WebResourceResponse(mime, null, 200, "OK",
                        Collections.singletonMap("Content-Security-Policy", POLICY), assets.open(name));
            } catch (IOException missing) {
                // 缺失资源不可回退到网络，否则接口服务可以替换应用脚本。
                return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, null);
            }
        }
    }
}
