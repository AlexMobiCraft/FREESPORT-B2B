#!/bin/bash

# Настройка защиты веток в GitHub репозитории после перехода на локальный CI.
#
# Использование:
#   MODE=check ./setup-branch-protection.sh [repo_owner] [repo_name] [github_token]
#   MODE=apply ./setup-branch-protection.sh [repo_owner] [repo_name] [github_token]
#
# MODE=check (по умолчанию) только читает состояние, MODE=apply применяет правила.
# Скрипт можно запускать локально:
#   GITHUB_TOKEN=$(gh auth token) MODE=apply .github/scripts/setup-branch-protection.sh AlexMobiCraft FREESPORT
#
# Текущая схема (решение владельца 2026-12-17):
# - GitHub Actions в репозитории отключены ради нулевых расходов; required status checks
#   больше не используются ни на main, ни на develop.
# - Гейт качества выполняется локально: scripts/dev/verify_pr_local.py, а merge PR —
#   через scripts/dev/merge_pr_safe.py только при свежей attestation.
# - Прямой push в develop разрешён explicit-решением владельца. PR с feature-веткой
#   остаётся рекомендуемым путём, потому что только он технически проходит через
#   merge_pr_safe.py, но не является обязательным.
# - Для main и develop при апгрейде тарифа нужно сохранить запрет force-push и запрет
#   удаления ветки. Это не мешает обычному push/fast-forward sync, но защищает историю
#   от случайного переписывания.
#
# Важно: на GitHub Free private branch protection/rulesets недоступны технически — API
# отвечает 403 «Upgrade to GitHub Pro or make this repository public». Поэтому сейчас
# запрет force-push и обязательность локального gate являются правилами процесса, а не
# серверным enforcement GitHub. Этот скрипт оставлен на случай апгрейда тарифа или
# перевода репозитория в public.
#
# Если когда-либо потребуется вернуть GitHub CI, не включай Actions и старые workflow
# без отдельного решения владельца: сначала нужно заново продумать биллинг и гейты.

set -euo pipefail

REPO_OWNER=${1:-$(echo "${GITHUB_REPOSITORY:-}" | cut -d'/' -f1)}
REPO_NAME=${2:-$(echo "${GITHUB_REPOSITORY:-}" | cut -d'/' -f2)}
GITHUB_TOKEN=${3:-${GITHUB_TOKEN:-}}
MODE=${MODE:-check}

export GITHUB_TOKEN

if [[ -z "$GITHUB_TOKEN" ]]; then
    echo "❌ Токен не задан."
    echo "   Нужен PAT с правами администратора репозитория: classic со scope 'repo'"
    echo "   либо fine-grained с разрешением «Administration: Read and write»."
    echo "   Локально подходит: GITHUB_TOKEN=\$(gh auth token)"
    echo "Использование: MODE=check|apply $0 [repo_owner] [repo_name] [github_token]"
    exit 1
fi

if [[ -z "$REPO_OWNER" || -z "$REPO_NAME" ]]; then
    echo "❌ Не определён репозиторий: передай owner и name аргументами или задай GITHUB_REPOSITORY"
    exit 1
fi

if [[ "$MODE" != "check" && "$MODE" != "apply" ]]; then
    echo "❌ MODE должен быть 'check' или 'apply', получено: '$MODE'"
    exit 1
fi

for tool in gh python; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        echo "❌ Не найден $tool — он обязателен для работы скрипта"
        exit 1
    fi
done

BRANCHES=("main" "develop")
FAILED=0

echo "🔧 Репозиторий: $REPO_OWNER/$REPO_NAME"
echo "🔧 Режим: $MODE"
echo ""

# Тело одинаково для main и develop: обычный push разрешён, PR и status checks не
# требуются, force-push и удаление запрещены. enforce_admins=true делает запрет
# переписывания истории обязательным и для владельца.
protection_payload() {
    cat <<'JSON'
{
  "required_status_checks": null,
  "enforce_admins": true,
  "required_pull_request_reviews": null,
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "block_creations": false,
  "required_conversation_resolution": false,
  "lock_branch": false,
  "allow_fork_syncing": false,
  "required_linear_history": false
}
JSON
}

apply_branch_protection() {
    local branch=$1
    local description=$2
    local out

    echo "📋 Применение правил для ветки: $branch ($description)"

    if ! out=$(gh api --silent "repos/$REPO_OWNER/$REPO_NAME/branches/$branch" 2>&1); then
        echo "  ⚠️ Ветка $branch не существует или недоступна:"
        echo "$out" | sed 's/^/    /'
        return 1
    fi

    if ! out=$(protection_payload | gh api --method PUT \
        "repos/$REPO_OWNER/$REPO_NAME/branches/$branch/protection" --input - 2>&1); then
        echo "  ❌ API отклонил запрос для ветки $branch:"
        echo "$out" | sed 's/^/    /'
        return 1
    fi

    if ! out=$(gh api "repos/$REPO_OWNER/$REPO_NAME/branches/$branch/protection" 2>&1); then
        echo "  ❌ PUT прошёл, но ветка $branch по-прежнему не защищена:"
        echo "$out" | sed 's/^/    /'
        return 1
    fi

    echo "  ✅ Правила для ветки $branch применены и подтверждены чтением"
    return 0
}

report_branch_protection() {
    local branch=$1
    local protection

    echo ""
    echo "🔒 Ветка: $branch"

    if ! protection=$(gh api "repos/$REPO_OWNER/$REPO_NAME/branches/$branch/protection" 2>&1); then
        if grep -q "Branch not protected" <<<"$protection"; then
            echo "  ❌ Ветка НЕ защищена"
        else
            echo "  ❌ Не удалось прочитать правила (нужен доступ administration):"
            echo "$protection" | sed 's/^/    /'
        fi
        return 1
    fi

    echo "  ✅ Ветка защищена"
    python -c 'import json,sys; d=json.loads(sys.argv[1]); print("  📋 Required status checks: " + ("включены" if d.get("required_status_checks") else "нет")); print("  👥 Обязательный PR/review: " + ("да" if d.get("required_pull_request_reviews") else "нет")); print("  👑 Применять к админам: " + str(d.get("enforce_admins", {}).get("enabled", "нет"))); print("  💥 Force-push разрешён: " + str(d.get("allow_force_pushes", {}).get("enabled", False))); print("  🗑️ Удаление разрешено: " + str(d.get("allow_deletions", {}).get("enabled", False)))' "$protection"
    return 0
}

if [[ "$MODE" == "apply" ]]; then
    apply_branch_protection "main" "production mirror; прямой fast-forward push" || FAILED=1
    apply_branch_protection "develop" "development; прямой push разрешён" || FAILED=1
    echo ""
fi

echo "📊 Текущее состояние защиты веток:"
for branch in "${BRANCHES[@]}"; do
    if ! report_branch_protection "$branch"; then
        if [[ "$MODE" == "apply" ]]; then
            FAILED=1
        fi
    fi
done

echo ""
if [[ $FAILED -ne 0 ]]; then
    echo "❌ Настройка правил защиты веток НЕ выполнена — см. ошибки выше."
    exit 1
fi

if [[ "$MODE" == "check" ]]; then
    echo "ℹ️ Режим check: ничего не изменено. Для применения запусти с MODE=apply."
else
    echo "🎉 Правила защиты веток применены."
fi
