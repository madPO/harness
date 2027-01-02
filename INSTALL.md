# Установка и обновление Harness

[К обзору репозитория](README.md) · [К руководству по использованию](USAGE.md)

- [Oh My Pi](#oh-my-pi)
- [Martian Explainer](#martian-explainer)
- [nono](#nono)
- [Подключения MCP](#подключения-mcp)
- [Herdr Power Tools](#herdr-power-tools)

Если не указано иначе, выполняйте команды из корня репозитория.

## Oh My Pi

Для расширений требуется **Oh My Pi 18.11.2 или новее**. OMP загружает расширения на TypeScript без сборки.
Минимальная совместимая версия OMP для `/deep-review` не установлена. Работу команды в самом OMP отдельно не проверяли.

### Настройка OMP

1. Проверьте модели и провайдеров. Чтобы загрузить настройки на один сеанс, выполните:

   ```sh
   omp --config ./omp/agent/config.yml
   ```

2. Для постоянной настройки перенесите нужные параметры из `omp/agent/config.yml`, `omp/agent/lsp.json` и `omp/agent/mcp.json` в активный каталог OMP.
   Перенесите нужные записи `modelRoles` для специализированных агентов. Не заменяйте существующие настройки целиком.
3. Проверьте установленные файлы и ссылки. При обновлении ищите ссылки на прежние каталоги `omp/skills/` и `omp/commands/`.
   Заменяйте только ссылки на ресурсы этого репозитория. Сохраните локальные настройки и сторонние навыки.
4. Установите правила, инструкции, навыки, агентов и команды рефлексии:

   ```sh
   agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.omp/agent}"
   src="$PWD/omp/agent"
   mkdir -p "$agent_dir/skills" "$agent_dir/agents" "$agent_dir/commands"
   ln -s "$src/RULES.md" "$agent_dir/RULES.md"
   ln -s "$src/PERSONALITY.md" "$agent_dir/PERSONALITY.md"
   for skill in "$src"/skills/*/SKILL.md; do
     ln -s "$(dirname "$skill")" "$agent_dir/skills/"
   done
   for agent in "$src"/agents/*.md; do
     ln -s "$agent" "$agent_dir/agents/"
   done
   for command in "$src"/commands/*.md; do
     ln -s "$command" "$agent_dir/commands/"
   done
   ```

   Для именованного профиля или нестандартного расположения укажите активный `agent_dir`.
   Команды не перезаписывают существующие файлы. Устраните конфликты имён перед запуском OMP.
5. Установите `/deep-review` отдельно. Затем запустите новый сеанс OMP.

### Команда deep-review

Убедитесь, что Git доступен через `PATH`. Для команды не нужны сборка или установка зависимостей.

1. Укажите активный `agent_dir`, как в разделе настройки OMP.
2. Проверьте `$agent_dir/commands/deep-review`. Если команда уже установлена, согласуйте существующие файлы перед копированием.
3. Скопируйте каталог команды целиком:

   ```sh
   mkdir -p "$agent_dir/commands"
   cp -R omp/agent/commands/deep-review "$agent_dir/commands/"
   ```

4. Убедитесь, что установлены все девять агентов `deep-review-*`. Их включает цикл установки агентов выше.
5. Запустите новый сеанс OMP. Если работаете в контейнере разработки, проверьте доступность команды и агентов внутри контейнера.

Регистрация корневого пакета как плагина не устанавливает команду и агентов.

### Обновление каталога агентов

Команды установки добавляют ссылки, но не удаляют устаревшие определения. OMP может продолжать обнаруживать старые определения, даже если исходные файлы исчезли.

1. Укажите активный `agent_dir`. Проверьте определения агентов и сделайте их резервную копию.
2. Удалите только ссылки на выведенные из каталога роли, если их цели точно совпадают с путями в этой копии репозитория:

   ```sh
   retired_agents='executor sisyphus-lite team-executor build-fixer code-simplifier
   explore-harness dependency-expert prometheus-strict-metis prometheus-strict-momus
   prometheus-strict-oracle quality-strategist scholastic reviewer review-integrator
   code-reviewer quality-reviewer style-reviewer api-reviewer security-reviewer
   performance-reviewer deep-reviewer'
   for name in $retired_agents; do
     installed="$agent_dir/agents/$name.md"
     expected="$PWD/omp/agent/agents/$name.md"
     if [ -L "$installed" ] && [ "$(readlink "$installed")" = "$expected" ]; then
       unlink "$installed"
     elif [ -e "$installed" ] || [ -L "$installed" ]; then
       printf 'Inspect manually; left unchanged: %s\n' "$installed"
     fi
   done
   ```

   Команды удаляют и оборванные ссылки на эту копию репозитория. Относительные ссылки и ссылки на другие копии остаются без изменений.
3. Проверьте остальные ссылки и обычные файлы вручную. Не удаляйте пользовательские или сторонние определения только по имени.
4. Замените устаревшие маршруты на [действующие роли](USAGE.md#специализированные-агенты) и повторите установку ресурсов OMP.
5. Обновите копию каталога `/deep-review` отдельно. Запустите новый сеанс OMP, чтобы перечитать каталог агентов.

### English reviewer

Запустите расширение по явному пути. При необходимости измените параметры запуска:

```sh
omp --no-extensions --extension ./omp/agent/extensions/english-reviewer/index.ts \
  --english-mode async --english-model @smol
```

Регистрация через `omp plugin link .` пока использует прежний путь из `package.json`.

## Martian Explainer

1. Установите Node.js 20 или новее. Инициализируйте сабмодуль и подключите навык к активному каталогу OMP:

   ```sh
   agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.omp/agent}"
   git submodule update --init -- vendor/martian-explainer
   mkdir -p "$agent_dir/skills"
   ln -s "$PWD/vendor/martian-explainer/standalone/mex" "$agent_dir/skills/"
   ```

   Если `skills/mex` уже существует, сначала проверьте его источник. Не заменяйте существующую установку вслепую.
2. Запустите новый сеанс OMP в проверяемом репозитории.

При запуске через nono обеспечьте доступ на чтение к фактическому каталогу навыка, включая цель символической ссылки.
Профиль задаёт `MEX_PORT=3719` и разрешает чтение отдельной установки в `$HOME/.local/share/martian-explainer`.
Это разрешение не распространяется на установку из сабмодуля.

## nono

Профиль наследует `nolabs-ai/omp`. Установите инструменты командной строки, языковые серверы и Google Chrome отдельно.
Если используете менеджер версий Node.js, инициализируйте его заранее: песочница наследует `PATH`.
Из обычной оболочки установите родительский пакет и создайте каталоги конфигурации и кешей. nono пропускает разрешения для отсутствующих путей.

```sh
nono pull nolabs-ai/omp
mkdir -p "$HOME/.bun" "$HOME/.npm" "$HOME/go" \
  "$HOME/.cargo" "$HOME/.rustup" \
  "$HOME/.dotnet" "$HOME/.nuget" "$HOME/.templateengine" \
  "${XDG_CACHE_HOME:-$HOME/.cache}" \
  "${XDG_CONFIG_HOME:-$HOME/.config}/git" \
  "${XDG_DATA_HOME:-$HOME/.local/share}/NuGet"
export PATH="$HOME/.cargo/bin:$HOME/.bun/bin:$HOME/go/bin:$HOME/.dotnet/tools:$HOME/.local/bin:$PATH"
nono profile validate ./nono/profiles/madpo.json
nono run --profile ./nono/profiles/madpo.json -- omp
```

Перед запуском проверьте разрешения на файловую систему, пути `/base` и `/ralplan`, а также свои каталоги инструментов и кешей.
Доступ к настройкам имени и почты Git не означает доступ к учётным данным.
Для Rust установите вне песочницы инструментарий, системный компоновщик, `rust-analyzer`, `rustfmt` и `clippy`.
Для нестандартных каталогов Cargo, Rustup или сборки добавьте нужные разрешения через `--allow`.

Сетевая политика `developer` покрывает распространённые реестры пакетов, Git-хостинги, документацию и провайдеров моделей.
Профиль добавляет домены Go, NuGet, Bun, Rust и Penpot.
Профиль открывает порты **3000, 3719, 5000, 5001, 5173, 8000, 8080, 8765 и 38886**, а также диапазон **44620–51010** включительно.
Для других портов используйте `--open-port <port>`. Списки обхода прокси не предоставляют разрешения на TCP-соединения.

## Подключения MCP

Объедините настройки `omp/agent/mcp.json` с активной конфигурацией MCP.

- **Penpot.** Задайте `PENPOT_TOKEN` вне репозитория. Подключите плагин Penpot MCP в файле дизайна.
- **Playwright.** Playwright запускает Chrome без окна с `--no-sandbox`. Этот флаг отключает песочницу Chrome, а не ограничения nono.
  Для удалённого просмотра через прокси nono явно задайте сервер, имя пользователя и пароль в `browser.launchOptions.proxy`.
  Chrome не подхватывает `HTTPS_PROXY` автоматически. Разрешайте нужные домены, не ослабляя сетевую изоляцию.
- **Obsidian.** Установите и включите [Vault as MCP](https://github.com/ebullient/obsidian-vault-mcp), затем запустите сервер для существующего приватного хранилища.
  Адрес по умолчанию: `http://localhost:8765/mcp`. При включённой аутентификации задайте заголовок `Authorization` с Bearer-токеном вне репозитория.
  Проверьте, что `localhost` ведёт к Obsidian. Из WSL может понадобиться доступный адрес хоста.

## Herdr Power Tools

Установка использует полную раскладку [Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools) и все упакованные моды.
Вне macOS установка пропускает `spotify-mini`: Mini Music работает только на macOS.
Локальной копии раскладки нет. Источник — `vendor/herdr-powertools/layouts/herdr-powertools.json`.

Ориентируйтесь на Herdr App 0.1.21 или новее: Power Tools разрабатывался на 0.1.21.
Минимальная совместимая версия для этой сборки отдельно не установлена.
Для установки нужны Python 3, Git, `jq` и POSIX-совместимая оболочка.
`rsync` необязателен: upstream-скрипт использует Python, если `rsync` отсутствует.
Для работы модов нужны Node.js 18+ и ripgrep в окружении Herdr.
Для приложения Windows также установите Git for Windows. Его `sh.exe`, Node.js и `rg.exe` должны быть доступны приложению.

### Установка и переход с T3 или Madpo

1. Запустите Herdr App хотя бы один раз. Закройте приложение и сделайте резервную копию каталога настроек.
2. Укажите фактический каталог через `HERDR_APP_HOME`, если он отличается от `${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app`.
   Для приложения Windows из WSL явно выберите Windows-клавиши и Windows-каталог:

   ```sh
   export HERDR_APP_HOME='/mnt/c/Users/ИМЯ/.config/herdr-app'
   export HERDR_KEYS_FILE="$PWD/vendor/herdr-powertools/keys.windows.json"
   ```

   Замените `ИМЯ` и проверьте фактический путь настроек Windows.
   WSL не определяет целевую платформу приложения: без переопределения блок использует upstream `keys.json`.
   `HERDR_KEYS_FILE` также позволяет явно выбрать другой совместимый файл сочетаний.
   Для нативной установки Windows используйте [upstream-инструкцию и `docs/install-windows.py`](vendor/herdr-powertools/README.md#install).
   Это отдельная процедура Windows, а не команда для выполнения через WSL.
3. Проверьте файл `post-sync` в выбранном каталоге настроек, если файл существует.
   Upstream-синхронизация может выполнить этот пользовательский обработчик.
   Обработчик способен изменять настройки; согласуйте его действия перед установкой.
4. Выполните блок из корня репозитория:

   ```sh
   (
     set -eu
     for tool in git python3 jq; do
       command -v "$tool" >/dev/null 2>&1 || {
         printf 'Не найдена команда: %s\n' "$tool" >&2
         exit 1
       }
     done

     app="${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}"
     test -d "$app"
     git submodule update --init -- vendor/herdr-powertools
     src=vendor/herdr-powertools
     incoming="${HERDR_KEYS_FILE:-$src/keys.json}"
     keys="$app/keys.json"
     old=/dev/null
     if [ -e "$keys" ] || [ -L "$keys" ]; then old="$keys"; fi

     tmp=$(mktemp "$app/.herdr-powertools-keys.XXXXXX")
     trap 'rm -f "$tmp"' 0
     trap 'exit 1' HUP INT TERM
     jq -es --slurpfile incoming "$incoming" '
       def keymap:
         if type == "object"
         then all(.[]; type == "object")
         else false end;
       if length <= 1 and all(.[]; keymap) and
         ($incoming | length == 1 and all(.[]; keymap))
       then
         reduce ($incoming[0] | to_entries[]) as $section
           (.[0] // {};
            .[$section.key] = ($section.value + (.[$section.key] // {})))
       else error("Expected keymap objects with object-valued sections") end
     ' "$old" > "$tmp"

     case "$(uname -s)" in
       Darwin) python3 "$src/docs/sync-mods.py" --home "$app" ;;
       *) python3 "$src/docs/sync-mods.py" --home "$app" --skip spotify-mini ;;
     esac
     mv -f "$tmp" "$keys"
   )
   ```

   Команда инициализирует только `vendor/herdr-powertools` на версии, закреплённой в репозитории.
   Она не обновляет сабмодуль до последней версии upstream.
   Синхронизация копирует полную раскладку и зеркалирует каталоги управляемых модов.
   Лишние файлы внутри этих каталогов удаляются. Остальные каталоги модов остаются без изменений.
   Блок не копирует дополнительные темы и настройки.
   Синхронизация может выполнить `post-sync`; его изменения зависят от вашего обработчика.

   Файлы сочетаний должны содержать JSON-объекты, где каждая секция содержит объект назначений.
   Отсутствующий или пустой существующий `keys.json` считается пустой картой.
   Пустой исходный файл `HERDR_KEYS_FILE` недопустим.
   Слияние добавляет недостающие секции и клавиши, сохраняя все существующие назначения при совпадениях.
   Конфликтующие действия Power Tools автоматически не заменяют ваши действия.
   Сравните выбранный исходный файл с `keys.json` и разрешите конфликты вручную.

   Блок атомарно заменяет `keys.json` только после успешной синхронизации.
   При ошибке временный файл удаляется, исходный `keys.json` остаётся без изменений со стороны блока.
   Изменения модов при ошибке не откатываются.
   Upstream сообщает об ошибке `post-sync`, но не обязательно завершает синхронизацию с ошибкой.
5. Запустите Herdr App и выберите `herdr-powertools` в списке раскладок интерфейса.
6. Проверьте **Files**, **Editor**, **Search**, **Git** и **Diff** на небольшом рабочем репозитории.
   Откройте файл из Files, найдите текст через Search и просмотрите изменение через Git → Diff.
   Проверяйте сохранение в Editor только на временном файле.

### Удаление прежней установки T3 или Madpo

1. Закройте Herdr App. Сохраните резервную копию настроек, раскладок, модов и `keys.json`.
2. Перенесите установленные `layouts/herdr-t3.json`, `layouts/herdr-t3.svg`, `layouts/herdr-madpo.json` и `layouts/herdr-madpo.svg` в резервную копию.
   Сначала убедитесь, что эти раскладки больше не нужны.
3. Проверьте моды `t3-*`, `madpo-*`, `git-graph` и `review-assistant` в каталоге приложения.
   Удаляйте или переносите мод только тогда, когда другие раскладки его не используют.
   Не удаляйте `git-panel` и `git-diff`: они входят в Power Tools.
4. Удалите ненужные секции `layout:herdr-t3`, `layout:herdr-madpo`, `mod:t3-*` и `mod:madpo-*` из `keys.json` вручную.
   Сначала проверьте, что секции и отдельные назначения не нужны другим раскладкам.
   Проверьте также старые назначения в `global`. Не удаляйте всю секцию.
5. Сохраните настройки и повторно проверьте Power Tools.

Автоматического удаления файлов пользовательского каталога нет.
Сабмодуль `vendor/herdr-t3` и прежние локальные файлы раскладки больше не поставляются.

### Обновление Herdr Power Tools

1. Обновите основной репозиторий до выбранной версии.
2. Закройте Herdr App и сделайте резервную копию настроек.
3. Повторно задайте нужные `HERDR_APP_HOME` и `HERDR_KEYS_FILE`. Для Windows из WSL используйте пример выше.
4. Повторите блок установки: `git submodule update --init -- vendor/herdr-powertools` выберет закреплённую версию.
   Не используйте `git pull` внутри сабмодуля или `git submodule update --remote` для этого процесса.
5. Сравните исходный файл сочетаний с `keys.json` и разрешите новые конфликты вручную.
6. Запустите Herdr App и повторите проверку Files, Editor, Search, Git и Diff.

Не запускайте старые скрипты установки или обновления T3: они могут вернуть прежнюю раскладку.
