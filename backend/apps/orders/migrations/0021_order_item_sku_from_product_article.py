"""
Артикул товара вместо служебного кода варианта в позициях оформленных заказов.

`product_sku` заполнялся из `ProductVariant.sku`, а покупатель на странице товара
видит `Product.article`. Прежнее значение не сохраняется (обратная операция — noop),
поэтому каждая замена пишется в лог. `blank=True` у поля DDL не создаёт.
"""

import logging

from django.db import migrations, models

logger = logging.getLogger(__name__)

BATCH_SIZE = 500


def set_product_article(apps, schema_editor):
    """`product_sku` = артикул товара позиции. Повторный прогон ничего не меняет."""
    OrderItem = apps.get_model("orders", "OrderItem")
    items = OrderItem.objects.select_related("product").only("product_sku", "product", "product__article")

    last_pk = 0
    replaced = 0
    while True:
        batch = list(items.filter(pk__gt=last_pk).order_by("pk")[:BATCH_SIZE])
        if not batch:
            break
        last_pk = batch[-1].pk

        changed = []
        for item in batch:
            article = item.product.article
            if item.product_sku == article:
                continue
            # WARNING, а не INFO: root-логгер на проде отбрасывает INFO,
            # а этот лог — единственный след прежних значений.
            logger.warning("order_items pk=%s: %r → %r", item.pk, item.product_sku, article)
            item.product_sku = article
            changed.append(item)

        if changed:
            OrderItem.objects.bulk_update(changed, ["product_sku"])
            replaced += len(changed)

    logger.warning("order_items: артикул товара записан в %s позиций", replaced)


class Migration(migrations.Migration):
    dependencies = [
        ("orders", "0020_order_idempotency_key"),
        ("products", "0055_product_article"),
    ]

    operations = [
        migrations.AlterField(
            model_name="orderitem",
            name="product_sku",
            field=models.CharField(blank=True, max_length=100, verbose_name="Артикул товара"),
        ),
        migrations.RunPython(set_product_article, migrations.RunPython.noop),
    ]
