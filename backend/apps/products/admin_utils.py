"""
Дерево категорий для фильтров админки — одним запросом, в памяти (GH-461).

Штатные подписи категорий (`str(category)` = `full_name`) ходят в БД на каждый уровень.
Здесь дерево читается целиком один раз: подписи-пути «СПОРТ › Единоборства» и потомки
категории для фильтра «Раздел каталога». Неактивные категории входят: в админке нужен
весь каталог, а не витрина.

Модуль не импортирует `apps.products.admin` и `marketing_admin` — его берут оба
раздела без цикла импорта.
"""

from __future__ import annotations

from collections import defaultdict

from .models import Category

# Разделитель пути в подписях (решение 4 спеки GH-461)
PATH_SEPARATOR = " › "


def _category_rows() -> dict[int, tuple[str, int | None]]:
    """`pk → (name, parent_id)` всех категорий одним запросом."""
    return {pk: (name, parent_id) for pk, name, parent_id in Category.objects.values_list("id", "name", "parent_id")}


def category_path_choices() -> list[tuple[int, str]]:
    """Все категории с подписями-путями от корня, по алфавиту пути."""
    rows = _category_rows()
    choices: list[tuple[int, str]] = []
    for pk in rows:
        names: list[str] = []
        seen: set[int] = set()
        node: int | None = pk
        # `seen` страхует от цикла в parent_id: подпись обрывается, а не зацикливается
        while node is not None and node in rows and node not in seen:
            seen.add(node)
            name, parent_id = rows[node]
            names.append(name)
            node = parent_id
        choices.append((pk, PATH_SEPARATOR.join(reversed(names))))
    return sorted(choices, key=lambda choice: choice[1])


def category_with_descendant_ids(category_id: int) -> set[int]:
    """Категория и все её потомки на любой глубине, включая неактивные; пусто — категории нет."""
    rows = _category_rows()
    if category_id not in rows:
        return set()
    children: dict[int, list[int]] = defaultdict(list)
    for pk, (_, parent_id) in rows.items():
        if parent_id is not None:
            children[parent_id].append(pk)
    result: set[int] = set()
    stack = [category_id]
    while stack:
        pk = stack.pop()
        if pk in result:
            continue
        result.add(pk)
        stack.extend(children.get(pk, ()))
    return result
