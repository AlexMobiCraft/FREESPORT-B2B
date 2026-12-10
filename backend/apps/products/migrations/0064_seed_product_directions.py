# GH-461: девять направлений экипировки из issue, в порядке issue, без товаров

from django.db import migrations

# (slug, «Название на сайте», порядок). Slug — литерал, равный `direction_slug(name)`:
# миграция не зовёт `ProductDirection.save()`, совпадение сверяет тест.
DIRECTIONS = (
    ("ekipirovka-dlja-boksa", "Экипировка для бокса", 10),
    ("ekipirovka-dlja-kikboksinga", "Экипировка для кикбоксинга", 20),
    ("ekipirovka-dlja-karate", "Экипировка для каратэ", 30),
    ("ekipirovka-dlja-dzjudo", "Экипировка для дзюдо", 40),
    ("ekipirovka-dlja-sambo", "Экипировка для самбо", 50),
    ("ekipirovka-dlja-mma", "Экипировка для ММА", 60),
    ("ekipirovka-dlja-thekvondo", "Экипировка для тхэквондо", 70),
    ("ekipirovka-dlja-borby", "Экипировка для борьбы", 80),
    ("ekipirovka-dlja-rukopashnogo-boja", "Экипировка для рукопашного боя", 90),
)


def seed_directions(apps, schema_editor):
    """Заводит направления. Ключ — slug: переименованное владельцем не задвоится при повторном накате."""
    ProductDirection = apps.get_model("products", "ProductDirection")
    for slug, name, sort_order in DIRECTIONS:
        ProductDirection.objects.get_or_create(
            slug=slug,
            defaults={"name": name, "sort_order": sort_order, "is_active": True},
        )


def remove_directions(apps, schema_editor):
    """Удаляет только направления из списка, у которых нет отмеченных товаров."""
    ProductDirection = apps.get_model("products", "ProductDirection")
    ProductDirection.objects.filter(
        slug__in=[slug for slug, _, _ in DIRECTIONS],
        products__isnull=True,
    ).delete()


class Migration(migrations.Migration):
    dependencies = [
        ("products", "0063_product_directions"),
    ]

    operations = [
        migrations.RunPython(seed_directions, reverse_code=remove_directions),
    ]
