"""
Email аккаунта без учёта регистра (spec-email-case-insensitive-capslock).

Email хранится нормализованным (`strip().lower()`), все поиски нормализуют
ввод: вход через API, Django-админку и Basic-auth обмена 1С, сброс пароля.
Дубль по регистру в обход save() не проходит constraint `users_email_lower_uniq`.
"""

from __future__ import annotations

import base64
import time
from unittest.mock import patch

import pytest
from django.contrib.admin.sites import site
from django.contrib.auth.models import Permission
from django.db import IntegrityError, transaction
from django.test import Client, RequestFactory
from django.urls import reverse
from rest_framework import status
from rest_framework.test import APIClient

from apps.users.admin import UserAdmin
from apps.users.models import User, normalize_account_email

pytestmark = [pytest.mark.integration, pytest.mark.django_db]

PASSWORD = "StrongPassword123!"
PASSWORD_RESET_URL = "/api/v1/auth/password-reset/"
EXCHANGE_URL = "/api/integration/1c/exchange/"


def unique_email(prefix: str) -> str:
    return f"{prefix}_{time.time_ns()}@mail.ru"


def mixed_case(email: str) -> str:
    """` Ivan_…@MAIL.ru ` — тот же адрес в другом регистре и с пробелами."""
    local, domain = email.split("@")
    return f" {local.capitalize()}@{domain.upper()} "


@pytest.mark.parametrize(
    ("raw", "expected"),
    [(" Ivan@Mail.ru ", "ivan@mail.ru"), ("", None), ("   ", None), (None, None)],
)
def test_normalize_account_email(raw, expected):
    assert normalize_account_email(raw) == expected


class TestStorage:
    def test_save_stores_normalized_email(self):
        user = User(email=" Ivan_Save@Mail.ru ", first_name="Иван")
        user.save()

        assert User.objects.values_list("email", flat=True).get(pk=user.pk) == "ivan_save@mail.ru"

    def test_empty_email_is_stored_as_null(self):
        user = User(email="", first_name="Пусто")
        user.save()

        assert User.objects.values_list("email", flat=True).get(pk=user.pk) is None

    def test_case_duplicate_bypassing_save_hits_constraint(self):
        email = unique_email("constraint")
        User.objects.create_user(email=email, password=PASSWORD)
        other = User.objects.create_user(email=unique_email("other"), password=PASSWORD)

        with pytest.raises(IntegrityError), transaction.atomic():
            User.objects.filter(pk=other.pk).update(email=email.upper())

    def test_get_by_natural_key_ignores_case(self):
        email = unique_email("natural")
        user = User.objects.create_user(email=email, password=PASSWORD)

        assert User.objects.get_by_natural_key(mixed_case(email)) == user

    @pytest.mark.parametrize("username", ["", "   ", None])
    def test_get_by_natural_key_empty_is_does_not_exist(self, username):
        """Пустой логин — DoesNotExist, а не get(email=None) → IS NULL."""
        User.objects.create(first_name="Без email 1")
        User.objects.create(first_name="Без email 2")

        with pytest.raises(User.DoesNotExist):
            User.objects.get_by_natural_key(username)

    @pytest.mark.parametrize("email", ["", "   "])
    def test_create_user_rejects_blank_email(self, email):
        with pytest.raises(ValueError):
            User.objects.create_user(email=email, password=PASSWORD)


class TestLogin:
    def test_api_login_with_other_case(self):
        email = unique_email("login")
        User.objects.create_user(email=email, password=PASSWORD, role="retail")

        response = APIClient().post(
            reverse("users:login"), {"email": mixed_case(email), "password": PASSWORD}, format="json"
        )

        assert response.status_code == status.HTTP_200_OK
        assert "access" in str(response.data)

    def test_api_login_error_text_unchanged(self):
        response = APIClient().post(
            reverse("users:login"), {"email": unique_email("nobody"), "password": PASSWORD}, format="json"
        )

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert "Неверный email или пароль." in str(response.data)

    def test_admin_login_with_other_case(self):
        email = unique_email("admin")
        User.objects.create_superuser(email=email, password=PASSWORD)
        client = Client()

        response = client.post(
            "/admin/login/?next=/admin/",
            {"username": email.upper(), "password": PASSWORD},
        )

        assert response.status_code == 302
        assert int(client.session["_auth_user_id"]) == User.objects.get(email=email).pk

    def test_1c_basic_auth_with_other_case(self):
        email = unique_email("exchange")
        user = User.objects.create_user(email=email, password=PASSWORD)
        user.user_permissions.add(
            Permission.objects.get(content_type__app_label="integrations", codename="can_exchange_1c")
        )
        credentials = f"{email.upper()}:{PASSWORD}".encode()
        auth_header = "Basic " + base64.b64encode(credentials).decode("ascii")

        response = APIClient().get(EXCHANGE_URL, data={"mode": "checkauth"}, HTTP_AUTHORIZATION=auth_header)

        assert response.status_code == status.HTTP_200_OK
        assert response.content.decode("utf-8").splitlines()[0] == "success"

    @pytest.mark.parametrize("login", ["", "   "])
    def test_1c_basic_auth_with_empty_login_is_rejected(self, login):
        """Записей с email=NULL много: пустой логин даёт 401/403, а не 500."""
        User.objects.create(first_name="Без email 1")
        User.objects.create(first_name="Без email 2")
        auth_header = "Basic " + base64.b64encode(f"{login}:{PASSWORD}".encode()).decode("ascii")

        response = APIClient().get(EXCHANGE_URL, data={"mode": "checkauth"}, HTTP_AUTHORIZATION=auth_header)

        assert response.status_code in (status.HTTP_401_UNAUTHORIZED, status.HTTP_403_FORBIDDEN)


def test_password_reset_with_other_case_reaches_owner():
    email = unique_email("reset")
    owner = User.objects.create_user(email=email, password=PASSWORD, role="retail")

    with patch("apps.users.views.authentication.send_password_reset_email.delay") as send_email:
        response = APIClient().post(PASSWORD_RESET_URL, {"email": email.upper()}, format="json")

    assert response.status_code == status.HTTP_200_OK
    send_email.assert_called_once()
    assert send_email.call_args.args[0] == owner.pk


def test_user_admin_form_rejects_case_duplicate():
    """Форма админки показывает violation_error_message constraint'а, а не 500."""
    existing = unique_email("admin_form")
    User.objects.create_user(email=existing, password=PASSWORD)
    target = User.objects.create_user(email=unique_email("target"), password=PASSWORD)
    superuser = User.objects.create_superuser(email=unique_email("root"), password=PASSWORD)
    request = RequestFactory().get("/admin/")
    request.user = superuser

    model_admin = UserAdmin(User, site)
    form_class = model_admin.get_form(request, target, change=True)
    unbound = form_class(instance=target)
    data = {}
    for name, bound_field in unbound.fields.items():
        value = unbound[name].value()
        if value is None:
            continue
        if isinstance(value, (list, tuple)):
            data[name] = [str(item.pk) if hasattr(item, "pk") else item for item in value]
        else:
            data[name] = value
    data["email"] = existing.upper()

    form = form_class(data=data, instance=target)

    assert not form.is_valid()
    assert "Пользователь с таким email уже существует." in str(form.errors)
