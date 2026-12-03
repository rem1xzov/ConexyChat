# Android-обёртка ConexyChat (WebView)

Нативное приложение-клиент: весь UI — веб-клиент ConexyChat, загруженный в `WebView`.
Сборка: Gradle 8.11.1 + AGP 8.7.2, JDK 17, compileSdk 36, minSdk 24.

## Сборка APK

```powershell
cd android
$env:JAVA_HOME = "C:\Program Files\Java\jdk-17"   # или любой JDK 17
.\gradlew.bat assembleDebug
```

Готовый файл: `android/app/build/outputs/apk/debug/app-debug.apk`.

## Адрес сервера

По умолчанию `http://10.0.2.2:8080/` — это `localhost` хост-машины из эмулятора Android.
На реальном телефоне откройте экран «Нет связи с сервером» → введите адрес своего сервера
(например `http://192.168.1.10:8080/`) → «Подключиться». Адрес сохраняется в SharedPreferences.

Разрешение `usesCleartextTraffic` включено, чтобы работал `http://` в локальной сети.
Для публичного сервера используйте `https://` и уберите этот флаг.

## Структура

- `app/src/main/java/com/conexychat/app/MainActivity.java` — WebView, валидация URL, экран офлайна
- `app/src/main/res/layout/activity_main.xml` — WebView + экран настройки сервера
- `app/src/main/res/values/` — строки, цвета, тема (тёмная, в тон веб-клиенту)
