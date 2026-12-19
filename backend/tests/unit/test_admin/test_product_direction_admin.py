"""
Направления экипировки в `/admin/` (GH-461, часть A).

Поле «Экипировка для» с autocomplete, фильтры «Направление» и «Раздел каталога»,
массовые действия через промежуточную страницу, список направлений и подтверждение
удаления, которое считает товары, а не отметки.
"""

from __future__ import annotations

import pytest
from django.contrib.admin.helpers import ACTION_CHECKBOX_NAME

from apps.products.direction_admin import MARKED_PRODUCTS_LABEL
from apps.products.factories import CategoryFactory, ProductDirectionFactory, ProductFactory
from apps.products.models import Product, ProductDirection
from apps.users.models import User
from tests.conftest import get_unique_suffix

PRODUCTS_URL = "/admin/products/product/"
DIRECTIONS_URL = "/admin/products/productdirection/"
THROUGH = Product.directions.through


@pytest.fixture
def admin_client(client):
    owner = User.objects.create_superuser(email=f"owner_{get_unique_suffix()}@example.com", password="pass-12345")
    client.force_login(owner)
    return client


def _messages(response) -> list[str]:
    return [str(message) for message in response.context["messages"]]


def _result_pks(response) -> list[int]:
    return [obj.pk for obj in response.context["cl"].result_list]


def _filter_spec(response, title: str):
    return next(spec for spec in response.context["cl"].filter_specs if spec.title == title)


@pytest.mark.django_db
class TestProductCard:
    def test_directions_field_is_autocomplete(self, admin_client):
        product = ProductFactory()

        response = admin_client.get(f"{PRODUCTS_URL}{product.pk}/change/")

        assert response.status_code == 200
        form = response.context["adminform"].form
        assert form.fields["directions"].label == "Экипировка для"
        html = response.content.decode()
        assert 'name="directions"' in html
        assert "admin-autocomplete" in html

    def test_autocomplete_offers_hidden_directions(self, admin_client):
        visible = ProductDirectionFactory(name=f"Экипировка для бокса {get_unique_suffix()}")
        hidden = ProductDirectionFactory(name=f"Экипировка для бокса {get_unique_suffix()}", is_active=False)

        response = admin_client.get(
            "/admin/autocomplete/",
            {"app_label": "products", "model_name": "product", "field_name": "directions", "term": "бокса"},
        )

        assert response.status_code == 200
        ids = {int(item["id"]) for item in response.json()["results"]}
        assert {visible.pk, hidden.pk} <= ids

    def test_field_accepts_several_and_hidden_directions(self, admin_client):
        product = ProductFactory()
        boxing = ProductDirectionFactory()
        hidden = ProductDirectionFactory(is_active=False)

        response = admin_client.get(f"{PRODUCTS_URL}{product.pk}/change/")

        field = response.context["adminform"].form.fields["directions"]
        assert set(field.clean([boxing.pk, hidden.pk])) == {boxing, hidden}


@pytest.mark.django_db
class TestDirectionListFilter:
    def test_choices_any_none_without_duplicates(self, admin_client):
        boxing, mma = ProductDirectionFactory(), ProductDirectionFactory()
        marked = ProductFactory()
        marked.directions.set([boxing, mma])
        unmarked = ProductFactory()

        response = admin_client.get(PRODUCTS_URL, {"direction": "any"})
        assert _result_pks(response) == [marked.pk]
        assert response.context["cl"].result_count == 1

        response = admin_client.get(PRODUCTS_URL, {"direction": "none"})
        assert unmarked.pk in _result_pks(response)
        assert marked.pk not in _result_pks(response)

        response = admin_client.get(PRODUCTS_URL, {"direction": str(boxing.pk)})
        assert _result_pks(response) == [marked.pk]

        spec = _filter_spec(response, "Направление")
        choices = [str(choice["display"]) for choice in spec.choices(response.context["cl"])]
        assert choices[-2:] == ["Любое", "Без направления"]
        assert boxing.name in choices and mma.name in choices

    def test_hidden_direction_labelled_hidden(self, admin_client):
        hidden = ProductDirectionFactory(is_active=False)
        visible = ProductDirectionFactory()
        ProductFactory().directions.add(hidden)

        response = admin_client.get(PRODUCTS_URL)

        labels = dict(_filter_spec(response, "Направление").lookup_choices)
        assert labels[str(hidden.pk)] == f"{hidden.name} (скрыто)"
        assert labels[str(visible.pk)] == visible.name


@pytest.mark.django_db
class TestCatalogSectionFilter:
    def test_branch_with_all_descendants_including_inactive(self, admin_client):
        root = CategoryFactory(name=f"СПОРТ-{get_unique_suffix()}")
        branch = CategoryFactory(name="Единоборства", parent=root)
        middle = CategoryFactory(name="Перчатки", parent=branch, is_active=False)
        leaf = CategoryFactory(name="Для ММА", parent=middle)
        deep = CategoryFactory(name="Детские", parent=leaf)
        outside = CategoryFactory(name="Мячи", parent=root)
        in_branch = [ProductFactory(category=category) for category in (branch, middle, leaf, deep)]
        inactive = ProductFactory(category=leaf, is_active=False)
        other = ProductFactory(category=outside)

        response = admin_client.get(PRODUCTS_URL, {"catalog_section": str(branch.pk)})

        assert response.status_code == 200
        pks = set(_result_pks(response))
        assert pks == {product.pk for product in in_branch} | {inactive.pk}
        assert other.pk not in pks

        labels = dict(_filter_spec(response, "Раздел каталога").lookup_choices)
        assert labels[str(deep.pk)] == f"{root.name} › Единоборства › Перчатки › Для ММА › Детские"

    def test_exact_category_filter_kept(self, admin_client):
        # Фильтр по связи выводится, только если выбирать есть из чего
        ProductFactory(), ProductFactory()
        ProductDirectionFactory()

        response = admin_client.get(PRODUCTS_URL, {"category__id__exact": str(Product.objects.first().category_id)})

        assert response.status_code == 200
        assert response.context["cl"].result_count == 1
        titles = [str(spec.title) for spec in response.context["cl"].filter_specs]
        assert titles.index("Категория") < titles.index("Раздел каталога") < titles.index("Направление")


@pytest.mark.django_db
class TestDirectionActions:
    def test_choice_page_lists_hidden_directions(self, admin_client):
        product = ProductFactory()
        hidden = ProductDirectionFactory(is_active=False)

        response = admin_client.post(
            PRODUCTS_URL,
            {"action": "add_to_direction", "index": "0", ACTION_CHECKBOX_NAME: [str(product.pk)]},
        )

        assert response.status_code == 200
        assert response.templates[0].name == "admin/products/product/direction_action.html"
        html = response.content.decode()
        assert f"{hidden.name} (скрыто)" in html
        assert f'name="{ACTION_CHECKBOX_NAME}" value="{product.pk}"' in html

    def test_add_counts_only_new_marks(self, admin_client):
        boxing = ProductDirectionFactory()
        already, fresh = ProductFactory(), ProductFactory()
        already.directions.add(boxing)

        response = admin_client.post(
            PRODUCTS_URL,
            {
                "action": "add_to_direction",
                "index": "0",
                "select_across": "0",
                "apply": "1",
                "direction": str(boxing.pk),
                ACTION_CHECKBOX_NAME: [str(already.pk), str(fresh.pk)],
            },
            follow=True,
        )

        assert f"Добавлено в „{boxing.name}“: 1" in _messages(response)
        assert THROUGH.objects.filter(productdirection=boxing).count() == 2

    def test_remove(self, admin_client):
        boxing = ProductDirectionFactory()
        marked, unmarked = ProductFactory(), ProductFactory()
        marked.directions.add(boxing)

        response = admin_client.post(
            PRODUCTS_URL,
            {
                "action": "remove_from_direction",
                "index": "0",
                "select_across": "0",
                "apply": "1",
                "direction": str(boxing.pk),
                ACTION_CHECKBOX_NAME: [str(marked.pk), str(unmarked.pk)],
            },
            follow=True,
        )

        assert f"Убрано из „{boxing.name}“: 1" in _messages(response)
        assert not THROUGH.objects.filter(productdirection=boxing).exists()
        assert Product.objects.filter(pk__in=[marked.pk, unmarked.pk]).count() == 2

    def test_select_across_applies_to_whole_filtered_set(self, admin_client):
        root = CategoryFactory()
        branch = CategoryFactory(parent=root)
        leaf = CategoryFactory(parent=branch)
        boxing = ProductDirectionFactory()
        in_branch = [ProductFactory(category=leaf) for _ in range(3)]
        already = ProductFactory(category=branch)
        already.directions.add(ProductDirectionFactory())  # не «без направления» — вне набора
        outside = ProductFactory()
        query = f"?catalog_section={branch.pk}&direction=none"

        # Шаг 1: «Выбрать все» — на странице подтверждения ровно один `_selected_action`
        response = admin_client.post(
            PRODUCTS_URL + query,
            {
                "action": "add_to_direction",
                "index": "0",
                "select_across": "1",
                ACTION_CHECKBOX_NAME: [str(product.pk) for product in in_branch],
            },
        )
        assert response.status_code == 200
        html = response.content.decode()
        assert html.count(f'name="{ACTION_CHECKBOX_NAME}"') == 1
        assert 'name="select_across" value="1"' in html

        # Шаг 2: форма страницы — один pk, фильтры в строке запроса
        response = admin_client.post(
            PRODUCTS_URL + query,
            {
                "action": "add_to_direction",
                "index": "0",
                "select_across": "1",
                "apply": "1",
                "direction": str(boxing.pk),
                ACTION_CHECKBOX_NAME: [str(in_branch[0].pk)],
            },
            follow=True,
        )

        assert f"Добавлено в „{boxing.name}“: 3" in _messages(response)
        marked = set(THROUGH.objects.filter(productdirection=boxing).values_list("product_id", flat=True))
        assert marked == {product.pk for product in in_branch}
        assert outside.pk not in marked
        # При тех же фильтрах список пуст
        response = admin_client.get(PRODUCTS_URL + query)
        assert _result_pks(response) == []


@pytest.mark.django_db
class TestProductDirectionAdmin:
    def test_changelist_counts_all_marked_products(self, admin_client):
        boxing = ProductDirectionFactory()
        ProductFactory().directions.add(boxing)
        ProductFactory(is_active=False).directions.add(boxing)

        response = admin_client.get(DIRECTIONS_URL)

        assert response.status_code == 200
        row = next(obj for obj in response.context["cl"].result_list if obj.pk == boxing.pk)
        assert response.context["cl"].model_admin.products_count(row) == 2

    def test_slug_read_only_and_kept_on_rename(self, admin_client):
        direction = ProductDirectionFactory()
        slug = direction.slug

        response = admin_client.post(
            f"{DIRECTIONS_URL}{direction.pk}/change/",
            {"name": f"Новое {get_unique_suffix()}", "slug": "hacked", "sort_order": "5", "is_active": "on"},
        )

        assert response.status_code == 302
        direction.refresh_from_db()
        assert direction.slug == slug
        assert direction.name.startswith("Новое ")

    def test_delete_confirmation_counts_products(self, admin_client):
        boxing = ProductDirectionFactory()
        products = [ProductFactory() for _ in range(3)]
        for product in products:
            product.directions.add(boxing)

        response = admin_client.get(f"{DIRECTIONS_URL}{boxing.pk}/delete/")

        assert response.status_code == 200
        model_count = dict(response.context["model_count"])
        assert model_count[MARKED_PRODUCTS_LABEL] == 3
        assert str(THROUGH._meta.verbose_name_plural) not in {str(key) for key in model_count}
        html = response.content.decode()
        assert f"{MARKED_PRODUCTS_LABEL}: 3" in html
        assert str(THROUGH._meta.verbose_name).capitalize() not in html
        assert "Product_directions object" not in html

        admin_client.post(f"{DIRECTIONS_URL}{boxing.pk}/delete/", {"post": "yes"})
        assert not ProductDirection.objects.filter(pk=boxing.pk).exists()
        assert Product.objects.filter(pk__in=[product.pk for product in products]).count() == 3

    def test_bulk_delete_counts_product_once(self, admin_client):
        boxing, mma = ProductDirectionFactory(), ProductDirectionFactory()
        shared, only_boxing = ProductFactory(), ProductFactory()
        shared.directions.set([boxing, mma])
        only_boxing.directions.add(boxing)

        response = admin_client.post(
            DIRECTIONS_URL,
            {"action": "delete_selected", ACTION_CHECKBOX_NAME: [str(boxing.pk), str(mma.pk)]},
        )

        assert response.status_code == 200
        model_count = dict(response.context["model_count"])
        assert model_count[MARKED_PRODUCTS_LABEL] == 2
        assert "Product_directions object" not in response.content.decode()
