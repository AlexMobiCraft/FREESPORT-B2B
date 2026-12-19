"""
Views для каталога товаров
"""

from __future__ import annotations

import logging
from typing import Any

from django.conf import settings
from django.core.cache import cache
from django.db.models import Count, Exists, Min, OuterRef, Prefetch, Q, Sum
from django_filters.rest_framework import DjangoFilterBackend
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter, extend_schema, inline_serializer
from rest_framework import filters, mixins, permissions, serializers, viewsets
from rest_framework.decorators import action
from rest_framework.pagination import PageNumberPagination
from rest_framework.request import Request
from rest_framework.response import Response

from .category_utils import sidebar_excluded_categories_q
from .constants import FEATURED_BRANDS_CACHE_KEY, FEATURED_BRANDS_CACHE_TIMEOUT, FEATURED_BRANDS_MAX_ITEMS
from .filters import CatalogOrderingFilter, CategoryFilter, ProductFilter
from .models import Attribute, AttributeValue, Brand, Category, Product, ProductDirection, ProductVariant
from .serializers import (
    AttributeFilterSerializer,
    BrandFeaturedSerializer,
    BrandSerializer,
    CategorySerializer,
    CategoryTreeSerializer,
    ProductDetailSerializer,
    ProductDirectionSerializer,
    ProductListSerializer,
    first_variant_ordering,
    priced_variant_q,
)
from .services.facets import AttributeFacetService

logger = logging.getLogger(__name__)


class CustomPageNumberPagination(PageNumberPagination):
    page_size_query_param = "page_size"
    max_page_size = 100


class BrandPageNumberPagination(CustomPageNumberPagination):
    page_size = 100
    max_page_size = 500


class ProductViewSet(viewsets.ReadOnlyModelViewSet):
    """
    ViewSet для товаров с фильтрацией, сортировкой и ролевым ценообразованием
    """

    permission_classes = [permissions.AllowAny]  # Каталог доступен всем
    lookup_field = "slug"
    filter_backends = [DjangoFilterBackend, CatalogOrderingFilter]
    filterset_class = ProductFilter
    # После Epic 13: retail_price и stock_quantity перенесены в ProductVariant
    # Используем аннотации: min_retail_price (мин. цена варианта),
    # total_stock (сумма остатков)
    ordering_fields = ["name", "min_retail_price", "created_at", "total_stock"]
    ordering = ["-created_at"]  # Сортировка по умолчанию (override при search)

    pagination_class = CustomPageNumberPagination

    def get_queryset(self):
        """Оптимизированный QuerySet с предзагрузкой связанных объектов"""
        return (
            Product.objects.filter(is_active=True)
            .select_related("brand", "category")
            .prefetch_related(
                "category__parent",
                # Story 14.5: Prefetch атрибутов для избежания N+1 queries
                Prefetch(
                    "attributes",
                    queryset=AttributeValue.objects.select_related("attribute"),
                    to_attr="prefetched_attributes",
                ),
                # Prefetch первого варианта для получения цен (для списка)
                Prefetch(
                    "variants",
                    queryset=ProductVariant.objects.filter(priced_variant_q())
                    # Активный вариант с акцией первым: список показывает цену по первому
                    .order_by(*first_variant_ordering()),
                    to_attr="first_variant_list",
                ),
            )
            .annotate(
                # Аннотации для использования в ProductListSerializer и сортировки
                total_stock=Sum("variants__stock_quantity"),
                # Min retail_price для сортировки по цене (после Epic 13)
                min_retail_price=Min(
                    "variants__retail_price",
                    filter=Q(variants__retail_price__gt=0),
                ),
                has_stock=Exists(ProductVariant.objects.filter(product=OuterRef("pk"), stock_quantity__gt=0)),
            )
        )

    def get_serializer_class(self):
        """Выбор serializer в зависимости от действия"""
        if self.action == "retrieve":
            return ProductDetailSerializer
        return ProductListSerializer

    @extend_schema(
        summary="Список товаров",
        description=("Получение списка товаров с фильтрацией, сортировкой и ролевым " "ценообразованием"),
        parameters=[
            OpenApiParameter("category_id", OpenApiTypes.INT, description="ID категории"),
            OpenApiParameter(
                "direction",
                OpenApiTypes.STR,
                description=(
                    "Slug направления экипировки. Скрытое или неизвестное направление — пустая выдача, не 404"
                ),
            ),
            OpenApiParameter(
                "brand",
                OpenApiTypes.STR,
                description=("Бренд (ID или slug). Поддерживает множественный выбор: " "brand=nike,adidas"),
            ),
            OpenApiParameter("min_price", OpenApiTypes.NUMBER, description="Минимальная цена"),
            OpenApiParameter("max_price", OpenApiTypes.NUMBER, description="Максимальная цена"),
            OpenApiParameter("in_stock", OpenApiTypes.BOOL, description="Товары в наличии"),
            OpenApiParameter("is_featured", OpenApiTypes.BOOL, description="Рекомендуемые товары"),
            OpenApiParameter(
                "search",
                OpenApiTypes.STR,
                description=(
                    "Полнотекстовый поиск по названию, описанию, артикулу. "
                    "Поддерживает русский язык, ранжирование по релевантности. "
                    "Мин. 2 символа, макс. 100"
                ),
            ),
            OpenApiParameter(
                "size",
                OpenApiTypes.STR,
                description=("Размер товара из спецификаций (XS, S, M, L, XL, XXL, 38, 40, " "42 и т.д.)"),
            ),
            # Story 11.0: Маркетинговые фильтры для бейджей
            OpenApiParameter("is_hit", OpenApiTypes.BOOL, description="Хиты продаж"),
            OpenApiParameter("is_new", OpenApiTypes.BOOL, description="Новинки"),
            OpenApiParameter("is_sale", OpenApiTypes.BOOL, description="Распродажа"),
            OpenApiParameter("is_promo", OpenApiTypes.BOOL, description="Акции"),
            OpenApiParameter("is_premium", OpenApiTypes.BOOL, description="Премиум товары"),
            OpenApiParameter(
                "has_discount",
                OpenApiTypes.BOOL,
                description="Товары со скидкой (имеют discount_percent)",
            ),
            OpenApiParameter(
                "ordering",
                OpenApiTypes.STR,
                description=(
                    "Сортировка: name, -name, min_retail_price, -min_retail_price, created_at, "
                    "-created_at, total_stock, -total_stock; category_tree — в порядке дерева "
                    "категорий каталога (затем по названию). По умолчанию -created_at"
                ),
            ),
        ],
        tags=["Products"],
    )
    def list(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        """
        Список товаров (оптимизированная версия, без facets по умолчанию)

        Facets были удалены из базового запроса для оптимизации производительности.
        Используйте отдельный endpoint для получения facets если нужно.
        """
        # Получаем стандартный response от родительского класса
        response = super().list(request, *args, **kwargs)

        # Возвращаем пустые facets для совместимости с фронтендом
        response.data["facets"] = {}

        return response

    @extend_schema(
        summary="Детали товара",
        description="Получение детальной информации о товаре",
        tags=["Products"],
    )
    def retrieve(self, request, *args, **kwargs):
        """Retrieve с prefetch variants и attributes для оптимизации"""
        # Prefetch уже настроен в get_queryset() (Story 14.5)
        return super().retrieve(request, *args, **kwargs)

    @extend_schema(
        summary="Видимые категории по фильтрам",
        description=(
            "Возвращает ID категорий, в которых есть товары, соответствующие активным фильтрам. "
            "Параметры category_id и direction игнорируются — endpoint отражает глобальные фильтры, "
            "не сужая sidebar до активной ветки или направления."
        ),
        parameters=[
            OpenApiParameter("brand", OpenApiTypes.STR, description="Бренд (ID или slug)"),
            OpenApiParameter("min_price", OpenApiTypes.NUMBER, description="Минимальная цена"),
            OpenApiParameter("max_price", OpenApiTypes.NUMBER, description="Максимальная цена"),
            OpenApiParameter("in_stock", OpenApiTypes.BOOL, description="Товары в наличии"),
            OpenApiParameter("search", OpenApiTypes.STR, description="Поисковый запрос"),
        ],
        tags=["Products"],
    )
    @action(detail=False, methods=["get"], url_path="visible-categories")
    def visible_categories(self, request: Request) -> Response:
        """
        Возвращает список category_id категорий (включая предков), содержащих
        товары при текущих фильтрах. Параметр category_id намеренно игнорируется,
        чтобы sidebar отображал все категории с товарами по глобальным фильтрам.
        """
        # Копируем параметры запроса и убираем category_id и direction (GH-461):
        # направление и категория в сайдбаре — один общий список
        params = request.query_params.copy()
        params.pop("category_id", None)
        params.pop("direction", None)

        # Применяем ProductFilter без category_id
        filterset = self.filterset_class(params, queryset=self.get_queryset())
        filtered_qs = filterset.qs

        # Получаем прямые категории отфильтрованных товаров
        leaf_ids: set[int] = set(filtered_qs.values_list("category_id", flat=True).distinct())

        # Расширяем до всех предков (до 5 уровней вглубь)
        all_ids: set[int] = set(leaf_ids)
        if leaf_ids:
            cats = list(
                Category.objects.filter(id__in=leaf_ids).select_related(
                    "parent", "parent__parent", "parent__parent__parent", "parent__parent__parent__parent"
                )
            )
            for cat in cats:
                ancestor = cat.parent
                while ancestor is not None:
                    all_ids.add(ancestor.id)
                    ancestor = ancestor.parent

        return Response({"category_ids": list(all_ids)})

    @extend_schema(
        summary="Видимые бренды по фильтрам",
        description=(
            "Возвращает ID брендов, у которых есть товары по текущим фильтрам каталога. "
            "Параметр brand игнорируется — endpoint отражает глобальные фильтры, "
            "не сужая sidebar до уже выбранных брендов."
        ),
        parameters=[
            OpenApiParameter("category_id", OpenApiTypes.INT, description="ID категории (включая дочерние)"),
            OpenApiParameter("min_price", OpenApiTypes.NUMBER, description="Минимальная цена"),
            OpenApiParameter("max_price", OpenApiTypes.NUMBER, description="Максимальная цена"),
            OpenApiParameter("in_stock", OpenApiTypes.BOOL, description="Товары в наличии"),
            OpenApiParameter("search", OpenApiTypes.STR, description="Поисковый запрос"),
        ],
        tags=["Products"],
    )
    @action(detail=False, methods=["get"], url_path="visible-brands")
    def visible_brands(self, request: Request) -> Response:
        """
        Возвращает список brand_id брендов, содержащих товары при текущих
        фильтрах. Параметр brand намеренно игнорируется, чтобы sidebar
        не сужался до уже выбранных брендов.
        """
        params = request.query_params.copy()
        params.pop("brand", None)

        filterset = self.filterset_class(params, queryset=self.get_queryset())
        filtered_qs = filterset.qs
        brand_ids = list(
            filtered_qs.exclude(brand_id__isnull=True).order_by().values_list("brand_id", flat=True).distinct()
        )

        return Response({"brand_ids": brand_ids})

    @extend_schema(
        summary="Видимые направления по фильтрам",
        description=(
            "Возвращает ID направлений экипировки, в которых есть товары по текущим фильтрам каталога. "
            "Параметры direction и category_id игнорируются — строки направлений в сайдбаре сужаются "
            "так же, как дерево категорий."
        ),
        parameters=[
            OpenApiParameter("brand", OpenApiTypes.STR, description="Бренд (ID или slug)"),
            OpenApiParameter("min_price", OpenApiTypes.NUMBER, description="Минимальная цена"),
            OpenApiParameter("max_price", OpenApiTypes.NUMBER, description="Максимальная цена"),
            OpenApiParameter("in_stock", OpenApiTypes.BOOL, description="Товары в наличии"),
            OpenApiParameter("search", OpenApiTypes.STR, description="Поисковый запрос"),
        ],
        responses=inline_serializer(
            name="VisibleDirectionsResponse",
            fields={"direction_ids": serializers.ListField(child=serializers.IntegerField())},
        ),
        tags=["Products"],
    )
    @action(detail=False, methods=["get"], url_path="visible-directions")
    def visible_directions(self, request: Request) -> Response:
        """ID видимых направлений, где есть товары по фильтрам без direction и category_id."""
        params = request.query_params.copy()
        params.pop("direction", None)
        params.pop("category_id", None)

        filterset = self.filterset_class(params, queryset=self.get_queryset())
        product_ids = filterset.qs.order_by().values("pk")
        direction_ids = list(
            ProductDirection.objects.filter(is_active=True, products__pk__in=product_ids)
            .order_by()
            .values_list("pk", flat=True)
            .distinct()
        )

        return Response({"direction_ids": direction_ids})


class CategoryViewSet(viewsets.ReadOnlyModelViewSet):
    """
    ViewSet для категорий с поддержкой иерархии
    """

    permission_classes = [permissions.AllowAny]
    serializer_class = CategorySerializer
    lookup_field = "slug"
    filterset_class = CategoryFilter

    # filterset_fields больше не нужен, так как используем filterset_class
    # filterset_fields = ["parent", "parent__slug", "is_active"]

    def get_queryset(self):
        """QuerySet с подсчетом товаров в категориях"""
        return (
            Category.objects.filter(is_active=True)
            .annotate(products_count=Count("products", filter=Q(products__is_active=True)))
            .prefetch_related(
                Prefetch(
                    "children",
                    queryset=Category.objects.filter(is_active=True).annotate(
                        products_count=Count("products", filter=Q(products__is_active=True))
                    ),
                    to_attr="prefetched_children",
                )
            )
            .order_by("sort_order", "name")
        )

    @extend_schema(
        summary="Список категорий",
        description="Получение списка всех категорий с иерархией и количеством товаров",
        tags=["Categories"],
    )
    def list(self, request, *args, **kwargs):
        return super().list(request, *args, **kwargs)

    @extend_schema(
        summary="Детали категории",
        description=("Получение детальной информации о категории с навигационной цепочкой"),
        tags=["Categories"],
    )
    def retrieve(self, request, *args, **kwargs):
        return super().retrieve(request, *args, **kwargs)


class CategoryTreeViewSet(viewsets.ReadOnlyModelViewSet):
    """
    ViewSet для публичного дерева категорий.

    В БД хранится полное дерево 1С с якорем СПОРТ. Публичный контракт отдаёт
    прямых детей СПОРТ как корни витрины.
    """

    permission_classes = [permissions.AllowAny]
    serializer_class = CategoryTreeSerializer
    pagination_class = None  # дерево всегда возвращается целиком, без обрезки по PAGE_SIZE
    # Только для drf-spectacular: модель для path-параметра `id` берётся отсюда, иначе
    # генератор зовёт get_queryset(), а тот считает якоря запросом к БД. Там, где таблиц
    # нет (CI гейта контракта), запрос падает, модель не определяется и `id` уезжает в
    # `type: string` без описания — контракт расходится с закоммиченным файлом. На runtime
    # атрибут не влияет: get_queryset() переопределён, basename роутеру задан явно.
    queryset = Category.objects.none()

    def get_queryset(self):
        """Публичные root-категории: прямые дети якорной СПОРТ.

        CR-5 #3: при нескольких активных якорях возвращаем union детей всех найденных,
        чтобы каталог не оказался обрезанным до случайного podderева. Warning остаётся
        для оператора как сигнал к запуску repair-команды.
        """
        root_name = getattr(settings, "ROOT_CATEGORY_NAME", "СПОРТ")
        anchor_qs = Category.objects.filter(is_active=True, parent__isnull=True, name=root_name)
        anchor_count = anchor_qs.count()
        if anchor_count == 0:
            return Category.objects.none()
        if anchor_count > 1:
            logger.warning(
                "Обнаружено несколько активных корневых якорей '%s' (count=%d). "
                "Возвращаем union детей всех якорей; запустите repair-команду для устранения дублирования.",
                root_name,
                anchor_count,
            )

        return (
            Category.objects.filter(is_active=True, parent__in=anchor_qs)
            .exclude(sidebar_excluded_categories_q())
            .distinct()
            .annotate(
                products_count=Count("products", filter=Q(products__is_active=True)),
                in_stock_count=Count(
                    "products",
                    filter=Q(products__is_active=True) & Q(products__variants__stock_quantity__gt=0),
                    distinct=True,
                ),
            )
            .order_by("sort_order", "name")
        )

    @extend_schema(
        summary="Дерево категорий",
        description="Получение иерархического дерева категорий для навигации",
        tags=["Categories"],
    )
    def list(self, request, *args, **kwargs):
        return super().list(request, *args, **kwargs)


class ProductDirectionViewSet(mixins.ListModelMixin, viewsets.GenericViewSet):
    """
    Видимые направления экипировки (GH-461): «Показывать» и хотя бы один активный товар.

    `has_stock` — есть активный товар с вариантом в наличии (как `in_stock_count` дерева).
    """

    permission_classes = [permissions.AllowAny]
    serializer_class = ProductDirectionSerializer
    pagination_class = None  # список короткий и нужен целиком: сайдбар, метаданные, sitemap
    filter_backends: list[Any] = []  # без глобальных поиска и сортировки: порядок задаёт админка
    # Только для drf-spectacular, как у CategoryTreeViewSet
    queryset = ProductDirection.objects.none()

    def get_queryset(self):
        through = Product.directions.through
        active_marks = through.objects.filter(productdirection_id=OuterRef("pk"), product__is_active=True)
        in_stock_marks = active_marks.filter(
            Exists(ProductVariant.objects.filter(product_id=OuterRef("product_id"), stock_quantity__gt=0))
        )
        return (
            ProductDirection.objects.filter(is_active=True)
            .filter(Exists(active_marks))
            .annotate(has_stock=Exists(in_stock_marks))
            .order_by("sort_order", "name")
        )

    @extend_schema(
        summary="Направления экипировки",
        description=(
            "Видимые направления экипировки: «Показывать» включено и есть хотя бы один активный товар. "
            "has_stock — есть активный товар с вариантом в наличии. Без пагинации."
        ),
        tags=["Products"],
    )
    def list(self, request, *args, **kwargs):
        return super().list(request, *args, **kwargs)


class BrandViewSet(viewsets.ReadOnlyModelViewSet):
    """
    ViewSet для брендов
    """

    permission_classes = [permissions.AllowAny]
    serializer_class = BrandSerializer
    lookup_field = "slug"
    pagination_class = BrandPageNumberPagination
    filter_backends = [filters.SearchFilter]
    search_fields = ["name"]

    def get_queryset(self):
        """Активные бренды; is_featured и has_stock применяются только к list action."""
        qs = Brand.objects.active().order_by("name")
        if self.action == "list":
            is_featured = self.request.query_params.get("is_featured")
            if is_featured is not None:
                qs = qs.filter(is_featured=is_featured.lower() in ("true", "1"))
            has_stock = self.request.query_params.get("has_stock")
            if has_stock is not None and has_stock.lower() in ("true", "1"):
                in_stock_products = Product.objects.filter(
                    brand=OuterRef("pk"),
                    is_active=True,
                    variants__stock_quantity__gt=0,
                )
                qs = qs.filter(Exists(in_stock_products))
        return qs

    @extend_schema(
        summary="Список брендов",
        description="Получение списка всех активных брендов с опциональной фильтрацией по is_featured и/или has_stock",
        parameters=[
            OpenApiParameter(
                "is_featured",
                OpenApiTypes.BOOL,
                description=(
                    "Фильтр по featured-статусу бренда (true/false). "
                    "Применяется только в list-action; для retrieve(slug)-эндпоинта "
                    "параметр игнорируется и не влияет на поиск бренда."
                ),
            ),
            OpenApiParameter(
                "has_stock",
                OpenApiTypes.BOOL,
                description=(
                    "Возвращать только бренды, у которых есть активные товары с вариантами в наличии "
                    "(stock_quantity > 0). Применяется только при значении true/1. Любое другое значение "
                    "(включая false/0) эквивалентно отсутствию параметра и не возвращает бренды без "
                    "in-stock товаров."
                ),
            ),
        ],
        tags=["Brands"],
    )
    def list(self, request, *args, **kwargs):
        return super().list(request, *args, **kwargs)

    @extend_schema(
        summary="Детали бренда",
        description="Получение детальной информации о бренде",
        tags=["Brands"],
    )
    def retrieve(self, request, *args, **kwargs):
        return super().retrieve(request, *args, **kwargs)

    @extend_schema(
        summary="Избранные бренды",
        description=(
            "Получение списка избранных брендов для отображения на главной странице. " "Ответ кэшируется на 1 час."
        ),
        tags=["Brands"],
    )
    @action(detail=False, methods=["get"], url_path="featured", pagination_class=None, filter_backends=[])
    def featured(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        """Список избранных брендов с кэшированием на 1 час (flat JSON list).

        filter_backends=[] intentionally bypasses global SearchFilter because
        this action uses a fixed cache key — applying search params would serve
        stale/wrong cached results. Search is available on the list endpoint.
        """
        cached = cache.get(FEATURED_BRANDS_CACHE_KEY)
        if cached is not None:
            return Response(cached)

        queryset = (
            self.get_queryset()
            .filter(is_featured=True)
            .exclude(Q(image="") | Q(image__isnull=True))[:FEATURED_BRANDS_MAX_ITEMS]
        )

        # Не передаем request в контекст, чтобы в кэш не попадал host из заголовка.
        serializer = BrandFeaturedSerializer(queryset, many=True, context={})
        payload = serializer.data
        cache.set(FEATURED_BRANDS_CACHE_KEY, payload, FEATURED_BRANDS_CACHE_TIMEOUT)
        return Response(payload)


class AttributeFilterViewSet(viewsets.ReadOnlyModelViewSet):
    """
    ViewSet для фильтров каталога на основе активных атрибутов.

    Возвращает список активных атрибутов для построения фильтров в каталоге.
    Каждый атрибут содержит список значений для формирования UI фильтров.

    Endpoints:
    - GET /api/v1/catalog/filters/ - список активных атрибутов
    - GET /api/v1/catalog/filters/{id}/ - детали атрибута

    Query Parameters:
    - include_inactive: true/false - включить неактивные атрибуты (только для суперпользователя)
    """

    serializer_class = AttributeFilterSerializer
    permission_classes = [permissions.AllowAny]

    def get_queryset(self):
        """
        Получить queryset атрибутов для фильтрации.

        По умолчанию возвращает только активные атрибуты (is_active=True).
        Суперпользователь может использовать параметр include_inactive=true
        для получения всех атрибутов; `is_staff` этого не даёт (эпик 42).

        Returns:
            QuerySet[Attribute]: Отфильтрованный queryset атрибутов
        """
        queryset = Attribute.objects.prefetch_related("values")

        # Проверяем параметр include_inactive
        include_inactive = self.request.query_params.get("include_inactive", "false")

        if include_inactive.lower() == "true" and self.request.user.is_superuser:
            # Суперпользователь видит все атрибуты, включая неактивные
            return queryset.order_by("name")

        # По умолчанию только активные атрибуты
        return queryset.filter(is_active=True).order_by("name")

    @extend_schema(
        summary="Фильтры каталога",
        description=(
            "Получение списка активных атрибутов для фильтрации товаров в каталоге. "
            "Возвращает атрибуты с их значениями для построения UI фильтров."
        ),
        parameters=[
            OpenApiParameter(
                "include_inactive",
                OpenApiTypes.BOOL,
                description=(
                    "Включить неактивные атрибуты (только для суперпользователя). "
                    "Для остальных пользователей параметр игнорируется."
                ),
            ),
        ],
        tags=["Catalog Filters"],
    )
    def list(self, request, *args, **kwargs):
        return super().list(request, *args, **kwargs)
