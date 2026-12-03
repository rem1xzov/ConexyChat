package com.conexychat.app;

import android.annotation.SuppressLint;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.text.TextUtils;
import android.view.View;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;

import androidx.appcompat.app.AppCompatActivity;

import java.net.URI;
import java.net.URISyntaxException;

/**
 * Тонкая нативная обёртка: весь UI — веб-клиент ConexyChat в WebView.
 * Адрес сервера настраивается и сохраняется в SharedPreferences.
 */
public class MainActivity extends AppCompatActivity {

    private static final String PREFS = "conexychat";
    private static final String KEY_URL = "server_url";

    private WebView webView;
    private LinearLayout offline;
    private EditText serverInput;
    private String serverUrl;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        webView = findViewById(R.id.webview);
        offline = findViewById(R.id.offline);
        serverInput = findViewById(R.id.server_input);
        Button connectBtn = findViewById(R.id.connect_btn);
        Button retryBtn = findViewById(R.id.retry_btn);

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        serverUrl = prefs.getString(KEY_URL, getString(R.string.server_url));
        serverInput.setText(serverUrl);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setLoadWithOverviewMode(false);
        settings.setUseWideViewPort(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                offline.setVisibility(View.GONE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                // Показываем экран «нет связи» только для главного документа.
                if (request != null && request.isForMainFrame()) {
                    offline.setVisibility(View.VISIBLE);
                }
            }
        });

        connectBtn.setOnClickListener(v -> {
            String candidate = serverInput.getText().toString().trim();
            if (!isValidUrl(candidate)) {
                serverInput.setError(getString(R.string.server_url_hint));
                return;
            }
            serverUrl = candidate;
            prefs.edit().putString(KEY_URL, serverUrl).apply();
            load();
        });

        retryBtn.setOnClickListener(v -> load());

        load();
    }

    private void load() {
        offline.setVisibility(View.GONE);
        webView.loadUrl(serverUrl);
    }

    /** Разрешаем только http(s) с хостом — никаких file:, javascript: и прочих схем. */
    private static boolean isValidUrl(String value) {
        if (TextUtils.isEmpty(value)) return false;
        try {
            URI uri = new URI(value);
            String scheme = uri.getScheme();
            if (scheme == null) return false;
            String lower = scheme.toLowerCase();
            if (!lower.equals("http") && !lower.equals("https")) return false;
            return uri.getHost() != null && !uri.getHost().isEmpty();
        } catch (URISyntaxException e) {
            return false;
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
