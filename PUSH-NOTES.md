# Push в GitHub — что осталось

Коммит `eba4e55` (фикс DM, мобильный UI, PWA, Android APK) создан локально в `ConexyChat`,
но не отправлен: `git push origin main` возвращает
`remote: Invalid username or token. Password authentication is not supported for Git operations.`

Причина: в Windows Credential Manager сохранён недействительный креденшел для github.com,
а `gh auth setup-git` его не перебивает (helper остаётся `manager`).

Как отправить вручную:

```powershell
cd C:\Users\bkrav\Downloads\ConexyChat
git credential-manager erase   # ввести: protocol=https, host=github.com
git push origin main           # войти заново через браузер
```

После успешного push APK будет доступен по адресу
`https://github.com/rem1xzov/ConexyChat/blob/main/releases/ConexyChat-1.0.0-debug.apk`.
