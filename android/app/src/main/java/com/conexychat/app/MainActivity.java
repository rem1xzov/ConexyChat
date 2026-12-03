package com.conexychat.app;

import android.annotation.SuppressLint;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.Log;
import android.view.View;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import java.net.URI;
import java.net.URISyntaxException;

/**
 * Тонкая нативная обёртка: весь UI — веб-клиент ConexyChat в WebView.
 * Адрес сервера настраивается и сохраняется в SharedPreferences.
 *
 * Экран настройки адреса (@id/offline) показывается:
 *  - при первом запуске, когда адрес ещё не сохранён (на телефоне localhost
 *    указывает на сам телефон, сервера там нет — иначе пользователь видел
 *    бы просто чёрный WebView);
 *  - при ошибке загрузки главного документа (onReceivedError) или ответе
 *    с кодом ошибки (onReceivedHttpError);
 *  - по кнопке «Настроить адрес сервера».
 */
public class MainActivity extends AppCompatActivity {

    private static final String TAG = "ConexyChat";
    private static final String PREFS = "conexychat";
    private static final String KEY_URL = "server_url";
    /** Флаг «адрес уже настроен»: без него при первом запуске показываем экран настройки. */
    private static final String KEY_CONFIGURED = "server_url_configured";

    private WebView webView;
    private LinearLayout offline;
    private TextView offlineTitle;
    private TextView offlineText;
    private TextView errorDetail;
    private EditText serverInput;
    private String serverUrl;
    private SharedPreferences prefs;
    /** Автообновление APK через GitHub Releases. */
    private UpdateManager updateManager;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        webView = findViewById(R.id.webview);
        offline = findViewById(R.id.offline);
        offlineTitle = findViewById(R.id.offline_title);
        offlineText = findViewById(R.id.offline_text);
        errorDetail = findViewById(R.id.error_detail);
        serverInput = findViewById(R.id.server_input);
        Button connectBtn = findViewById(R.id.connect_btn);
        Button retryBtn = findViewById(R.id.retry_btn);
        Button settingsBtn = findViewById(R.id.settings_btn);
        Button updateBtn = findViewById(R.id.update_btn);

        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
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
        // Смешанный контент: страница по http, но ws/wss и картинки могут быть
        // с других локальных адресов — не блокируем их.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                Log.i(TAG, "onPageStarted: " + url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                Log.i(TAG, "onPageFinished: " + url);
                // Скрываем экран ошибки только если страница реально отрисована.
                if (view.getProgress() >= 100) {
                    offline.setVisibility(View.GONE);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                // Показываем экран «нет связи» только для главного документа.
                if (request == null || !request.isForMainFrame()) return;
                String description = error == null ? "unknown" : String.valueOf(error.getDescription());
                int code = error == null ? -1 : error.getErrorCode();
                Log.e(TAG, "onReceivedError: " + description + " (code=" + code + ") url=" + request.getUrl());
                showError(getString(R.string.offline_title), description);
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (request == null || !request.isForMainFrame()) return;
                int status = errorResponse == null ? -1 : errorResponse.getStatusCode();
                Log.e(TAG, "onReceivedHttpError: HTTP " + status + " url=" + request.getUrl());
                // 4xx/5xx на главном документе — сервер есть, но отдаёт ошибку.
                if (status >= 400) {
                    showError(getString(R.string.offline_title),
                            getString(R.string.http_error_detail, status));
                }
            }
        });

        connectBtn.setOnClickListener(v -> {
            String candidate = serverInput.getText().toString().trim();
            if (!isValidUrl(candidate)) {
                serverInput.setError(getString(R.string.server_url_hint));
                Log.w(TAG, "некорректный адрес сервера: " + candidate);
                return;
            }
            serverUrl = candidate;
            prefs.edit().putString(KEY_URL, serverUrl).putBoolean(KEY_CONFIGURED, true).apply();
            Log.i(TAG, "адрес сервера сохранён: " + serverUrl);
            load();
        });

        retryBtn.setOnClickListener(v -> load());

        // Кнопка «Настроить адрес сервера»: показываем форму, не перезагружая WebView.
        settingsBtn.setOnClickListener(v -> showSettings(false));

        // Автообновление: проверка по кнопке — всегда, при старте — не чаще раза в 6 часов.
        updateManager = new UpdateManager(this);
        if (updateBtn != null) {
            updateBtn.setOnClickListener(v -> updateManager.checkManually());
        }

        boolean configured = prefs.getBoolean(KEY_CONFIGURED, false);
        if (!configured) {
            // Первый запуск: адрес по умолчанию (10.0.2.2) на телефоне не работает,
            // поэтому сразу даём пользователю выбрать адрес сервера.
            Log.i(TAG, "первый запуск: показываем настройку адреса сервера");
            showSettings(true);
        } else {
            load();
        }

        // Проверку обновлений запускаем после отрисовки UI и не блокируем главный поток:
        // сама проверка идёт в фоновом потоке UpdateManager.
        if (webView != null) {
            webView.post(() -> {
                if (updateManager != null) updateManager.checkOnStart();
            });
        }
    }

    /** Экран настройки/ошибки вместо чёрного WebView. */
    private void showSettings(boolean firstRun) {
        offlineTitle.setText(firstRun ? R.string.first_run_title : R.string.offline_title);
        offlineText.setText(firstRun ? R.string.first_run_text : R.string.offline_text);
        errorDetail.setVisibility(View.GONE);
        serverInput.setText(serverUrl);
        offline.setVisibility(View.VISIBLE);
        serverInput.requestFocus();
    }

    /** Экран ошибки с понятным текстом и кнопкой настройки адреса. */
    private void showError(String title, String detail) {
        offlineTitle.setText(title);
        offlineText.setText(R.string.offline_text);
        if (TextUtils.isEmpty(detail)) {
            errorDetail.setVisibility(View.GONE);
        } else {
            errorDetail.setText(getString(R.string.error_detail, detail));
            errorDetail.setVisibility(View.VISIBLE);
        }
        serverInput.setText(serverUrl);
        offline.setVisibility(View.VISIBLE);
    }

    private void load() {
        offline.setVisibility(View.GONE);
        Log.i(TAG, "loadUrl: " + serverUrl);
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
        // Экран настройки открыт — «Назад» возвращает к чату, если он уже загружен.
        if (offline != null && offline.getVisibility() == View.VISIBLE
                && webView != null && webView.getUrl() != null) {
            offline.setVisibility(View.GONE);
            return;
        }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Возврат из настроек «Установка неизвестных приложений»: если APK уже
        // скачан и разрешение выдано — сразу запускаем установщик.
        if (updateManager != null) updateManager.onResume();
    }

    @Override
    protected void onDestroy() {
        if (updateManager != null) {
            updateManager.destroy();
            updateManager = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
