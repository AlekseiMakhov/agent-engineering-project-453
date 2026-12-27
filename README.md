# Агент разбора инцидентов

[![hexlet-check](https://github.com/AlekseiMakhov/agent-engineering-project-453/actions/workflows/hexlet-check.yml/badge.svg)](https://github.com/AlekseiMakhov/agent-engineering-project-453/actions)

Соберите workflow с агентом на OpenAI Agents SDK. Получайте ошибки приложения, расследуйте причины и открывайте проверенные PR. Выбирайте Python или TypeScript.

Учебный проект Хекслета: https://ru.hexlet.io/programs/agent-engineering


## Что делает агент

1. Принимает событие ошибки Sentry SDK и ревизию приложения [incident-lab](https://github.com/AlekseiMakhov/incident-lab).
2. Создаёт отдельную Git-копию и сверяет её SHA с релизом события.
3. Запускает агента на OpenAI Agents SDK. Модель сама выбирает, что читать, инструментами `read_event` и `read_file`.
4. Проверяет отчёт обычным кодом. Факты и гипотезы могут ссылаться только на данные, которые агент действительно получил.
5. Создаёт issue с постоянным ключом инцидента. Повторный запуск находит прежнее issue.

Сейчас готов режим `phase=investigate`. Исправление, проверка и PR (`phase=repair`) появятся на следующих шагах, пока этот режим возвращает `PHASE_NOT_IMPLEMENTED`.

## Стек

TypeScript на Node.js 26 без сборки, OpenAI Agents SDK 0.25.0, Zod. Тесты на `node:test`, линтер oxlint, форматирование oxfmt.

## Установка

Нужны Git, make и Node.js 26.

```bash
git clone https://github.com/AlekseiMakhov/agent-engineering-project-453.git
cd agent-engineering-project-453
nvm use
make setup
```

Ключи передаются через переменные окружения или файл `.env`, образец лежит в [.env.example](.env.example).

| Переменная | Назначение |
| --- | --- |
| `OPENAI_API_KEY` | Ключ модели при `model.provider=openai` |
| `MODEL_API_KEY` | Ключ модели при `model.provider=compatible` |
| `GITHUB_TOKEN` | Fine-grained token на свой `incident-lab` с правами Contents, Issues и Pull requests на запись. Его получает только код публикации |

## Использование

### Запуск расследования

Запустите рядом [incident-lab](https://github.com/AlekseiMakhov/incident-lab), создайте нагрузку и соберите вход из настоящего события. Вместо `YOUR_LOGIN` и `YOUR_MODEL_ID` подставьте свои значения. Модель должна поддерживать вызовы инструментов и структурированный ответ.

```bash
mkdir -p var
jq -n --slurpfile events ../incident-lab/var/events.jsonl \
  --arg sha "$(git -C ../incident-lab rev-parse HEAD)" \
  --arg login YOUR_LOGIN --arg model YOUR_MODEL_ID '
  { phase: "investigate",
    repository: { url: "https://github.com/\($login)/incident-lab", ref: $sha },
    event: first($events[] | select(.release == $sha and .tags.route == "/api/search")),
    model: { provider: "openai", id: $model },
    github: { repository: "\($login)/incident-lab", base: "main" },
    config: { maxTurns: 15, maxToolCalls: 20, maxModelCalls: 15, timeoutMs: 300000 },
    statePath: "var/incident-state.json" }' > var/run-input.json
```

Для провайдера с API, совместимым с OpenAI Chat Completions, замените поле `model` и передайте ключ в `MODEL_API_KEY`. Решение проверено с моделью `claude-opus-5-6` через такой адрес Claude API.

```json
{ "provider": "compatible", "id": "claude-opus-5-6", "baseUrl": "https://api.anthropic.com/v1" }
```

Проверьте расследование без записи в GitHub, затем создайте issue.

```bash
make run ARGS=--dry-run
make run
```

Другой входной файл задаётся через `make run INPUT=путь.json`. Итог, отчёт и журнал вызовов инструментов сохраняются в `var/runs/`. Настоящая модель помечается `mode=live`, подставная `mode=mock`.

| Итог | Значение |
| --- | --- |
| `ISSUE_OPENED` | Issue создано или найдено прежнее |
| `INVESTIGATED`, `DRY_RUN` | Отчёт готов, записи в GitHub не было |
| `SOURCE_REF_MISMATCH` | Событие пришло от другой ревизии приложения |
| `TURN_BUDGET`, `TOOL_BUDGET`, `MODEL_BUDGET`, `TIME_BUDGET` | Исчерпан лимит, issue не создано |
| `MODEL_ERROR`, `GITHUB_ERROR` | Отказ модели или GitHub, причина записана в `detail` |

### HTTP-адаптер

`make start` слушает `HOST` и `PORT`, по умолчанию `0.0.0.0:8080`. `POST /check` принимает операции `run`, `tools`, `investigate` и `publish_issue` из [контракта](docs/contracts.md) и вызывает тот же код, что и `make run`. Адаптер не проверяет, кто к нему обращается, поэтому не открывайте его в сеть вместе с настоящими ключами.

```bash
docker build --tag incident-agent .
docker run --rm --publish 127.0.0.1:8090:8080 incident-agent
```

### Проверки

```bash
make test
make lint
```

В тестах подставная модель проходит через настоящий SDK Runner и инструменты, а issue создаётся в подставном GitHub.

---

<details>
<summary>Автоматические тесты Хекслета</summary>

Тесты запускаются на каждый коммит. За запуск отвечает файл `.github/workflows/hexlet-check.yml` — не удаляйте и не переименовывайте ни его, ни репозиторий.

</details>

## О Хекслете

[Хекслет](https://ru.hexlet.io/) — школа программирования: авторские программы обучения с практикой, поддержкой наставников и реальными проектами, которые остаются в резюме. Этот репозиторий — один из таких проектов.
