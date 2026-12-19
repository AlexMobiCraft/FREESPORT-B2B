"""
Автоснятие связок «менеджер → помощник» (GH-462, решение владельца 7).

Как только сотрудник перестаёт годиться в помощники (`assistant_candidate_q`):
его блокируют, переводят в «Маркетинг» или «Руководители», снимают
`is_staff`, — связки, где он помощник, снимаются, а на каждого менеджера
пишется запись журнала `change_staff_assistant`. Один сервис на все входы:
карточка и действие блокировки в `/admin/` и `/supervisor/`. Вызывается после
сохранения групп. После разблокировки или возврата в «Менеджеры» связка сама
не восстанавливается.

Правки мимо админки (shell, импорт) связку не снимают — их нейтрализует
определение помощника: негодный помощник не видит клиентов и не получает писем.
"""

from __future__ import annotations

from apps.common.models import AuditLog
from apps.users.models import User
from apps.users.staff_roles import MARKETING_GROUP, assistant_candidate_q

REASON_BLOCKED = "blocked"
REASON_MARKETING = "marketing"
REASON_INELIGIBLE = "ineligible"


def ineligibility_reason(user: User) -> str:
    """Почему сотрудник не годится в помощники: для записи журнала."""
    if not user.is_active:
        return REASON_BLOCKED
    if user.groups.filter(name=MARKETING_GROUP).exists():
        return REASON_MARKETING
    return REASON_INELIGIBLE


def log_assistant_change(
    *,
    actor: User | None,
    manager: User,
    old_email: str | None,
    new_email: str | None,
    ip_address: str,
    user_agent: str,
    reason: str | None = None,
) -> None:
    """Запись `change_staff_assistant`: объект — менеджер, «было/стало» — email помощника."""
    changes: dict[str, object] = {
        "email": str(manager.email or ""),
        "old": old_email or None,
        "new": new_email or None,
    }
    if reason:
        changes["reason"] = reason
    AuditLog.log_action(
        user=actor,
        action="change_staff_assistant",
        resource_type="User",
        resource_id=manager.pk,
        changes=changes,
        ip_address=ip_address,
        user_agent=user_agent,
    )


def release_ineligible_assistant_links(
    assistant: User, *, actor: User | None, ip_address: str, user_agent: str
) -> list[User]:
    """
    Снимает связки, где `assistant` — помощник, если он больше не годится.

    Возвращает менеджеров, у которых связка снята, — для сообщения пользователю.
    Без связок — один запрос чтения и ни одного запроса записи.
    """
    managers = list(User.objects.filter(assistant=assistant).order_by("pk"))
    if not managers:
        return []
    if User.objects.filter(pk=assistant.pk).filter(assistant_candidate_q()).exists():
        return []
    reason = ineligibility_reason(assistant)
    User.objects.filter(pk__in=[manager.pk for manager in managers], assistant=assistant).update(assistant=None)
    for manager in managers:
        manager.assistant = None
        log_assistant_change(
            actor=actor,
            manager=manager,
            old_email=str(assistant.email or ""),
            new_email=None,
            reason=reason,
            ip_address=ip_address,
            user_agent=user_agent,
        )
    return managers
