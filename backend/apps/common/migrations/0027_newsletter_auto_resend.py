# GH-475: автоматическая досылка рассылки — статус `expired` и журнал отказов ящика.
# Без data-миграции: первый прогон задачи очереди отменяет остаток `pending` кампаний,
# запущенных раньше срока досылки `NEWSLETTER_RESEND_DAYS`; более свежие досылаются.

import django.utils.timezone
from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("common", "0026_newsletter_campaign"),
    ]

    operations = [
        migrations.AlterField(
            model_name="newsletterdelivery",
            name="status",
            field=models.CharField(
                choices=[
                    ("pending", "В очереди"),
                    ("sending", "Отправляется"),
                    ("sent", "Отправлено"),
                    ("suppressed", "Подавлено (подписка неактивна)"),
                    ("failed", "Ошибка"),
                    ("expired", "Отменено (истёк срок досылки)"),
                ],
                db_index=True,
                default="pending",
                max_length=10,
                verbose_name="Статус",
            ),
        ),
        migrations.CreateModel(
            name="NewsletterMailboxFailure",
            fields=[
                ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
                ("occurred_at", models.DateTimeField(default=django.utils.timezone.now, verbose_name="Когда")),
                ("error", models.TextField(blank=True, verbose_name="Ответ сервера")),
            ],
            options={
                "verbose_name": "Отказ почтового ящика рассылки",
                "verbose_name_plural": "Отказы почтового ящика рассылки",
                "indexes": [models.Index(fields=["occurred_at"], name="common_nmf_occurred_idx")],
            },
        ),
    ]
