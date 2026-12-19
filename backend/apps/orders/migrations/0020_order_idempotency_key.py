from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("orders", "0019_at_warehouse_status"),
    ]

    operations = [
        migrations.AddField(
            model_name="order",
            name="idempotency_key",
            field=models.UUIDField(
                blank=True,
                editable=False,
                help_text="Заголовок Idempotency-Key запроса оформления; только у мастер-заказа",
                null=True,
                verbose_name="Ключ идемпотентности",
            ),
        ),
        migrations.AddConstraint(
            model_name="order",
            constraint=models.UniqueConstraint(
                condition=models.Q(("idempotency_key__isnull", False)),
                fields=("user", "idempotency_key"),
                name="uniq_order_user_idempotency_key",
            ),
        ),
    ]
