---
title: Розташування даних і портативний режим
summary: Де зберігаються налаштування, скрипти, словники, жанри, шаблони й логи помилок у встановленій і портативній версіях.
keywords:
  - розташування даних
  - теки користувача
  - портативний режим
  - portable
  - settings json
  - тека журналів
  - blank fb2
---

## Що це {#what-it-is}

Встановлений Maxima Fiction Book Editor зберігає налаштування, ресурси й логи помилок у стандартних теках ОС, щоб оновлення не стирали дані. Портативна версія тримає все — параметри, словники, жанри, скрипти, шаблон, список ШІ-сервісів і логи — у локальній теці `user` поруч із програмою.

## Як використовувати {#how-to-use-it}

1. Відкривайте активні теки з редактора: **Відкрити теку скриптів / жанрів / шаблону** (`Інструменти -> Налаштування... -> Інше`), **Відкрити теку словників** (`Налаштування -> Вигляд`) і **Відкрити теку логів** (`Довідка -> Про програму`).
2. У Windows для **портативного режиму** розпакуйте portable ZIP і запускайте `bin/mfbe.exe` — дані зберігаються в `bin/user`.
3. Для Linux AppImage створіть поруч теку `<назва-файлу.AppImage>.home` — дані зберігаються в `.../user`.
4. У macOS чи розпакованому Linux створіть теку `user` поруч із `mfbe.app` або виконуваним файлом.

## Параметри {#options}

- **Конфігурація**: `settings.json`, `hotkeys.json`, `recent.json`, `positions.json`, `batch-converter.json` — `%APPDATA%\Maxima Fiction Book Editor\` (Windows), `~/.config/maxfbeditor/` (Linux), `~/Library/Application Support/Maxima Fiction Book Editor/` (macOS).
- **Дані користувача**: `custom.dic`, `blank.fb2`, `genres/`, `scripts/`, `dictionaries/`, `ai-services.json` — `%APPDATA%\Maxima Fiction Book Editor\` (Windows), `~/.local/share/maxfbeditor/` (Linux), та сама тека в macOS.
- **Логи помилок**: `logs/mfbe-errors.log` (`5 x 1 МБ`) — `%LOCALAPPDATA%\Maxima Fiction Book Editor\` (Windows), `~/.local/state/maxfbeditor/` (Linux), `~/Library/Logs/Maxima Fiction Book Editor/` (macOS).
- **Пошаровий пошук**: Тека з `Налаштувань`, профіль користувача, портативна `user`, потім вбудовані ресурси.

## Поради {#tips}

- Якщо тека `user` лише для читання, редактор читає з неї ресурси, а параметри зберігає у профілі користувача.
- Вбудовані словники, жанри та скрипти не затираються — ваші файли доповнюють їх.
