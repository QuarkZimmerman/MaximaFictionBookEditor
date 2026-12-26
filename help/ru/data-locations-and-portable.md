---
title: Расположение данных и портативный режим
summary: Где хранятся настройки, скрипты, словари, жанры, шаблоны и журналы ошибок в обычной и портативной версиях.
keywords:
  - расположение данных
  - папки пользователя
  - портативный режим
  - portable
  - settings json
  - папка логов
  - blank fb2
---

## Что это {#what-it-is}

Установленный Maxima Fiction Book Editor хранит настройки, ресурсы и логи ошибок в стандартных папках пользователя ОС, чтобы обновления не стирали данные. Портативная версия хранит всё — настройки, словари, жанры, скрипты, шаблон, список ИИ-сервисов и логи — в локальной папке `user` рядом с программой.

## Как использовать {#how-to-use-it}

1. Открывайте активные папки прямо из редактора: **Открыть папку скриптов / жанров / шаблона** (`Сервис -> Настройки... -> Другое`), **Открыть папку словарей** (`Настройки -> Вид`) и **Открыть папку логов** (`Справка -> О программе`).
2. В Windows для **портативного режима** распакуйте portable ZIP и запускайте `bin/mfbe.exe` — данные хранятся в `bin/user`.
3. Для Linux AppImage создайте рядом папку `<имя-файла.AppImage>.home` — данные сохраняются в `.../user`.
4. В macOS или распакованном Linux создайте папку `user` рядом с `mfbe.app` или исполняемым файлом.

## Параметры {#options}

- **Конфигурация**: `settings.json`, `hotkeys.json`, `recent.json`, `positions.json`, `batch-converter.json` — `%APPDATA%\Maxima Fiction Book Editor\` (Windows), `~/.config/maxfbeditor/` (Linux), `~/Library/Application Support/Maxima Fiction Book Editor/` (macOS).
- **Данные пользователя**: `custom.dic`, `blank.fb2`, `genres/`, `scripts/`, `dictionaries/`, `ai-services.json` — `%APPDATA%\Maxima Fiction Book Editor\` (Windows), `~/.local/share/maxfbeditor/` (Linux), та же папка на macOS.
- **Логи ошибок**: `logs/mfbe-errors.log` (`5 x 1 МБ`) — `%LOCALAPPDATA%\Maxima Fiction Book Editor\` (Windows), `~/.local/state/maxfbeditor/` (Linux), `~/Library/Logs/Maxima Fiction Book Editor/` (macOS).
- **Послойный поиск**: Папка из `Настроек`, затем профиль пользователя, портативная `user`, затем встроенные ресурсы.

## Советы {#tips}

- Если папка `user` доступна только для чтения, редактор читает из неё ресурсы, а настройки сохраняет в профиль пользователя.
- Встроенные словари, жанры и скрипты не затираются — ваши файлы дополняют их.
