"""
Маршрутизация email о регистрации B2B-клиента на регионального менеджера.

Ответственный менеджер определяется по стране регистрации (для зарубежных
клиентов) либо по коду субъекта РФ — первым двум цифрам ИНН. Сопоставление
хранится в редактируемой через Django Admin модели ``ManagerRoutingRule``.
Та же таблица правил задаёт и ответственного менеджера клиента
(``apps.users.services.responsible_manager``), ключ региона общий.
"""

import logging

from django.db.models import QuerySet

from apps.common.models import ManagerRoutingRule
from apps.users.models import User
from apps.users.services.responsible_manager import region_key
from apps.users.staff_roles import assistant_recipient

logger = logging.getLogger(__name__)


def resolve_manager_recipients(country: str | None, tax_id: str | None) -> list[str]:
    """
    Вернуть список email менеджеров для уведомления о регистрации.

    Порядок разрешения:
      1. ``country`` не Россия → правило по стране (ИНН игнорируется).
      2. Иначе первые 2 цифры ``tax_id`` → правило по коду субъекта РФ.
      3. Ничего не найдено (неизвестный код, пустой/короткий ИНН, зарубеж без
         правила, правило заблокированного менеджера) → резервные адреса
         (``fallback``).

    Args:
        country: Страна регистрации (например, "Россия", "Беларусь").
        tax_id: ИНН клиента (10 или 12 цифр).

    Returns:
        Список уникальных email активных получателей (может быть пустым, если
        не настроено ни одного подходящего или резервного правила).
    """
    emails, _ = _resolve(country, tax_id)
    return emails


def resolve_region_email_recipients(country: str | None, tax_id: str | None) -> list[str]:
    """
    Получатели письма о новой заявке: адреса правил, затем помощники их менеджеров (GH-462).

    Адреса правил — как в ``resolve_manager_recipients`` (с учётом резерва).
    Помощник добавляется только у правила с учётной записью менеджера, которая
    дала адрес (активный менеджер с email), и только если сам проходит
    ``assistant_candidate_q()``. Дубли убираются по ``email.lower()``, порядок
    сохраняется.
    """
    emails, managers = _resolve(country, tax_id)
    for manager in managers:
        assistant_email = assistant_recipient(manager)
        if assistant_email:
            emails.append(assistant_email)
    unique: dict[str, str] = {}
    for email in emails:
        unique.setdefault(email.lower(), email)
    return list(unique.values())


def _resolve(country: str | None, tax_id: str | None) -> tuple[list[str], list[User]]:
    """Адреса правил региона (или резерва) без дублей и менеджеры с учётной записью, давшие адрес."""
    rules = ManagerRoutingRule.objects.filter(is_active=True).select_related("manager__assistant")

    key = region_key(country, tax_id)
    matched = rules.filter(match_type=key[0], match_value=key[1]) if key is not None else rules.none()

    emails, managers = _rule_recipients(matched)

    if not emails:
        logger.warning(
            "Manager region routing fell back to default recipients",
            extra={
                "country": country,
                "tax_id_prefix": (tax_id or "")[:2],
                "action": "manager_region_routing_fallback",
            },
        )
        emails, managers = _rule_recipients(rules.filter(match_type=ManagerRoutingRule.MATCH_FALLBACK))

    # Удаляем дубликаты, сохраняя порядок.
    unique_managers = list({manager.pk: manager for manager in managers}.values())
    return list(dict.fromkeys(emails)), unique_managers


def _rule_recipients(rules: QuerySet[ManagerRoutingRule]) -> tuple[list[str], list[User]]:
    """
    Адрес правила: email учётной записи менеджера, иначе ``manager_email``.

    Правило заблокированного менеджера адреса не даёт (стори 42.7, решение 17):
    ни его email, ни ``manager_email`` — письмо уходит по резерву. Вторым
    значением — менеджеры с учётной записью, давшие адрес (их помощники тоже
    получат письмо, GH-462).
    """
    emails: list[str] = []
    managers: list[User] = []
    for rule in rules:
        manager = rule.manager
        if manager is not None and not manager.is_active:
            continue
        if manager is not None and manager.email:
            emails.append(str(manager.email))
            managers.append(manager)
        elif rule.manager_email:
            emails.append(str(rule.manager_email))
    return emails, managers
