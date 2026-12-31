# Установка и обновление Harness

[К обзору репозитория](README.md) · [К руководству по использованию](USAGE.md)

- [Oh My Pi](#oh-my-pi)
- [Martian Explainer](#martian-explainer)
- [nono](#nono)
- [Подключения MCP](#подключения-mcp)
- [Herdr T3](#herdr-t3)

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

## Herdr T3

Локальная раскладка использует моды и сочетания клавиш из [Herdr T3](https://github.com/JinJieBeWater/herdr-t3).
Из [Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools) устанавливаются только Git Panel и Git Diff.
Установка не включает полную раскладку Power Tools, File Editor, дополнительные темы и Review.
Для действия **Open in File Editor** установите File Editor отдельно.

Ориентируйтесь на Herdr App 0.1.21 или новее: Power Tools разрабатывался на 0.1.21.
Минимальная совместимая версия для этой сборки отдельно не установлена.
Для установки нужны Git, `jq`, `rsync` и POSIX-совместимая оболочка.

### Установка и переход с Madpo

1. Запустите Herdr App хотя бы один раз. Закройте приложение и сделайте резервную копию каталога настроек.
2. Укажите фактический каталог настроек через `HERDR_APP_HOME`, если он отличается от пути по умолчанию.
   Для Herdr App на Windows из WSL задайте, например, `export HERDR_APP_HOME='/mnt/c/Users/ИМЯ/.config/herdr-app'`.
3. Проверьте, что доступен локальный патч `herdr/patches/herdr-t3-git.patch`. Чистый клон его пока не содержит.
   Без патча не запускайте установку: базовые моды T3 не добавляют вкладку Git в общую панель.
4. Выполните блок установки. Он загружает оба сабмодуля, проверяет манифесты модов Git и применяет патч во временном каталоге.
   Команды не меняют файлы сабмодулей. Они перезаписывают раскладку и превью `herdr-t3`.
   `rsync --delete` удаляет отсутствующие в источнике файлы из синхронизируемых каталогов `t3-*`, `git-panel` и `git-diff`.
   Остальные каталоги модов установка не затрагивает.

   ```sh
   app="${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}"
   (
     set -eu
     patch=herdr/patches/herdr-t3-git.patch
     if [ ! -f "$patch" ]; then
       printf 'Нет локального патча: %s\n' "$patch" >&2
       exit 1
     fi
     git submodule update --init -- vendor/herdr-t3 vendor/herdr-powertools
     src=vendor/herdr-t3
     packages=vendor/herdr-powertools/packages
     test -d "$app"
     for name in git-panel git-diff; do
       manifest="$packages/$name/mods/$name/mod.json"
       jq -es 'length == 1 and (.[0] | type == "object")' "$manifest"
     done >/dev/null

     panel_mods='t3-actions t3-chrome t3-files t3-tabs'
     for name in $panel_mods; do
       if ! cmp -s "$src/shared/panel.js" "$src/mods/$name/panel.js"; then
         printf 'Не удалось подтвердить совпадение shared/panel.js и mods/%s/panel.js.\n' "$name" >&2
         exit 1
       fi
     done

     stage=$(mktemp -d)
     tmp=
     trap 'set +e; rm -rf -- "$stage"; [ -z "$tmp" ] || rm -f -- "$tmp"' 0
     trap 'exit 1' HUP INT TERM
     mkdir -p "$stage/shared" "$stage/mods/t3-chrome" "$stage/mods/t3-tabs"
     cp "$src/shared/panel.js" "$stage/shared/panel.js"
     cp "$src/mods/t3-chrome/main.js" "$stage/mods/t3-chrome/main.js"
     cp "$src/mods/t3-tabs/main.js" "$stage/mods/t3-tabs/main.js"
     (
       cd "$stage"
       GIT_CEILING_DIRECTORIES="$(dirname "$(pwd -P)")" git apply --no-index
     ) < "$patch"

     keys="$app/keys.json"
     tmp=$(mktemp "$app/.herdr-t3-keys.XXXXXX")
     old=/dev/null
     if [ -e "$keys" ]; then old="$keys"; fi
     jq -es --slurpfile t3 "$src/keys.json" '
       if length <= 1 and all(.[]; type == "object") and
         ($t3 | length == 1 and (.[0] | type == "object"))
       then (.[0] // {}) * $t3[0] * {
         "layout:herdr-t3": {
           "ctrl-cmd-g": "t3-tabs.git",
           "ctrl-alt-g": "t3-tabs.git"
         }
       }
       else error("Expected JSON objects") end
     ' "$old" > "$tmp"
     mkdir -p "$app/layouts" "$app/mods"
     cp herdr/layouts/herdr-t3.json herdr/layouts/herdr-t3.svg "$app/layouts/"
     for mod in "$src"/mods/t3-*/; do
       rsync -a --delete "$mod" "$app/mods/$(basename "$mod")/"
     done
     for name in $panel_mods; do
       cp "$stage/shared/panel.js" "$app/mods/$name/panel.js"
     done
     for name in t3-chrome t3-tabs; do
       cp "$stage/mods/$name/main.js" "$app/mods/$name/main.js"
     done
     for name in git-panel git-diff; do
       rsync -a --delete "$packages/$name/mods/$name/" "$app/mods/$name/"
     done
     mv "$tmp" "$keys"
   )
   ```

   Установка атомарно заменяет `keys.json` после копирования. Сочетания T3 заменяют совпадающие записи в тех же секциях.
   Остальные записи сохраняются. В `layout:herdr-t3` сочетания `ctrl-cmd-g` и `ctrl-alt-g` назначаются на `t3-tabs.git`.
   Если эти сочетания нужны для других действий, заранее сохраните свои назначения и переназначьте конфликтующие сочетания.
5. Запустите Herdr App и выберите `herdr-t3` в списке раскладок. Проверьте **Inbox**, **Files** и [панель Git](USAGE.md#панель-git-в-herdr-t3).
6. Если переходите с Madpo, закройте Herdr App. Перенесите `layouts/herdr-madpo.json`, `layouts/herdr-madpo.svg` и установленные моды Madpo в резервную копию.
   Перенесите `mods/git-graph` и `mods/review-assistant`, если не используете их в других раскладках.
   Уберите из `keys.json` секции `layout:herdr-madpo` и `mod:madpo-*`. Настройки раскладки Madpo не переносятся.

### Обновление Herdr T3

1. Обновите репозиторий. Если версия Herdr T3 изменилась, сравните её раскладку с локальной и перенесите нужные изменения вручную.
2. Закройте Herdr App и сделайте резервную копию настроек. Повторите шаги 3–4 установки.
   Копировать только `herdr-t3.json` недостаточно. Для общей панели нужны обновлённые моды и сочетания клавиш.
3. Запустите Herdr App и [проверьте Git Panel и Git Diff](USAGE.md#панель-git-в-herdr-t3).

Не запускайте `vendor/herdr-t3/scripts/update.sh`: он заменит локальную раскладку версией из сабмодуля.
