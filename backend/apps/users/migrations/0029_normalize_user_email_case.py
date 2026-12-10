"""
Приводит email пользователей к инварианту: без пробелов по краям, в нижнем регистре.

После миграции адреса, отличающиеся только регистром, — один адрес. Коллизии
разбираются так (решение владельца 07.12.2026):

- среди записей адреса ровно один живой аккаунт — адрес остаётся у него,
  со «снимаемых» записей 1С он снимается (NULL), как при регистрации;
- только снимаемые записи — адрес остаётся у минимального pk, у остальных NULL;
- два и больше живых аккаунта — миграция падает, их pk в тексте ошибки:
  такие пары чистятся вручную до выката.

«Снимаемая» запись — критерий `releasable_email_owner_q()` из
`apps/users/serializers.py`, повторённый полями: historical model не видит
методов менеджера. Снятые адреса и pk печатаются в stdout. Повторный прогон
ничего не меняет. Constraint по Lower("email") добавляет следующая миграция,
чтобы CREATE UNIQUE INDEX не попал в одну транзакцию с этими UPDATE.
"""

import sys
from collections import defaultdict

from django.db import migrations

ROLE_UNREGISTERED = "unregistered"


def is_releasable(user) -> bool:
    """Повтор `releasable_email_owner_q()` на полях historical model."""
    password = user.password
    return (
        user.created_in_1c is True
        and user.role == ROLE_UNREGISTERED
        and user.verification_status == "unverified"
        and (not password or password.startswith("!"))
        and not user.is_staff
        and not user.is_superuser
    )


def normalize_user_emails(apps, schema_editor):
    User = apps.get_model("users", "User")
    manager = User._base_manager

    groups: dict[str, list] = defaultdict(list)
    blank_pks: list[int] = []
    users = manager.exclude(email__isnull=True).only(
        "pk",
        "email",
        "password",
        "role",
        "created_in_1c",
        "verification_status",
        "is_staff",
        "is_superuser",
    )
    for user in users.order_by("pk"):
        normalized = user.email.strip().lower()
        if normalized:
            groups[normalized].append(user)
        else:
            blank_pks.append(user.pk)

    if blank_pks:
        manager.filter(pk__in=blank_pks).update(email=None)

    conflicts = []
    plan = []
    for normalized, members in groups.items():
        if len(members) == 1:
            keeper, losers = members[0], []
        else:
            live = [user for user in members if not is_releasable(user)]
            if len(live) > 1:
                conflicts.append(f"{normalized}: pk={sorted(user.pk for user in live)}")
                continue
            keeper = live[0] if live else members[0]
            losers = [user for user in members if user.pk != keeper.pk]
        plan.append((normalized, keeper, losers))

    if conflicts:
        raise RuntimeError(
            "Несколько живых аккаунтов с email, отличающимся только регистром. "
            "Разведите их вручную до выката: " + "; ".join(conflicts)
        )

    # Сначала снять адреса, потом нормализовать оставшиеся: нормализованное
    # значение может совпадать с текущим адресом снимаемой записи (unique).
    for normalized, keeper, losers in plan:
        for loser in losers:
            manager.filter(pk=loser.pk).update(email=None)
            sys.stdout.write(
                f"\n  users.0029: email {loser.email!r} снят с записи 1С pk={loser.pk} "
                f"(адрес остаётся у pk={keeper.pk})"
            )
    for normalized, keeper, _losers in plan:
        if keeper.email != normalized:
            manager.filter(pk=keeper.pk).update(email=normalized)


class Migration(migrations.Migration):
    dependencies = [
        ("users", "0028_dealer_role"),
    ]

    operations = [
        migrations.RunPython(normalize_user_emails, migrations.RunPython.noop),
    ]
