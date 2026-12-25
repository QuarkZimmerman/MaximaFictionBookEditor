# Your own OCR language packs / Ваши языковые пакеты OCR / Ваші мовні пакети OCR

## English

Put Tesseract OCR language files (`<code>.traineddata`, such as `ces.traineddata`, `jpn.traineddata`,
or `heb.traineddata`) here to add additional languages for PDF OCR import and font training.

The 10 bundled languages (`eng`, `rus`, `ukr`, `deu`, `fra`, `spa`, `ita`, `por`, `pol`, `bel`)
already ship as high-accuracy, trainable `tessdata_best` models. You can also drop custom trained
book fonts or override any bundled pack by placing a `.traineddata` file with the same name here (or
in your custom OCR folder in *Settings > OCR*) without modifying the program folder.

Download additional language packs from the official Tesseract `tessdata_best` repository (recommended for highest OCR accuracy and required for Font Training):
- Recommended high-accuracy & trainable packs (`tessdata_best`): <https://github.com/tesseract-ocr/tessdata_best>
- Overview and language codes: <https://tesseract-ocr.github.io/tessdoc/Data-Files.html>
- Compact fast-only packs (`tessdata_fast`, not trainable): <https://github.com/tesseract-ocr/tessdata_fast>

Press *Apply* in *Settings > OCR* to pick up new or replaced files immediately without restarting.

## Русский

Поместите сюда языковые файлы Tesseract OCR (`<код>.traineddata`, например `ces.traineddata`,
`jpn.traineddata` или `heb.traineddata`), чтобы добавить дополнительные языки для распознавания PDF (OCR)
и обучения шрифтов.

Все 10 встроенных языков (`eng`, `rus`, `ukr`, `deu`, `fra`, `spa`, `ita`, `por`, `pol`, `bel`) уже
поставляются как высокоточные обучаемые модели `tessdata_best`. Вы также можете поместить сюда
собственные обученные шрифты книг или переопределить любой встроенный пакет файлом `.traineddata` с
тем же именем (в этой папке или в выбранной вами папке OCR в «Настройки > OCR»), не изменяя папку
программы.

Скачать дополнительные языковые пакеты можно из официального репозитория Tesseract `tessdata_best` (рекомендуется для максимальной точности OCR и требуется для обучения шрифтов):
- Рекомендуемые точные и обучаемые пакеты (`tessdata_best`): <https://github.com/tesseract-ocr/tessdata_best>
- Обзор и коды языков: <https://tesseract-ocr.github.io/tessdoc/Data-Files.html>
- Компактные быстрые пакеты (`tessdata_fast`, без обучения): <https://github.com/tesseract-ocr/tessdata_fast>

Нажмите «Применить» в «Настройки > OCR», чтобы новые или обновлённые файлы подхватились сразу без
перезапуска.

## Українська

Помістіть сюди мовні файли Tesseract OCR (`<код>.traineddata`, наприклад `ces.traineddata`,
`jpn.traineddata` або `heb.traineddata`), щоб додати додаткові мови для розпізнавання PDF (OCR)
і навчання шрифтів.

Усі 10 вбудованих мов (`eng`, `rus`, `ukr`, `deu`, `fra`, `spa`, `ita`, `por`, `pol`, `bel`) уже
постачаються як високоточні придатні для навчання моделі `tessdata_best`. Ви також можете покласти
сюди власні навчені шрифти книг або перевизначити будь-який вбудований пакет файлом `.traineddata` з
тією самою назвою (у цій теці або у вибраній вами власній теці OCR у «Налаштування > OCR»), не
змінюючи теку програми.

Завантажити додаткові мовні пакети можна з офіційного репозиторію Tesseract `tessdata_best` (рекомендовано для найвищої точності OCR і потрібно для навчання шрифтів):
- Рекомендовані точні та придатні для навчання пакети (`tessdata_best`): <https://github.com/tesseract-ocr/tessdata_best>
- Огляд і коди мов: <https://tesseract-ocr.github.io/tessdoc/Data-Files.html>
- Компактні швидкі пакети (`tessdata_fast`, без навчання): <https://github.com/tesseract-ocr/tessdata_fast>

Натисніть «Застосувати» в «Налаштування > OCR», щоб нові або оновлені файли запрацювали одразу без
перезапуска.
