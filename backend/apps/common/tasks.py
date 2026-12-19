"""Celery-задачи приложения common: рассылка новостей и статей блога подписчикам."""

from __future__ import annotations

import logging
import time
from datetime import datetime
from typing import Any

from celery import shared_task
from django.conf import settings
from django.db import connection
from django.db.models import F, OuterRef, Subquery
from django.utils import timezone

from apps.common.models import BlogPost, News, NewsletterCampaign, NewsletterDelivery
from apps.common.services.marketing_email import (
    STATUS_MAILBOX_FAILED,
    MarketingDeliveryService,
    SmtpMarketingTransport,
    TransportResult,
)
from apps.common.services.newsletter_campaign import (
    NEWSLETTER_QUEUE_LOCK_ID,
    article_content,
    daily_sent_count,
    expire_overdue,
    is_published,
    local_moment,
    mailbox_pause,
    plural,
    queued_deliveries,
    record_mailbox_failure,
    requeue_stale_sending,
)

logger = logging.getLogger(__name__)


def _published_article(campaign: NewsletterCampaign) -> News | BlogPost | None:
    """Материал кампании, перечитанный из БД; снят с публикации или удалён — None."""
    if campaign.news_id:
        article: News | BlogPost | None = News.objects.filter(pk=campaign.news_id).first()
    else:
        article = BlogPost.objects.filter(pk=campaign.blog_post_id).first()
    if article is None or not is_published(article):
        return None
    return article


def _next_delivery(now: datetime | None = None) -> tuple[int, int] | None:
    """
    Следующее письмо единой очереди: `(pk строки, pk кампании)` или None.

    Из самой новой по `last_run_at` кампании в сроке с опубликованным материалом,
    внутри кампании — подписке, дольше всех не получавшей писем рассылки (не
    получавшие никогда — первыми).
    """
    last_sent = (
        NewsletterDelivery.objects.filter(newsletter=OuterRef("newsletter"), status=NewsletterDelivery.STATUS_SENT)
        .order_by(F("sent_at").desc(nulls_last=True))
        .values("sent_at")[:1]
    )
    return (
        queued_deliveries(now or timezone.now())
        .filter(status=NewsletterDelivery.STATUS_PENDING, article_published=True)
        .annotate(last_sent_at=Subquery(last_sent))
        .order_by(
            F("campaign__last_run_at").desc(),
            F("campaign_id").desc(),
            F("last_sent_at").asc(nulls_first=True),
            "pk",
        )
        .values_list("pk", "campaign_id")
        .first()
    )


def _claim(delivery_id: int) -> bool:
    """Атомарный захват строки: строка, уже взятая другим процессом, пропускается."""
    return bool(
        NewsletterDelivery.objects.filter(pk=delivery_id, status=NewsletterDelivery.STATUS_PENDING).update(
            status=NewsletterDelivery.STATUS_SENDING, claimed_at=timezone.now()
        )
    )


def _finish(delivery_id: int, status: str, error: str = "") -> None:
    fields: dict[str, Any] = {"status": status, "error": error}
    if status == NewsletterDelivery.STATUS_SENT:
        fields["sent_at"] = timezone.now()
    NewsletterDelivery.objects.filter(pk=delivery_id).update(**fields)


def _release(delivery_id: int) -> None:
    """Возвращает захваченную строку в очередь: адрес не виноват, письмо уйдёт следующим прогоном очереди."""
    NewsletterDelivery.objects.filter(pk=delivery_id, status=NewsletterDelivery.STATUS_SENDING).update(
        status=NewsletterDelivery.STATUS_PENDING, claimed_at=None
    )


def _try_lock() -> bool:
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_try_advisory_lock(%s)", [NEWSLETTER_QUEUE_LOCK_ID])
        return bool(cursor.fetchone()[0])


def _unlock() -> None:
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_unlock(%s)", [NEWSLETTER_QUEUE_LOCK_ID])
    except Exception:  # noqa: BLE001 — соединение оборвалось: PostgreSQL уже снял блокировку сам
        logger.exception("Рассылка: не удалось снять блокировку очереди")


@shared_task(ignore_result=True)
def process_newsletter_queue() -> dict[str, Any]:
    """
    Разбирает общую очередь рассылки — по одному письму на строку `pending`.

    Ставят запуск сотрудником и Celery beat раз в 15 минут. Одновременно работает
    один прогон: сессионная advisory-блокировка `NEWSLETTER_QUEUE_LOCK_ID`, не
    получил — выход без отправки. Сессионная, а не транзакционная: в транзакции
    отправленные строки не видели бы ни суточный потолок, ни колонка до конца
    прогона; при падении воркера PostgreSQL снимет её вместе с соединением.

    Порядок прогона: строки кампаний вне срока досылки → `expired`, брошенные
    `sending` в сроке → `pending`; затем пауза ящика (24 ч от последнего отказа —
    не шлём, если есть что слать); затем цикл. Итерация: пауза
    `NEWSLETTER_SEND_INTERVAL_SECONDS` после письма предыдущей итерации, выбор
    следующего письма (`_next_delivery`: новая кампания вытесняет старую со
    следующего письма; пусто — обычный выход), проверки потолка
    `NEWSLETTER_DAILY_CAP` и паузы ящика (иначе остановка — остаток дошлёт
    следующий прогон), захват строки, повторная проверка публикации материала.
    Активность подписки перепроверяет `MarketingDeliveryService.deliver`. Отказ
    ящика (вход, соединение, 421/451, 5.7.x) возвращает строку в `pending`,
    записывается в журнал отказов и останавливает прогон. Гарантия at-least-once:
    падение воркера между отправкой и записью статуса оставит строку в `sending`,
    через 15 минут прогон вернёт её в очередь.
    """
    if not _try_lock():
        logger.info("Рассылка: очередь уже разбирает другой прогон")
        return {"sent": 0, "failed": 0, "suppressed": 0, "expired": 0, "stopped": "locked"}
    try:
        return _process_queue()
    finally:
        _unlock()


def _process_queue() -> dict[str, Any]:
    now = timezone.now()
    expired = expire_overdue(now)
    requeue_stale_sending(now)
    counters = {"sent": 0, "failed": 0, "suppressed": 0, "expired": expired}
    if expired:
        logger.warning(
            "Рассылка: отменено %s %s — истёк срок досылки", expired, plural(expired, "письмо", "письма", "писем")
        )

    # Очередь пуста — ни паузы, ни потолка не сообщаем: beat заходит каждые 15 минут.
    pause = mailbox_pause(now)
    if pause is not None and _next_delivery(now) is not None:
        logger.warning(
            "Рассылка: пауза после отказа почтового ящика до %s, письма не отправляются", local_moment(pause.until)
        )
        return {**counters, "stopped": "mailbox_pause"}

    cap = int(settings.NEWSLETTER_DAILY_CAP)
    interval = float(settings.NEWSLETTER_SEND_INTERVAL_SECONDS)
    stopped = ""
    transport = SmtpMarketingTransport()
    service = MarketingDeliveryService(transport=transport)
    # Предыдущая итерация обращалась к SMTP — перед следующей нужна пауза.
    previous_called_transport = False
    try:
        while True:
            # Пауза — до проверок итерации: снятый за время паузы материал уже не уйдёт.
            # Очередь пуста — паузу не ждём.
            if previous_called_transport and interval > 0:
                if _next_delivery() is None:
                    break
                time.sleep(interval)
            previous_called_transport = False

            # Сначала выбор: при пустой очереди потолок и пауза — не остановка.
            next_row = _next_delivery()
            if next_row is None:
                break
            if daily_sent_count() >= cap:
                stopped = "daily_cap"
                logger.warning(
                    "Рассылка остановлена: суточный потолок %s %s достигнут, остаток дошлёт следующий прогон",
                    cap,
                    plural(cap, "письмо", "письма", "писем"),
                )
                break
            if mailbox_pause() is not None:
                stopped = "mailbox_pause"
                break
            delivery_id, campaign_id = next_row
            if not _claim(delivery_id):
                continue
            campaign = NewsletterCampaign.objects.filter(pk=campaign_id).first()
            article = _published_article(campaign) if campaign is not None else None
            if article is None:
                # Сняли с публикации или удалили между выбором и захватом: строка
                # ждёт в очереди, следующий выбор её уже не возьмёт.
                _release(delivery_id)
                continue
            newsletter_id = NewsletterDelivery.objects.values_list("newsletter_id", flat=True).get(pk=delivery_id)
            try:
                if newsletter_id is None:
                    # Подписку удалили после постановки: строка осталась (SET_NULL), слать некому.
                    result = TransportResult(status=NewsletterDelivery.STATUS_SUPPRESSED)
                else:
                    result = service.deliver(
                        recipient_ref=newsletter_id,
                        campaign_id=str(campaign_id),
                        subject=article.title,
                        content=article_content(article),
                    )
            except Exception as exc:  # noqa: BLE001 — сбой одного письма не останавливает рассылку
                logger.exception(
                    "Рассылка campaign_id=%s: сбой подготовки письма для подписки %s", campaign_id, newsletter_id
                )
                _finish(delivery_id, NewsletterDelivery.STATUS_FAILED, f"{type(exc).__name__}: {exc}"[:1000])
                counters["failed"] += 1
                continue

            if result.status == STATUS_MAILBOX_FAILED:
                _release(delivery_id)
                record_mailbox_failure(result.error)
                stopped = "mailbox"
                logger.error(
                    "Рассылка campaign_id=%s остановлена: почтовый ящик отклонил отправку (%s). "
                    "Прогоны не шлют 24 часа, строка и остаток ждут в очереди",
                    campaign_id,
                    result.error,
                )
                break
            # Подавленный адрес транспорт не трогает — паузы после него не нужно.
            previous_called_transport = result.status != NewsletterDelivery.STATUS_SUPPRESSED
            if result.status == NewsletterDelivery.STATUS_SENT:
                _finish(delivery_id, NewsletterDelivery.STATUS_SENT)
                counters["sent"] += 1
            elif result.status == NewsletterDelivery.STATUS_SUPPRESSED:
                _finish(delivery_id, NewsletterDelivery.STATUS_SUPPRESSED)
                counters["suppressed"] += 1
            else:
                _finish(delivery_id, NewsletterDelivery.STATUS_FAILED, result.error)
                counters["failed"] += 1
                logger.error(
                    "Рассылка campaign_id=%s: письмо подписке %s не отправлено: %s",
                    campaign_id,
                    newsletter_id,
                    result.error,
                )
    finally:
        transport.close()

    logger.info(
        "Рассылка: отправлено %s, ошибок %s, подавлено %s, отменено %s%s",
        counters["sent"],
        counters["failed"],
        counters["suppressed"],
        counters["expired"],
        f", остановлена ({stopped})" if stopped else "",
    )
    return {**counters, "stopped": stopped}
