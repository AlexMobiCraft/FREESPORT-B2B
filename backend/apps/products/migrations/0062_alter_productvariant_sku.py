from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("products", "0061_remove_productvariant_rrp"),
    ]

    operations = [
        migrations.AlterField(
            model_name="productvariant",
            name="sku",
            field=models.CharField(
                db_index=True,
                help_text="Уникальный код варианта; покупателю не показывается",
                max_length=100,
                unique=True,
                verbose_name="Служебный код варианта",
            ),
        ),
    ]
