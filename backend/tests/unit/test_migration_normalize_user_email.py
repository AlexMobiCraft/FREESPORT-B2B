"""
Unit-тесты data-миграции 0029: email пользователей в нижнем регистре.

Функция миграции вызывается напрямую с реальной моделью. В тестовой БД уже
стоит constraint `users_email_lower_uniq` из 0030, поэтому дубли по регистру
создать нельзя: тест снимает индекс внутри своей транзакции (DDL в PostgreSQL
транзакционен, после теста индекс возвращается откатом).
"""

from __future__ import annotations

import importlib

import pytest
from django.contrib.auth import get_user_model
from django.db import connection

migration_module = importlib.import_module("apps.users.migrations.0029_normalize_user_email_case")

User = get_user_model()

pytestmark = [pytest.mark.unit, pytest.mark.django_db]


class _AppsStub:
    def get_model(self, app_label: str, model_name: str):
        return User


@pytest.fixture(autouse=True)
def drop_lower_email_constraint():
    with connection.cursor() as cursor:
        cursor.execute("DROP INDEX users_email_lower_uniq")


def _run():
    migration_module.normalize_user_emails(_AppsStub(), None)


def _make_user(raw_email: str | None, *, releasable: bool, **overrides) -> User:
    """Создаёт запись и пишет email в обход save(), который его нормализует."""
    defaults = {"email": None, "first_name": "Тест", "role": "retail"}
    if releasable:
        defaults.update(role="unregistered", created_in_1c=True, verification_status="unverified")
    defaults.update(overrides)
    user = User(**defaults)
    if not releasable:
        user.set_password("StrongPassword123!")
    user.save()
    User.objects.filter(pk=user.pk).update(email=raw_email)
    return user


def _email(user: User) -> str | None:
    return User.objects.values_list("email", flat=True).get(pk=user.pk)


def test_normalizes_single_address():
    user = _make_user(" Ivan@Mail.RU ", releasable=False)

    _run()

    assert _email(user) == "ivan@mail.ru"


def test_blank_address_becomes_null():
    user = _make_user("   ", releasable=True)

    _run()

    assert _email(user) is None


def test_releasable_and_live_collision_keeps_live(capsys):
    record = _make_user("Galamasuk@mail.ru", releasable=True)
    live = _make_user("galamasuk@mail.ru", releasable=False)

    _run()

    assert _email(record) is None
    assert _email(live) == "galamasuk@mail.ru"
    out = capsys.readouterr().out
    assert f"pk={record.pk}" in out
    assert "Galamasuk@mail.ru" in out


def test_live_with_capitals_keeps_address_normalized():
    live = _make_user("Owner@Mail.ru", releasable=False)
    record = _make_user("owner@mail.ru", releasable=True)

    _run()

    assert _email(live) == "owner@mail.ru"
    assert _email(record) is None


def test_only_releasable_records_keep_min_pk():
    first = _make_user("Twin@Mail.ru", releasable=True)
    second = _make_user("twin@mail.ru", releasable=True)
    third = _make_user("TWIN@MAIL.RU", releasable=True)

    _run()

    assert _email(first) == "twin@mail.ru"
    assert _email(second) is None
    assert _email(third) is None


def test_staff_flag_makes_record_live():
    """Критерий снимаемой записи — releasable_email_owner_q(): флаг сотрудника её исключает."""
    staff_record = _make_user("Staff@Mail.ru", releasable=True, is_staff=True)
    record = _make_user("staff@mail.ru", releasable=True)

    _run()

    assert _email(staff_record) == "staff@mail.ru"
    assert _email(record) is None


def test_two_live_accounts_fail_with_pks():
    first = _make_user("Pair@Mail.ru", releasable=False)
    second = _make_user("pair@mail.ru", releasable=False)

    with pytest.raises(RuntimeError) as error:
        _run()

    assert str(first.pk) in str(error.value)
    assert str(second.pk) in str(error.value)
    assert _email(first) == "Pair@Mail.ru"
    assert _email(second) == "pair@mail.ru"


def test_second_run_changes_nothing(capsys):
    record = _make_user("Again@Mail.ru", releasable=True)
    live = _make_user("again@mail.ru", releasable=False)
    _run()
    capsys.readouterr()

    _run()

    assert _email(record) is None
    assert _email(live) == "again@mail.ru"
    assert capsys.readouterr().out == ""
