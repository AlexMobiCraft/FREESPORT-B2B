"""
Рассылка новостей и статей блога подписчикам `Newsletter`.

Запуск — вручную из списков новостей и статей (`/marketing/`, `/admin/`):
`start_campaign` готовит кампанию и строки доставки, задача
`apps.common.tasks.process_newsletter_queue` разбирает общую очередь всех
кампаний. Её ставит запуск сотрудником и раз в 15 минут Celery beat, поэтому
остаток после суточного потолка досылается сам — `NEWSLETTER_RESEND_DAYS` дней
от запуска, потом строки отменяются (`expired`). `send_test` шлёт письмо по
материалу только сотруднику, без кампании и учёта.
"""

from __future__ import annotations

import html
import re
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from django.conf import settings
from django.db import transaction
from django.db.models import BooleanField, Case, Count, Exists, OuterRef, Q, QuerySet, Value, When
from django.utils import timezone
from django.utils.html import strip_tags
from django.utils.text import Truncator

from apps.common.models import (
    AuditLog,
    BlogPost,
    News,
    Newsletter,
    NewsletterCampaign,
    NewsletterDelivery,
    NewsletterMailboxFailure,
)
from apps.common.services.marketing_email import (
    STATUS_MAILBOX_FAILED,
    ArticleContent,
    MarketingMessageBuilder,
    SmtpMarketingTransport,
    TransportResult,
)

Article = News | BlogPost

# Ключ сессионной advisory-блокировки очереди рассылки: одновременно работает не
# больше одного прогона `process_newsletter_queue`. У session- и xact-блокировок
# PostgreSQL общее пространство ключей, поэтому ключ не совпадает с двумя
# существующими: `BULK_CLIENTS_LOCK_ID = 4203001`
# (`apps/users/services/bulk_clients_lock.py`) и `PROMO_STATE_LOCK_KEY =
# 7_020_261_021` (`apps/products/services/promo.py`).
NEWSLETTER_QUEUE_LOCK_ID = 4750001

# `sending` дольше этого срока — брошенная строка (воркер упал): прогон очереди
# возвращает её в `pending` (в сроке досылки) или отменяет (вне срока). Порог
# остаётся и под блокировкой: соединение прогона может оборваться посреди SMTP,
# PostgreSQL снимет блокировку, а процесс ещё дошлёт письмо.
STALE_SENDING_AFTER = timedelta(minutes=15)
# После отказа почтового ящика прогоны не шлют, тестовое письмо не уходит.
MAILBOX_PAUSE = timedelta(hours=24)
TITLE_CHARS = 60
EXCERPT_FALLBACK_WORDS = 40
# Конец блока и перевод строки — граница слов: иначе strip_tags склеит
# «конца.</p><p>Начало» в «конца.Начало».
BLOCK_BOUNDARY = re.compile(
    r"</(?:p|div|li|ul|ol|h[1-6]|blockquote|pre|table|tr|td|th|section|article|figure|figcaption)\s*>|<br\s*/?>",
    re.IGNORECASE,
)
AUDIT_ACTION = "newsletter_send"

NOT_PUBLISHED_MESSAGE = "Рассылать можно только опубликованный материал с наступившей датой публикации."
NO_EMAIL_MESSAGE = "У вашей учётной записи не указан email — тестовое письмо отправить некуда."
TEST_PAUSED_MESSAGE = (
    "Почтовый ящик отклонил отправку {failed_date} в {failed_time}. Тестовое письмо можно отправить после {until}."
)


class NewsletterCampaignError(Exception):
    """Отказ в запуске; текст показывается сотруднику как есть."""


@dataclass(frozen=True)
class CampaignStart:
    campaign: NewsletterCampaign
    queued: int


@dataclass(frozen=True)
class MailboxPause:
    """Пауза после отказа ящика: когда отказал и до какого момента не слать."""

    failed_at: datetime
    until: datetime


@dataclass(frozen=True)
class QueuedCampaign:
    """Другая незаконченная рассылка в сроке досылки — для подтверждения запуска."""

    title: str
    pending: int
    deadline: datetime
    published: bool


def local_moment(value: datetime) -> str:
    """«ДД.ММ ЧЧ:ММ» в часовом поясе сайта — формат всех сроков рассылки в админке."""
    return timezone.localtime(value).strftime("%d.%m %H:%M")


def short_title(title: str) -> str:
    return Truncator(title).chars(TITLE_CHARS)


def plural(count: int, one: str, few: str, many: str) -> str:
    """Форма слова при числе: 1 письмо, 2 письма, 5 писем, 11 писем, 21 письмо."""
    tail, tens = count % 10, count % 100
    if tail == 1 and tens != 11:
        return one
    if 2 <= tail <= 4 and not 12 <= tens <= 14:
        return few
    return many


# --------------------------------------------------------------------------
# Срок досылки и очередь — единственное место их определения
# --------------------------------------------------------------------------


def resend_window() -> timedelta:
    return timedelta(days=int(settings.NEWSLETTER_RESEND_DAYS))


def campaign_deadline(campaign: NewsletterCampaign) -> datetime | None:
    """Когда истекает срок досылки кампании; без запуска срока нет."""
    if campaign.last_run_at is None:
        return None
    return campaign.last_run_at + resend_window()


def in_window_q(now: datetime, prefix: str = "") -> Q:
    """
    Кампания в сроке досылки: `last_run_at > now - окно`.

    Просрочено — отрицание (`~in_window_q`), и оно включает `last_run_at IS
    NULL`: Django разворачивает отрицание по nullable-полю с `IS NOT NULL`.
    `prefix` — путь к кампании из другой модели (`"campaign__"`).
    """
    return Q(**{f"{prefix}last_run_at__gt": now - resend_window()})


def _published_q(now: datetime) -> Q:
    """Материал кампании строки опубликован — тот же критерий, что у `is_published`."""
    return Q(campaign__news__is_published=True, campaign__news__published_at__lte=now) | Q(
        campaign__blog_post__is_published=True, campaign__blog_post__published_at__lte=now
    )


def queued_deliveries(now: datetime | None = None) -> QuerySet[NewsletterDelivery]:
    """
    Строки в очереди: `pending`/`sending` кампаний в сроке досылки.

    Аннотация `article_published` — опубликован ли материал кампании. Строки
    снятого с публикации материала из очереди не выпадают: опубликуют снова в
    сроке — досылка продолжится. Одно определение для задачи и подтверждения
    запуска, иначе подтверждение звало бы ждать рассылку, которую задача не шлёт.
    """
    now = now or timezone.now()
    return NewsletterDelivery.objects.filter(
        in_window_q(now, prefix="campaign__"),
        status__in=[NewsletterDelivery.STATUS_PENDING, NewsletterDelivery.STATUS_SENDING],
    ).annotate(
        article_published=Case(
            When(_published_q(now), then=Value(True)), default=Value(False), output_field=BooleanField()
        )
    )


def expire_overdue(now: datetime | None = None) -> int:
    """
    Отменяет строки кампаний вне срока досылки: `pending` и брошенные `sending` → `expired`.

    Кампании вне срока блокируются `select_for_update`: повторный запуск
    (`start_campaign`) держит ту же строку кампании, и после его коммита
    PostgreSQL перепроверяет `last_run_at` на новой версии — только что
    возвращённые в очередь строки не просрочатся. Строки без кампании (материал
    удалён) блокировать не через что — отдельный запрос. Возвращает число
    отменённых строк.
    """
    now = now or timezone.now()
    queued = Q(status=NewsletterDelivery.STATUS_PENDING) | Q(
        status=NewsletterDelivery.STATUS_SENDING, claimed_at__lt=now - STALE_SENDING_AFTER
    )
    with transaction.atomic():
        overdue = list(
            NewsletterCampaign.objects.select_for_update()
            .filter(~in_window_q(now))
            .filter(Exists(NewsletterDelivery.objects.filter(queued, campaign=OuterRef("pk"))))
            .values_list("pk", flat=True)
        )
        expired = NewsletterDelivery.objects.filter(queued, campaign_id__in=overdue).update(
            status=NewsletterDelivery.STATUS_EXPIRED, claimed_at=None
        )
        expired += NewsletterDelivery.objects.filter(queued, campaign__isnull=True).update(
            status=NewsletterDelivery.STATUS_EXPIRED, claimed_at=None
        )
    return expired


def requeue_stale_sending(now: datetime | None = None) -> int:
    """Брошенные `sending` кампаний в сроке досылки → `pending`."""
    now = now or timezone.now()
    return (
        queued_deliveries(now)
        .filter(status=NewsletterDelivery.STATUS_SENDING, claimed_at__lt=now - STALE_SENDING_AFTER)
        .update(status=NewsletterDelivery.STATUS_PENDING, claimed_at=None)
    )


def record_mailbox_failure(error: str) -> NewsletterMailboxFailure:
    return NewsletterMailboxFailure.objects.create(error=(error or "")[:1000])


def mailbox_pause(now: datetime | None = None) -> MailboxPause | None:
    """Пауза ящика: 24 часа от последнего отказа — рассылки или тестового письма."""
    now = now or timezone.now()
    failed_at = NewsletterMailboxFailure.objects.order_by("-occurred_at").values_list("occurred_at", flat=True).first()
    if failed_at is None or failed_at + MAILBOX_PAUSE <= now:
        return None
    return MailboxPause(failed_at=failed_at, until=failed_at + MAILBOX_PAUSE)


def queued_elsewhere(article: Article, now: datetime | None = None) -> list[QueuedCampaign]:
    """
    Другие кампании, у которых в очереди остались `pending`, — новые первыми.

    Поверх `queued_deliveries`: то же определение очереди и срока, что у задачи.
    Считаются только активные подписки: строку отписавшегося задача не отправит
    (`suppressed`), и обещать её в подтверждении нельзя.
    """
    now = now or timezone.now()
    own = NewsletterCampaign.objects.filter(**_campaign_filter(article)).values_list("pk", flat=True).first()
    deliveries = queued_deliveries(now).filter(status=NewsletterDelivery.STATUS_PENDING, newsletter__is_active=True)
    if own is not None:
        deliveries = deliveries.exclude(campaign_id=own)
    counts: dict[int, int] = {}
    published: dict[int, bool] = {}
    grouped = deliveries.order_by().values("campaign_id", "article_published").annotate(pending=Count("pk"))
    for row in grouped:
        counts[row["campaign_id"]] = row["pending"]
        published[row["campaign_id"]] = bool(row["article_published"])
    campaigns = NewsletterCampaign.objects.filter(pk__in=counts).select_related("news", "blog_post")
    result = []
    for campaign in sorted(campaigns, key=lambda c: (c.last_run_at, c.pk), reverse=True):
        deadline = campaign_deadline(campaign)
        material = campaign.article
        if deadline is None or material is None:
            continue
        result.append(
            QueuedCampaign(
                title=short_title(material.title),
                pending=counts[campaign.pk],
                deadline=deadline,
                published=published[campaign.pk],
            )
        )
    return result


def article_kind(article: Article) -> str:
    return "news" if isinstance(article, News) else "blog"


def article_label(article: Article) -> str:
    kind = "Новость" if isinstance(article, News) else "Статья блога"
    return f"{kind} «{article.title}»"


def is_published(article: Article, now: Any = None) -> bool:
    """Тот же критерий, что у публичного API: флаг и наступившая дата публикации."""
    now = now or timezone.now()
    return bool(article.is_published and article.published_at and article.published_at <= now)


def _site_url() -> str:
    return str(settings.SITE_URL).rstrip("/")


def article_url(article: Article) -> str:
    # Только сборкой: get_absolute_url новости ведёт в JSON API, у статьи — NoReverseMatch.
    section = "news" if isinstance(article, News) else "blog"
    return f"{_site_url()}/{section}/{article.slug}"


def article_image_url(article: Article) -> str | None:
    if not article.image:
        return None
    url = article.image.url
    if url.startswith(("http://", "https://")):
        return str(url)
    return f"{_site_url()}{url}"


def plain_text(value: str) -> str:
    """Текст HTML без тегов: блоки и `<br>` разделены пробелом, пробелы схлопнуты."""
    text = html.unescape(strip_tags(BLOCK_BOUNDARY.sub(" ", value or "")))
    return " ".join(text.split())


def article_content(article: Article) -> ArticleContent:
    """Анонс для письма: `excerpt` (уже очищен в `save()`), пустой — 40 слов из `content`."""
    excerpt_html = (article.excerpt or "").strip()
    if strip_tags(excerpt_html).strip():
        excerpt_text = plain_text(excerpt_html)
    else:
        excerpt_text = Truncator(plain_text(article.content or "")).words(EXCERPT_FALLBACK_WORDS)
        excerpt_html = f"<p>{html.escape(excerpt_text)}</p>" if excerpt_text else ""
    return ArticleContent(
        title=article.title,
        excerpt_html=excerpt_html,
        excerpt_text=excerpt_text,
        url=article_url(article),
        image_url=article_image_url(article),
    )


def daily_sent_count(now: Any = None) -> int:
    now = now or timezone.now()
    return NewsletterDelivery.objects.filter(
        status=NewsletterDelivery.STATUS_SENT, sent_at__gt=now - timedelta(hours=24)
    ).count()


def remaining_daily_quota(now: Any = None) -> int:
    return max(0, int(settings.NEWSLETTER_DAILY_CAP) - daily_sent_count(now))


def _campaign_filter(article: Article) -> dict[str, Article]:
    return {"news": article} if isinstance(article, News) else {"blog_post": article}


def recipients_to_send(article: Article) -> int:
    """Активные подписки, которым этот материал ещё не отправлен (`sent`)."""
    already_sent = NewsletterDelivery.objects.filter(
        newsletter=OuterRef("pk"),
        status=NewsletterDelivery.STATUS_SENT,
        **{f"campaign__{key}": value for key, value in _campaign_filter(article).items()},
    )
    return Newsletter.objects.filter(is_active=True).exclude(Exists(already_sent)).count()


def start_campaign(article: Article, user: Any) -> CampaignStart:
    """
    Готовит рассылку материала и возвращает кампанию после коммита.

    Принимается и при исчерпанном суточном потолке, и в паузу ящика: строки
    ждут в очереди, письма уходят прогонами `process_newsletter_queue`. Задачу
    не ставит: вызывающий после возврата сам зовёт
    `process_newsletter_queue.delay()` и ловит сбой брокера. Повторный запуск
    досылает и продлевает срок: новые активные подписки получают строки,
    `failed`, `suppressed` и `expired` активных подписок и брошенные `sending`
    возвращаются в `pending`, а `pending` и `expired` отписавшихся (или
    удалённых) подписок — в `suppressed`: иначе колонка вечно показывала бы их
    «в очереди» или «отменено», хотя письмо им не положено.
    `last_run_at = now` (начало нового срока досылки) — только при
    `queued > 0`. Запись журнала пишет вызывающий (`log_campaign_start`).
    `queued == 0` — отправлять некому.
    """
    now = timezone.now()
    if not is_published(article, now):
        raise NewsletterCampaignError(NOT_PUBLISHED_MESSAGE)

    with transaction.atomic():
        campaign, _ = NewsletterCampaign.objects.get_or_create(
            **_campaign_filter(article), defaults={"created_by": user if user.is_authenticated else None}
        )
        # Блокировка строки кампании сериализует два одновременных запуска и
        # запуск с `expire_overdue`: тот ждёт коммита и перепроверяет `last_run_at`.
        campaign = NewsletterCampaign.objects.select_for_update().get(pk=campaign.pk)
        deliveries = NewsletterDelivery.objects.filter(campaign=campaign)
        deliveries.filter(status=NewsletterDelivery.STATUS_SENDING, claimed_at__lt=now - STALE_SENDING_AFTER).update(
            status=NewsletterDelivery.STATUS_PENDING, claimed_at=None
        )
        deliveries.filter(
            status__in=[
                NewsletterDelivery.STATUS_FAILED,
                NewsletterDelivery.STATUS_SUPPRESSED,
                NewsletterDelivery.STATUS_EXPIRED,
            ],
            newsletter__is_active=True,
        ).update(status=NewsletterDelivery.STATUS_PENDING, claimed_at=None)
        deliveries.filter(
            Q(newsletter__isnull=True) | Q(newsletter__is_active=False),
            status__in=[NewsletterDelivery.STATUS_PENDING, NewsletterDelivery.STATUS_EXPIRED],
        ).update(status=NewsletterDelivery.STATUS_SUPPRESSED, claimed_at=None)
        active_ids = Newsletter.objects.filter(is_active=True).values_list("pk", flat=True)
        NewsletterDelivery.objects.bulk_create(
            [NewsletterDelivery(campaign=campaign, newsletter_id=pk) for pk in active_ids],
            ignore_conflicts=True,
        )
        queued = deliveries.filter(status=NewsletterDelivery.STATUS_PENDING, newsletter__is_active=True).count()
        if queued:
            campaign.last_run_at = now
            campaign.save(update_fields=["last_run_at"])
    return CampaignStart(campaign=campaign, queued=queued)


def log_campaign_start(article: Article, user: Any, queued: int) -> AuditLog:
    """Запись «Рассылка подписчикам» в журнал — запуск с `queued > 0`, даже если брокер недоступен."""
    return AuditLog.log_action(
        user=user,
        action=AUDIT_ACTION,
        resource_type=type(article).__name__,
        resource_id=article.pk,
        changes={"kind": article_kind(article), "title": article.title, "recipients": queued},
    )


def send_test(article: Article, user: Any) -> TransportResult:
    """
    Письмо по материалу на email сотрудника: без кампании, учёта и заголовков RFC 8058.

    В паузу ящика не отправляется: попытка продлила бы блокировку Яндекса, общую
    с письмами о заказах. Отказ ящика на тестовом письме тоже начинает паузу.
    """
    email = (getattr(user, "email", "") or "").strip()
    if not email:
        raise NewsletterCampaignError(NO_EMAIL_MESSAGE)
    pause = mailbox_pause()
    if pause is not None:
        failed_at = timezone.localtime(pause.failed_at)
        raise NewsletterCampaignError(
            TEST_PAUSED_MESSAGE.format(
                failed_date=failed_at.strftime("%d.%m"),
                failed_time=failed_at.strftime("%H:%M"),
                until=local_moment(pause.until),
            )
        )
    message = MarketingMessageBuilder().build_test(recipient=email, content=article_content(article))
    transport = SmtpMarketingTransport()
    try:
        result = transport.send(message)
    finally:
        transport.close()
    if result.status == STATUS_MAILBOX_FAILED:
        record_mailbox_failure(result.error)
    return result
