package com.conexychat.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Log;
import android.view.View;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Автообновление APK через GitHub Releases (публичный репозиторий).
 *
 * Логика:
 *  - при старте приложения (и по кнопке «Проверить обновления») в фоновом потоке
 *    запрашивается последний релиз GitHub;
 *  - если версия релиза новее установленной — показывается диалог
 *    «Доступно обновление X» с кнопками «Обновить» / «Позже»;
 *  - по «Обновить» APK скачивается в getExternalFilesDir("updates") с прогрессом
 *    в диалоге, проверяется sha256 (поле digest релиза) и передаётся системному
 *    установщику через FileProvider;
 *  - если установка из неизвестных источников запрещена — открываем настройки
 *    своего пакета и после возврата повторяем установку.
 *
 * Автопроверка выполняется не чаще раза в 6 часов (SharedPreferences),
 * по кнопке — всегда. Сторонних библиотек нет: только HttpURLConnection и org.json.
 */
public class UpdateManager {

    private static final String TAG = "ConexyChat";

    /** Публичный API последнего релиза. */
    private static final String API_URL = "https://api.github.com/repos/rem1xzov/ConexyChat/releases/latest";
    /** Интервал автоматической проверки: 6 часов. */
    private static final long CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L;
    /** Таймауты сети, чтобы проверка не висела бесконечно. */
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 20000;
    /** GitHub отдаёт 403/429 при превышении лимита запросов — показываем понятный текст. */
    private static final int HTTP_FORBIDDEN = 403;
    private static final int HTTP_TOO_MANY_REQUESTS = 429;

    private static final String PREFS = "conexychat_updates";
    private static final String KEY_LAST_CHECK = "last_check_ms";
    private static final String KEY_SKIPPED_VERSION = "skipped_version";

    private final Activity activity;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    /** Защита от параллельных проверок/скачиваний. */
    private final AtomicBoolean busy = new AtomicBoolean(false);

    /** Диалог скачивания и его виджеты (нужны для обновления прогресса). */
    private AlertDialog progressDialog;
    private ProgressBar progressBar;
    private TextView progressText;
    /** Версия, которая сейчас скачивается (для текста прогресса). */
    private String downloadingVersion = "";

    /** Ожидающая установка: файл уже скачан, ждём разрешения из настроек. */
    private File pendingApk;

    public UpdateManager(Activity activity) {
        this.activity = activity;
    }

    // ------------------------------------------------------------------
    // Проверка обновлений
    // ------------------------------------------------------------------

    /**
     * Проверка при старте приложения: не чаще раза в 6 часов.
     * Ошибки сети на старте не показываем — это не действие пользователя.
     */
    public void checkOnStart() {
        if (isCheckedRecently()) {
            Log.i(TAG, "обновления: недавно проверяли, пропускаем");
            return;
        }
        check(false);
    }

    /**
     * Проверка по кнопке: всегда, с сообщениями об ошибках и об отсутствии обновлений.
     */
    public void checkManually() {
        check(true);
    }

    private void check(final boolean manual) {
        if (!busy.compareAndSet(false, true)) {
            if (manual) toast(R.string.update_check_in_progress);
            return;
        }
        if (manual) toast(R.string.update_checking);

        executor.execute(() -> {
            try {
                String json = httpGet(API_URL);
                final Release release = parseLatest(json, currentVersionName());
                markChecked();
                ui.post(() -> {
                    busy.set(false);
                    if (release == null) {
                        if (manual) toast(R.string.update_none);
                        return;
                    }
                    // Автопроверку не навязываем: если пользователь уже нажал «Позже»
                    // для этой версии — молчим до следующего ручного запроса.
                    if (!manual && release.version.equals(skippedVersion())) {
                        Log.i(TAG, "обновления: версия " + release.version + " отложена пользователем");
                        return;
                    }
                    showUpdateDialog(release);
                });
            } catch (final Exception e) {
                Log.w(TAG, "обновления: проверка не удалась", e);
                ui.post(() -> {
                    busy.set(false);
                    if (manual) {
                        toast(activity.getString(R.string.update_check_failed, describeError(e)));
                    }
                });
            }
        });
    }

    /** Диалог «Доступно обновление X». */
    private void showUpdateDialog(final Release release) {
        if (activity.isFinishing() || isDestroyed()) return;
        String title = activity.getString(R.string.update_available_title, release.version);
        String message = activity.getString(R.string.update_available_text, release.version, currentVersionName());
        if (!TextUtils.isEmpty(release.notes)) {
            message = message + "\n\n" + release.notes;
        }
        new AlertDialog.Builder(activity)
                .setTitle(title)
                .setMessage(message)
                .setPositiveButton(R.string.update_now, (d, w) -> download(release))
                .setNegativeButton(R.string.update_later, (d, w) -> {
                    // Запоминаем отказ: автопроверка не будет спрашивать про эту версию.
                    setSkippedVersion(release.version);
                    d.dismiss();
                })
                .setCancelable(true)
                .show();
    }

    // ------------------------------------------------------------------
    // Скачивание APK
    // ------------------------------------------------------------------

    private void download(final Release release) {
        if (TextUtils.isEmpty(release.apkUrl)) {
            toast(R.string.update_error_no_apk);
            return;
        }
        if (!busy.compareAndSet(false, true)) {
            toast(R.string.update_check_in_progress);
            return;
        }
        final File target = apkFile(release.version);
        showProgressDialog(release.version);

        executor.execute(() -> {
            try {
                downloadApk(release.apkUrl, target, release.sha256, percent -> ui.post(() -> setProgress(percent)));
                ui.post(() -> {
                    busy.set(false);
                    dismissProgressDialog();
                    install(target);
                });
            } catch (final Exception e) {
                Log.w(TAG, "обновления: скачивание не удалось", e);
                // Битый файл не оставляем: иначе следующая попытка может его переиспользовать.
                if (target.exists() && !target.delete()) {
                    Log.w(TAG, "обновления: не удалось удалить " + target);
                }
                ui.post(() -> {
                    busy.set(false);
                    dismissProgressDialog();
                    toast(activity.getString(R.string.update_download_failed, describeError(e)));
                });
            }
        });
    }

    private void showProgressDialog(String version) {
        if (activity.isFinishing() || isDestroyed()) return;
        downloadingVersion = version == null ? "" : version;
        progressBar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgress(0);
        progressText = new TextView(activity);
        progressText.setText(activity.getString(R.string.update_downloading, downloadingVersion, 0));

        int pad = (int) (16 * activity.getResources().getDisplayMetrics().density);
        android.widget.LinearLayout box = new android.widget.LinearLayout(activity);
        box.setOrientation(android.widget.LinearLayout.VERTICAL);
        box.setPadding(pad, pad, pad, pad);
        box.addView(progressBar, new android.widget.LinearLayout.LayoutParams(
                android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                android.widget.LinearLayout.LayoutParams.WRAP_CONTENT));
        box.addView(progressText, new android.widget.LinearLayout.LayoutParams(
                android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                android.widget.LinearLayout.LayoutParams.WRAP_CONTENT));

        progressDialog = new AlertDialog.Builder(activity)
                .setTitle(R.string.update_download_title)
                .setView(box)
                .setCancelable(false)
                .setNegativeButton(R.string.update_cancel, (d, w) -> d.dismiss())
                .create();
        progressDialog.show();
    }

    private void setProgress(int percent) {
        if (progressBar != null) progressBar.setProgress(percent);
        if (progressText != null) {
            progressText.setText(activity.getString(R.string.update_downloading, downloadingVersion, percent));
        }
    }

    private void dismissProgressDialog() {
        if (progressDialog != null) {
            try {
                progressDialog.dismiss();
            } catch (Exception e) {
                Log.w(TAG, "обновления: не удалось закрыть диалог прогресса", e);
            }
            progressDialog = null;
        }
        progressBar = null;
        progressText = null;
    }

    // ------------------------------------------------------------------
    // Установка APK
    // ------------------------------------------------------------------

    /**
     * Запуск системного установщика. Если установка из неизвестных источников
     * запрещена — открываем настройки и повторяем установку после возврата.
     */
    private void install(File apk) {
        if (apk == null || !apk.exists() || apk.length() == 0) {
            toast(R.string.update_error_no_apk);
            return;
        }
        if (!canInstallPackages()) {
            pendingApk = apk;
            toast(R.string.update_need_permission);
            openUnknownSourcesSettings();
            return;
        }
        pendingApk = null;
        try {
            Uri uri = FileProvider.getUriForFile(activity, authority(), apk);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(intent);
            Log.i(TAG, "обновления: передан установщику " + apk.getName());
        } catch (Exception e) {
            Log.e(TAG, "обновления: не удалось запустить установщик", e);
            toast(activity.getString(R.string.update_install_failed, describeError(e)));
        }
    }

    /**
     * Вызывать из MainActivity.onResume(): после возврата из настроек
     * повторяем установку, если файл уже скачан.
     */
    public void onResume() {
        if (pendingApk == null) return;
        if (!canInstallPackages()) {
            Log.i(TAG, "обновления: разрешение на установку всё ещё не выдано");
            return;
        }
        File apk = pendingApk;
        pendingApk = null;
        install(apk);
    }

    /** Разрешена ли установка APK из неизвестных источников (API 26+). */
    private boolean canInstallPackages() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        try {
            return activity.getPackageManager().canRequestPackageInstalls();
        } catch (Exception e) {
            Log.w(TAG, "обновления: не удалось проверить разрешение на установку", e);
            return false;
        }
    }

    private void openUnknownSourcesSettings() {
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
            intent.setData(Uri.parse("package:" + activity.getPackageName()));
            activity.startActivity(intent);
        } catch (Exception e) {
            Log.w(TAG, "обновления: нет экрана настроек, открываем общий список", e);
            try {
                activity.startActivity(new Intent(Settings.ACTION_SECURITY_SETTINGS));
            } catch (Exception e2) {
                Log.e(TAG, "обновления: настройки безопасности недоступны", e2);
                toast(R.string.update_error_settings);
            }
        }
    }

    // ------------------------------------------------------------------
    // Сеть и разбор ответа GitHub
    // ------------------------------------------------------------------

    /** Простой GET с таймаутами; тело читаем целиком (ответ API небольшой). */
    private static String httpGet(String url) throws IOException {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Accept", "application/vnd.github+json");
            conn.setRequestProperty("User-Agent", "ConexyChat-Android");
            int code = conn.getResponseCode();
            if (code == HTTP_FORBIDDEN || code == HTTP_TOO_MANY_REQUESTS) {
                throw new IOException("HTTP " + code + " (лимит запросов GitHub)");
            }
            if (code != HttpURLConnection.HTTP_OK) {
                throw new IOException("HTTP " + code);
            }
            try (InputStream in = conn.getInputStream()) {
                return readAll(in);
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int read;
        while ((read = in.read(buf)) != -1) {
            out.write(buf, 0, read);
        }
        return out.toString("UTF-8");
    }

    /**
     * Разбор ответа /releases/latest. Возвращает null, если обновления нет
     * (версия не новее текущей или в релизе нет APK).
     */
    static Release parseLatest(String json, String currentVersion) {
        if (TextUtils.isEmpty(json)) return null;
        try {
            JSONObject root = new JSONObject(json);
            String tag = root.optString("tag_name", "");
            String version = normalizeVersion(tag);
            if (TextUtils.isEmpty(version)) return null;
            if (compareVersions(version, normalizeVersion(currentVersion)) <= 0) return null;

            String apkUrl = null;
            String sha256 = null;
            JSONArray assets = root.optJSONArray("assets");
            if (assets != null) {
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject asset = assets.optJSONObject(i);
                    if (asset == null) continue;
                    String name = asset.optString("name", "");
                    if (!name.toLowerCase(Locale.US).endsWith(".apk")) continue;
                    apkUrl = asset.optString("browser_download_url", null);
                    sha256 = parseDigest(asset.optString("digest", ""));
                    break;
                }
            }
            if (TextUtils.isEmpty(apkUrl)) return null;

            String notes = root.optString("body", "");
            if (notes.length() > 600) notes = notes.substring(0, 600) + "…";
            return new Release(version, apkUrl, sha256, notes.trim());
        } catch (Exception e) {
            Log.w(TAG, "обновления: не удалось разобрать ответ GitHub", e);
            return null;
        }
    }

    /** digest вида "sha256:<hex>" -> hex в нижнем регистре (или null). */
    private static String parseDigest(String digest) {
        if (TextUtils.isEmpty(digest)) return null;
        String value = digest.trim();
        int colon = value.indexOf(':');
        if (colon >= 0) {
            String algo = value.substring(0, colon).trim();
            if (!"sha256".equalsIgnoreCase(algo)) return null;
            value = value.substring(colon + 1).trim();
        }
        return value.isEmpty() ? null : value.toLowerCase(Locale.US);
    }

    /** "v1.0.2" / "1.0.2-beta" -> "1.0.2". */
    static String normalizeVersion(String raw) {
        if (raw == null) return "";
        String value = raw.trim();
        if (value.startsWith("v") || value.startsWith("V")) value = value.substring(1);
        int dash = value.indexOf('-');
        if (dash > 0) value = value.substring(0, dash);
        return value.trim();
    }

    /** Сравнение версий по числовым частям: >0 — a новее b. */
    static int compareVersions(String a, String b) {
        String[] left = normalizeVersion(a).split("\\.");
        String[] right = normalizeVersion(b).split("\\.");
        int count = Math.max(left.length, right.length);
        for (int i = 0; i < count; i++) {
            int l = i < left.length ? toInt(left[i]) : 0;
            int r = i < right.length ? toInt(right[i]) : 0;
            if (l != r) return l > r ? 1 : -1;
        }
        return 0;
    }

    private static int toInt(String value) {
        try {
            return Integer.parseInt(value.trim());
        } catch (Exception e) {
            return 0;
        }
    }

    // ------------------------------------------------------------------
    // Скачивание файла с проверкой sha256
    // ------------------------------------------------------------------

    interface Progress {
        void onProgress(int percent);
    }

    /**
     * Скачивает APK в target. Если expectedSha256 задан — сверяет хеш и при
     * несовпадении бросает IOException (файл считается битым).
     */
    static void downloadApk(String url, File target, String expectedSha256, Progress progress) throws IOException {
        File dir = target.getParentFile();
        if (dir != null && !dir.exists() && !dir.mkdirs()) {
            throw new IOException("не удалось создать папку " + dir);
        }
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "ConexyChat-Android");
            int code = conn.getResponseCode();
            if (code != HttpURLConnection.HTTP_OK) {
                throw new IOException("HTTP " + code);
            }
            long total = conn.getContentLengthLong();
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(target)) {
                byte[] buf = new byte[16384];
                long done = 0;
                int read;
                int lastPercent = -1;
                while ((read = in.read(buf)) != -1) {
                    out.write(buf, 0, read);
                    digest.update(buf, 0, read);
                    done += read;
                    if (total > 0 && progress != null) {
                        int percent = (int) (done * 100 / total);
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            progress.onProgress(percent);
                        }
                    }
                }
                out.flush();
            }
            if (expectedSha256 != null) {
                String actual = toHex(digest.digest());
                if (!expectedSha256.equalsIgnoreCase(actual)) {
                    throw new IOException("контрольная сумма не совпала");
                }
            }
            if (progress != null) progress.onProgress(100);
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IOException("SHA-256 недоступен", e);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b));
        }
        return sb.toString();
    }

    // ------------------------------------------------------------------
    // Вспомогательное
    // ------------------------------------------------------------------

    /** Папка для скачанных APK: getExternalFilesDir("updates"). */
    private File apkFile(String version) {
        File dir = activity.getExternalFilesDir("updates");
        if (dir == null) {
            // Внешнее хранилище недоступно — используем внутреннее, FileProvider
            // отдаёт и его (см. file_paths.xml: files-path).
            dir = new File(activity.getFilesDir(), "updates");
        }
        if (!dir.exists() && !dir.mkdirs()) {
            Log.w(TAG, "обновления: не удалось создать папку " + dir);
        }
        String safe = TextUtils.isEmpty(version) ? "latest" : version.replaceAll("[^0-9A-Za-z._-]", "_");
        return new File(dir, "ConexyChat-" + safe + ".apk");
    }

    private String authority() {
        return activity.getPackageName() + ".fileprovider";
    }

    /** Версия установленного приложения (versionName), с фолбэком на versionCode. */
    private String currentVersionName() {
        try {
            PackageManager pm = activity.getPackageManager();
            PackageInfo info = pm.getPackageInfo(activity.getPackageName(), 0);
            if (info.versionName != null && !info.versionName.isEmpty()) return info.versionName;
            return String.valueOf(info.versionCode);
        } catch (Exception e) {
            Log.w(TAG, "обновления: не удалось получить версию приложения", e);
            return "0";
        }
    }

    private boolean isDestroyed() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN_MR1 && activity.isDestroyed();
    }

    private SharedPreferences prefs() {
        return activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private boolean isCheckedRecently() {
        long last = prefs().getLong(KEY_LAST_CHECK, 0L);
        return last > 0 && System.currentTimeMillis() - last < CHECK_INTERVAL_MS;
    }

    private void markChecked() {
        prefs().edit().putLong(KEY_LAST_CHECK, System.currentTimeMillis()).apply();
    }

    private String skippedVersion() {
        return prefs().getString(KEY_SKIPPED_VERSION, "");
    }

    private void setSkippedVersion(String version) {
        prefs().edit().putString(KEY_SKIPPED_VERSION, version == null ? "" : version).apply();
    }

    /** Понятный текст ошибки вместо стектрейса. */
    private String describeError(Exception e) {
        if (e == null) return activity.getString(R.string.update_error_unknown);
        String message = e.getMessage();
        if (TextUtils.isEmpty(message)) return e.getClass().getSimpleName();
        return message;
    }

    private void toast(int resId) {
        toast(activity.getString(resId));
    }

    private void toast(String text) {
        if (activity.isFinishing() || isDestroyed()) return;
        Toast.makeText(activity, text, Toast.LENGTH_LONG).show();
    }

    /** Освобождение ресурсов: вызывать из MainActivity.onDestroy(). */
    public void destroy() {
        dismissProgressDialog();
        executor.shutdownNow();
    }

    /** Данные о найденном релизе. */
    static final class Release {
        final String version;
        final String apkUrl;
        final String sha256;
        final String notes;

        Release(String version, String apkUrl, String sha256, String notes) {
            this.version = version;
            this.apkUrl = apkUrl;
            this.sha256 = sha256;
            this.notes = notes;
        }
    }
}
