"""
Перечень действий сотрудников для журнала руководителя (стори 42.9).

Код записи `AuditLog.action` → подпись действия в ленте `/supervisor/journal/`.
В ленту попадают только эти коды: служебные записи (`role_from_1c` импорта 1С
и любые будущие) остаются в сыром журнале `/admin/`.

Модуль листовой, без импортов. Перечень читают двое: лента
(`apps.common.staff_journal`) и охрана удаления автора записей в
`apps.users.admin.UserAdmin.get_deleted_objects`. Держать перечень в модуле
ленты нельзя: `users/admin → common/staff_journal → users/manager_admin →
users/admin` — цикл импорта.

Новый код действия (стори 42.10 — массовая передача и замещение) добавляется
сюда с подписью, а его подробности — в `staff_journal.describe`; иначе записи
молча не попадут в ленту.
"""

STAFF_ACTIONS: dict[str, str] = {
    "verify_b2b": "Подтверждение B2B-заявки",
    "approve_b2b": "Верификация клиента",
    "reject_b2b": "Отказ в верификации",
    "block_user": "Блокировка клиента",
    "unblock_user": "Разблокировка клиента",
    "change_password": "Сброс пароля",
    "link_1c_customer": "Привязка к контрагенту 1С",
    "update_order": "Изменение заказа",
    "assign_responsible_manager": "Назначение ответственного менеджера",
    "change_user_role": "Смена роли клиента",
    "change_routing_rule": "Изменение правила региона",
    "create_staff": "Создание сотрудника",
    "block_staff": "Блокировка сотрудника",
    "unblock_staff": "Разблокировка сотрудника",
    "change_staff_group": "Смена группы сотрудника",
    "change_staff_assistant": "Смена помощника менеджера",
    "newsletter_send": "Рассылка подписчикам",
}
