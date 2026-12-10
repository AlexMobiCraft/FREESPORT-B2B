"""
Unit-тесты помощников менеджеров (GH-462): определение помощника и автоснятие связок.

- `assistant_candidate_q` — одно определение годности помощника;
- `release_ineligible_assistant_links` — снимает связки негодного помощника,
  пишет `change_staff_assistant` на каждого менеджера с причиной и ничего не
  пишет, если связок нет или помощник годится;
- `limit_assistant_field` / `validate_assistant_candidate` — выбор и проверка поля.
"""

from __future__ import annotations

import itertools

import pytest
from django import forms
from django.contrib.auth.models import Group
from django.core.exceptions import ValidationError
from django.db import connection
from django.test.utils import CaptureQueriesContext

from apps.common.models import AuditLog
from apps.users.models import User
from apps.users.services.assistants import release_ineligible_assistant_links
from apps.users.staff_roles import (
    MANAGERS_GROUP,
    MARKETING_GROUP,
    SUPERVISORS_GROUP,
    assistant_candidate_q,
    limit_assistant_field,
    validate_assistant_candidate,
)

pytestmark = [pytest.mark.unit, pytest.mark.django_db]

_counter = itertools.count()


def staff(*groups: str, **extra) -> User:
    defaults = {"email": f"staff{next(_counter)}@optisport.ru", "is_staff": True}
    defaults.update(extra)
    user = User.objects.create_user(password="StrongPassword123!", **defaults)
    for name in groups:
        user.groups.add(Group.objects.get_or_create(name=name)[0])
    return User.objects.get(pk=user.pk)


def link(manager: User, assistant: User) -> None:
    User.objects.filter(pk=manager.pk).update(assistant=assistant)


def release(assistant: User, actor: User | None = None) -> list[User]:
    return release_ineligible_assistant_links(assistant, actor=actor, ip_address="127.0.0.1", user_agent="test")


def assistant_logs():
    return AuditLog.objects.filter(action="change_staff_assistant").order_by("pk")


class TestAssistantCandidate:
    def candidates(self) -> set[int]:
        return set(User.objects.filter(assistant_candidate_q()).values_list("pk", flat=True))

    def test_only_active_staff_managers_without_supervisor_role(self):
        good = staff(MANAGERS_GROUP)
        also_marketing = staff(MANAGERS_GROUP, MARKETING_GROUP)
        excluded = [
            staff(MANAGERS_GROUP, is_active=False),
            staff(MANAGERS_GROUP, is_staff=False),
            staff(MANAGERS_GROUP, SUPERVISORS_GROUP),
            staff(SUPERVISORS_GROUP),
            staff(MARKETING_GROUP),
            staff(),
            User.objects.create_superuser(email=f"root{next(_counter)}@optisport.ru", password="x"),
        ]
        root = excluded[-1]
        root.groups.add(Group.objects.get_or_create(name=MANAGERS_GROUP)[0])

        candidates = self.candidates()
        assert {good.pk, also_marketing.pk} <= candidates
        assert not candidates & {user.pk for user in excluded}

    def test_two_groups_give_single_row(self):
        user = staff(MANAGERS_GROUP, MARKETING_GROUP)
        assert User.objects.filter(assistant_candidate_q(), pk=user.pk).count() == 1


class TestRelease:
    @pytest.fixture
    def actor(self) -> User:
        return staff(SUPERVISORS_GROUP)

    def test_blocked_assistant_released_from_all_managers(self, actor):
        assistant = staff(MANAGERS_GROUP, email="assist@optisport.ru")
        milovanov, lopatina = staff(MANAGERS_GROUP), staff(MANAGERS_GROUP)
        other = staff(MANAGERS_GROUP)
        link(milovanov, assistant)
        link(lopatina, assistant)
        link(other, staff(MANAGERS_GROUP))
        User.objects.filter(pk=assistant.pk).update(is_active=False)
        assistant.refresh_from_db()

        released = release(assistant, actor)

        assert [m.pk for m in released] == sorted([milovanov.pk, lopatina.pk])
        assert not User.objects.filter(assistant=assistant).exists()
        assert User.objects.get(pk=other.pk).assistant_id is not None
        logs = list(assistant_logs())
        assert [log.resource_id for log in logs] == [str(pk) for pk in sorted([milovanov.pk, lopatina.pk])]
        for log in logs:
            assert log.user == actor
            assert log.resource_type == "User"
            assert log.details["changes"]["old"] == "assist@optisport.ru"
            assert log.details["changes"]["new"] is None
            assert log.details["changes"]["reason"] == "blocked"

    @pytest.mark.parametrize(
        "change, reason",
        [
            ("marketing", "marketing"),
            ("supervisor", "ineligible"),
            ("not_staff", "ineligible"),
        ],
    )
    def test_reason(self, actor, change, reason):
        assistant = staff(MANAGERS_GROUP)
        manager = staff(MANAGERS_GROUP)
        link(manager, assistant)
        if change == "marketing":
            assistant.groups.set([Group.objects.get_or_create(name=MARKETING_GROUP)[0]])
        elif change == "supervisor":
            assistant.groups.add(Group.objects.get_or_create(name=SUPERVISORS_GROUP)[0])
        else:
            User.objects.filter(pk=assistant.pk).update(is_staff=False)
            assistant.refresh_from_db()

        assert release(assistant, actor) == [manager]
        assert assistant_logs().get().details["changes"]["reason"] == reason

    def test_eligible_assistant_keeps_links_and_writes_nothing(self, actor):
        assistant = staff(MANAGERS_GROUP)
        manager = staff(MANAGERS_GROUP)
        link(manager, assistant)

        assert release(assistant, actor) == []
        assert User.objects.get(pk=manager.pk).assistant_id == assistant.pk
        assert not assistant_logs().exists()

    def test_without_links_no_writes(self, actor):
        assistant = staff(MANAGERS_GROUP, is_active=False)

        with CaptureQueriesContext(connection) as queries:
            assert release(assistant, actor) == []

        assert len(queries) == 1
        assert queries[0]["sql"].lstrip().upper().startswith("SELECT")


class TestAssistantField:
    class Form(forms.Form):
        assistant = forms.ModelChoiceField(queryset=User.objects.none(), required=False)

    def test_choices_exclude_manager_and_ineligible_but_keep_current(self):
        manager = staff(MANAGERS_GROUP)
        good = staff(MANAGERS_GROUP)
        stale = staff(MANAGERS_GROUP, is_active=False)
        marketing = staff(MARKETING_GROUP)
        boss = staff(SUPERVISORS_GROUP)
        form = self.Form()

        limit_assistant_field(form.fields["assistant"], stale.pk, manager.pk)

        choices = set(form.fields["assistant"].queryset.values_list("pk", flat=True))
        assert {good.pk, stale.pk} <= choices
        assert not choices & {manager.pk, marketing.pk, boss.pk}

    def test_extra_condition_narrows_choices(self):
        manager = staff(MANAGERS_GROUP)
        allowed, denied = staff(MANAGERS_GROUP), staff(MANAGERS_GROUP)
        form = self.Form()
        from django.db.models import Q

        limit_assistant_field(form.fields["assistant"], None, manager.pk, ~Q(pk=denied.pk))

        choices = set(form.fields["assistant"].queryset.values_list("pk", flat=True))
        assert allowed.pk in choices
        assert denied.pk not in choices

    def test_validator(self):
        manager = staff(MANAGERS_GROUP)
        validate_assistant_candidate(None, manager.pk)
        validate_assistant_candidate(staff(MANAGERS_GROUP), manager.pk)
        with pytest.raises(ValidationError):
            validate_assistant_candidate(manager, manager.pk)
        with pytest.raises(ValidationError):
            validate_assistant_candidate(staff(MARKETING_GROUP), manager.pk)
