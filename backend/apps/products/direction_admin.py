"""
Направления экипировки в админке (GH-461, часть A).

Список направлений (`ProductDirectionAdmin`) и инструменты разметки товаров: поле
«Экипировка для», фильтры «Раздел каталога» и «Направление», массовые действия
«Добавить в направление…» / «Убрать из направления…». Инструменты отданы константами
(`DIRECTION_FIELDS`, `DIRECTION_LIST_FILTERS`, `DIRECTION_ACTIONS`): `ProductAdmin`
вписывает их в свои атрибуты, а не через `get_*` — иначе их унаследовал бы `/marketing/`.
Часть B (`/manager/`, `/supervisor/`) подключит их без переделки: страница действия
открывается в текущем разделе (`request.current_app`).

Модуль не импортирует `apps.products.admin`: его импортирует `admin.py`.
"""

from __future__ import annotations

from typing import Any, cast

from django import forms
from django.contrib import admin, messages
from django.contrib.admin import SimpleListFilter
from django.contrib.admin.helpers import ACTION_CHECKBOX_NAME
from django.db import transaction
from django.db.models import Count, Exists, Model, OuterRef, QuerySet
from django.http import HttpRequest
from django.template.response import TemplateResponse
from django.utils.text import capfirst

from .admin_utils import category_path_choices, category_with_descendant_ids
from .models import Product, ProductDirection

# Поле карточки товара
DIRECTION_FIELDS = ("directions",)

# Подпись строки на странице подтверждения удаления направления (решение 7)
MARKED_PRODUCTS_LABEL = "Товаров, у которых пропадёт отметка"

DIRECTION_ACTION_TEMPLATE = "admin/products/product/direction_action.html"


def _through() -> Any:
    """Таблица отметок «товар — направление» (автоматическая through-модель M2M)."""
    return Product.directions.through


class CatalogSectionListFilter(SimpleListFilter):
    """
    «Раздел каталога»: категория вместе со всеми подкатегориями, включая неактивные.

    Штатный фильтр «Категория» (`category__id__exact`) — точное совпадение; этот
    берёт ветку целиком, чтобы разметить, например, все «Единоборства» разом.
    """

    title = "Раздел каталога"
    parameter_name = "catalog_section"

    def lookups(self, request: HttpRequest, model_admin: Any) -> list[tuple[str, str]]:
        return [(str(pk), path) for pk, path in category_path_choices()]

    def queryset(self, request: HttpRequest, queryset: QuerySet) -> QuerySet | None:
        value = self.value()
        if not value:
            return None
        try:
            category_id = int(value)
        except (TypeError, ValueError):
            return queryset.none()
        return queryset.filter(category_id__in=category_with_descendant_ids(category_id))


class DirectionListFilter(SimpleListFilter):
    """«Направление»: каждое направление, «Любое», «Без направления» (решение 9).

    Условия — `Exists` по таблице отметок: JOIN по M2M дал бы дубли строк списка.
    """

    title = "Направление"
    parameter_name = "direction"
    ANY = "any"
    NONE = "none"

    def lookups(self, request: HttpRequest, model_admin: Any) -> list[tuple[str, str]]:
        directions = [
            (str(pk), name if is_active else f"{name} (скрыто)")
            for pk, name, is_active in ProductDirection.objects.values_list("pk", "name", "is_active")
        ]
        return [*directions, (self.ANY, "Любое"), (self.NONE, "Без направления")]

    def queryset(self, request: HttpRequest, queryset: QuerySet) -> QuerySet | None:
        value = self.value()
        if not value:
            return None
        marks = _through().objects.filter(product_id=OuterRef("pk"))
        if value == self.ANY:
            return queryset.filter(Exists(marks))
        if value == self.NONE:
            return queryset.exclude(Exists(marks))
        try:
            direction_id = int(value)
        except (TypeError, ValueError):
            return queryset.none()
        return queryset.filter(Exists(marks.filter(productdirection_id=direction_id)))


DIRECTION_LIST_FILTERS = (CatalogSectionListFilter, DirectionListFilter)


class DirectionChoiceField(forms.ModelChoiceField):
    def label_from_instance(self, obj: Model) -> str:
        direction = cast(ProductDirection, obj)
        return direction.name if direction.is_active else f"{direction.name} (скрыто)"


class DirectionChoiceForm(forms.Form):
    """Выбор направления на промежуточной странице: доступны и скрытые."""

    direction = DirectionChoiceField(
        queryset=ProductDirection.objects.all(),
        label="Направление",
        empty_label=None,
        widget=forms.RadioSelect,
    )


def add_products_to_direction(direction: ProductDirection, queryset: QuerySet[Product]) -> int:
    """Отмечает товары набора; возвращает число новых отметок (уже отмеченные не считаются)."""
    through = _through()
    product_ids = set(queryset.order_by().values_list("pk", flat=True))
    existing = set(
        through.objects.filter(productdirection_id=direction.pk, product_id__in=product_ids).values_list(
            "product_id", flat=True
        )
    )
    new_ids = sorted(product_ids - existing)
    through.objects.bulk_create(
        [through(product_id=product_id, productdirection_id=direction.pk) for product_id in new_ids],
        ignore_conflicts=True,
        batch_size=1000,
    )
    return len(new_ids)


def remove_products_from_direction(direction: ProductDirection, queryset: QuerySet[Product]) -> int:
    """Снимает отметку у товаров набора; возвращает число снятых отметок."""
    deleted, _ = (
        _through()
        .objects.filter(productdirection_id=direction.pk, product_id__in=queryset.order_by().values("pk"))
        .delete()
    )
    return int(deleted)


def _direction_action(
    modeladmin: admin.ModelAdmin,
    request: HttpRequest,
    queryset: QuerySet[Product],
    *,
    action_name: str,
    title: str,
    submit_label: str,
) -> TemplateResponse | None:
    """
    Промежуточная страница выбора направления, затем применение.

    Форма шлёт POST на тот же адрес списка (строка фильтров сохраняется) с `action`,
    `index` и `select_across`. При `select_across=1` в POST ровно один `_selected_action`:
    с пустым списком `changelist_view` отклоняет запрос «Items must be selected…»,
    а `response_action` при `select_across` выбранные pk игнорирует и строит набор по
    фильтрам. Иначе — все выбранные pk.
    """
    select_across = request.POST.get("select_across") == "1"
    if "apply" in request.POST:
        form = DirectionChoiceForm(request.POST)
        if form.is_valid():
            direction = form.cleaned_data["direction"]
            with transaction.atomic():
                if action_name == "add_to_direction":
                    count = add_products_to_direction(direction, queryset)
                    message = f"Добавлено в „{direction.name}“: {count}"
                else:
                    count = remove_products_from_direction(direction, queryset)
                    message = f"Убрано из „{direction.name}“: {count}"
            modeladmin.message_user(request, message, messages.SUCCESS)
            # None — changelist вернётся на свой адрес с теми же фильтрами
            return None
    else:
        form = DirectionChoiceForm()

    if select_across:
        posted = request.POST.getlist(ACTION_CHECKBOX_NAME)
        selected_pks = posted[:1]
    else:
        selected_pks = [str(pk) for pk in queryset.order_by().values_list("pk", flat=True)]

    # Как у `_confirmation_page` (apps/common/admin.py): {% url 'admin:…' %} — в текущий раздел
    request.current_app = modeladmin.admin_site.name
    context = {
        **modeladmin.admin_site.each_context(request),
        "title": title,
        "opts": modeladmin.model._meta,
        "form": form,
        "products_count": queryset.count(),
        "select_across": select_across,
        "selected_pks": selected_pks,
        "action_name": action_name,
        "action_checkbox_name": ACTION_CHECKBOX_NAME,
        "submit_label": submit_label,
        "cancel_url": request.get_full_path(),
    }
    return TemplateResponse(request, DIRECTION_ACTION_TEMPLATE, context)


@admin.action(description="Добавить в направление…", permissions=["change"])
def add_to_direction(
    modeladmin: admin.ModelAdmin, request: HttpRequest, queryset: QuerySet[Product]
) -> TemplateResponse | None:
    return _direction_action(
        modeladmin,
        request,
        queryset,
        action_name="add_to_direction",
        title="Добавить в направление",
        submit_label="Добавить",
    )


@admin.action(description="Убрать из направления…", permissions=["change"])
def remove_from_direction(
    modeladmin: admin.ModelAdmin, request: HttpRequest, queryset: QuerySet[Product]
) -> TemplateResponse | None:
    return _direction_action(
        modeladmin,
        request,
        queryset,
        action_name="remove_from_direction",
        title="Убрать из направления",
        submit_label="Убрать",
    )


DIRECTION_ACTIONS = (add_to_direction, remove_from_direction)


def _drop_through_rows(items: list[Any], prefix: str) -> list[Any]:
    """Убирает из дерева `to_delete` строки отметок и опустевшие вложенные списки."""
    result: list[Any] = []
    for item in items:
        if isinstance(item, list):
            nested = _drop_through_rows(item, prefix)
            if nested:
                result.append(nested)
        elif not str(item).startswith(prefix):
            result.append(item)
    return result


@admin.register(ProductDirection)
class ProductDirectionAdmin(admin.ModelAdmin):
    """Список направлений: создать, переименовать, скрыть, порядок, удалить (решение 13)."""

    list_display = ("name", "slug", "sort_order", "is_active", "products_count")
    list_display_links = ("name",)
    list_editable = ("sort_order", "is_active")
    list_filter = ("is_active",)
    search_fields = ("name", "slug")
    fields = ("name", "slug", "sort_order", "is_active", "created_at", "updated_at")
    # Адрес задаётся из названия один раз при создании (решение 24)
    readonly_fields = ("slug", "created_at", "updated_at")

    def get_queryset(self, request: HttpRequest) -> QuerySet[ProductDirection]:
        # Явный порядок: с агрегатом умолчание Meta.ordering не считается (autocomplete предупреждает)
        queryset = super().get_queryset(request).annotate(products_total=Count("products", distinct=True))
        return cast("QuerySet[ProductDirection]", queryset.order_by("sort_order", "name"))

    @admin.display(description="Товаров", ordering="products_total")
    def products_count(self, obj: ProductDirection) -> int:
        """Все отмеченные товары, включая выключенные (решение 9)."""
        return getattr(obj, "products_total", 0)

    def get_deleted_objects(self, objs: Any, request: HttpRequest) -> tuple[Any, Any, Any, Any]:
        """
        Подтверждение удаления считает товары, а не отметки (решение 7).

        Collector кладёт каждую отметку строкой в `to_delete` и считает их в `model_count`
        под подписью through-модели. Строки убираются, подсчёт заменяется строкой
        «Товаров, у которых пропадёт отметка: N»: N — различные товары всех удаляемых
        направлений. Один хук для карточки и `delete_selected`.
        """
        to_delete, model_count, perms_needed, protected = super().get_deleted_objects(objs, request)
        through = _through()
        prefix = f"{capfirst(through._meta.verbose_name)}: "
        to_delete = _drop_through_rows(to_delete, prefix)
        model_count.pop(through._meta.verbose_name_plural, None)
        direction_ids = [obj.pk for obj in objs]
        model_count[MARKED_PRODUCTS_LABEL] = (
            through.objects.filter(productdirection_id__in=direction_ids).values("product_id").distinct().count()
        )
        return to_delete, model_count, perms_needed, protected
