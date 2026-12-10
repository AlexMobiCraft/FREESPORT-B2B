import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("users", "0030_user_email_lower_unique"),
    ]

    operations = [
        migrations.AddField(
            model_name="user",
            name="assistant",
            field=models.ForeignKey(
                blank=True,
                null=True,
                on_delete=django.db.models.deletion.SET_NULL,
                related_name="assisted_managers",
                to=settings.AUTH_USER_MODEL,
                verbose_name="Помощник",
            ),
        ),
    ]
