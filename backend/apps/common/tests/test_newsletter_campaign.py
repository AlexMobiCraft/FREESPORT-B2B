"""
Рассылка новостей и статей блога подписчикам: сервис запуска, SMTP-транспорт
и задача очереди `process_newsletter_queue` (автодосылка GH-475). Транспорт —
locmem email-backend тестовых настроек, подделка соединения — только для обрывов SMTP.
"""

from __future__ import annotations

import logging
import socket
import threading
from datetime import datetime, timedelta
from smtplib import (
    SMTPAuthenticationError,
    SMTPDataError,
    SMTPRecipientsRefused,
    SMTPSenderRefused,
    SMTPServerDisconnected,
)
from typing import Any
from unittest.mock import patch

import pytest
from django.conf import settings as django_settings
from django.core import mail
from django.db import DEFAULT_DB_ALIAS, connection, connections, transaction
from django.utils import timezone

from apps.common import tasks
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
    TEST_EMAIL_NOTICE,
    MarketingDeliveryService,
    MarketingMessage,
    MarketingMessageBuilder,
    SmtpMarketingTransport,
    TransportResult,
)
from apps.common.services.newsletter_campaign import (
    NEWSLETTER_QUEUE_LOCK_ID,
    NO_EMAIL_MESSAGE,
    NOT_PUBLISHED_MESSAGE,
    NewsletterCampaignError,
    article_content,
    campaign_deadline,
    daily_sent_count,
    expire_overdue,
    log_campaign_start,
    mailbox_pause,
    plural,
    queued_elsewhere,
    recipients_to_send,
    record_mailbox_failure,
    send_test,
    start_campaign,
)
from apps.users.models import User

pytestmark = pytest.mark.django_db

SITE = "https://optisport.example"
_counter = iter(range(1, 1_000_000))


@pytest.fixture(autouse=True)
def site_settings(settings):
    settings.SITE_URL = SITE + "/"
    settings.NEWSLETTER_DAILY_CAP = 150
    settings.NEWSLETTER_SEND_INTERVAL_SECONDS = 0
    settings.DEFAULT_FROM_EMAIL = "noreply@optisport.example"


def make_news(**overrides: Any) -> News:
    number = next(_counter)
    defaults: dict[str, Any] = {
        "title": f"Новость рассылки {number}",
        "slug": f"newsletter-news-{number}",
        "excerpt": "<p>Краткий <strong>анонс</strong> &amp; детали</p>",
        "content": "<p>Полный текст новости, который в письмо не идёт.</p>",
        "is_published": True,
        "published_at": timezone.now() - timedelta(hours=1),
    }
    defaults.update(overrides)
    return News.objects.create(**defaults)


def make_post(**overrides: Any) -> BlogPost:
    number = next(_counter)
    defaults: dict[str, Any] = {
        "title": f"Статья рассылки {number}",
        "slug": f"newsletter-post-{number}",
        "excerpt": "Анонс статьи",
        "content": "<p>Текст статьи</p>",
        "is_published": True,
        "published_at": timezone.now() - timedelta(hours=1),
    }
    defaults.update(overrides)
    return BlogPost.objects.create(**defaults)


def subscribers(count: int) -> list[Newsletter]:
    return [Newsletter.objects.create(email=f"reader{next(_counter)}@example.com") for _ in range(count)]


def make_staff(email: str = "") -> User:
    return User.objects.create_user(
        email=email or f"marketer{next(_counter)}@example.com", password="x-Strong-Pass-1", is_staff=True
    )


def run(campaign: NewsletterCampaign | None = None) -> dict[str, Any]:
    """Прогон очереди: она общая для всех кампаний, аргумент — только для читаемости тестов."""
    return tasks.process_newsletter_queue()


def statuses(campaign: NewsletterCampaign) -> dict[str, int]:
    result: dict[str, int] = {}
    for status in campaign.deliveries.values_list("status", flat=True):
        result[status] = result.get(status, 0) + 1
    return result


def set_sent(count: int, *, at: Any = None) -> None:
    """`count` доставок `sent` другой кампании за последние сутки — расход суточного потолка."""
    campaign = NewsletterCampaign.objects.create(news=make_news())
    for subscription in subscribers(count):
        NewsletterDelivery.objects.create(
            campaign=campaign,
            newsletter=subscription,
            status=NewsletterDelivery.STATUS_SENT,
            sent_at=at or timezone.now() - timedelta(hours=1),
        )
    Newsletter.objects.filter(deliveries__campaign=campaign).update(is_active=False)


# --------------------------------------------------------------------------
# Письмо
# --------------------------------------------------------------------------


class TestArticleMessage:
    def test_news_letter_has_announce_button_image_and_unsubscribe(self):
        news = make_news()
        news.image.name = "news/images/2026/11/24/cover.png"
        subscription = subscribers(1)[0]

        message = MarketingMessageBuilder().build(subscription, "1", news.title, content=article_content(news))

        article_url = f"{SITE}/news/{news.slug}"
        unsubscribe = f"{SITE}/unsubscribe#{subscription.unsubscribe_token}"
        assert message.subject == news.title
        assert message.recipient == subscription.email
        assert f'href="{article_url}"' in message.html_body
        assert ">Читать на сайте<" in message.html_body
        assert f'src="{SITE}/media/news/images/2026/11/24/cover.png"' in message.html_body
        assert "<strong>анонс</strong>" in message.html_body
        assert "Полный текст" not in message.html_body
        assert f'href="{unsubscribe}"' in message.html_body
        assert ">Отписаться от рассылки<" in message.html_body
        assert "Краткий анонс & детали" in message.text_body
        assert "<" not in message.text_body
        assert f"Читать на сайте: {article_url}" in message.text_body
        assert f"Отписаться от рассылки: {unsubscribe}" in message.text_body
        assert message.headers == {
            "List-Unsubscribe": (f"<{SITE}/api/v1/newsletter/unsubscribe/one-click/{subscription.unsubscribe_token}/>"),
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        }
        assert TEST_EMAIL_NOTICE not in message.html_body + message.text_body

    def test_blog_link_without_image_and_empty_excerpt(self):
        words = " ".join(f"слово{index}" for index in range(60))
        post = make_post(excerpt="", content=f"<p>{words}</p>")

        content = article_content(post)
        message = MarketingMessageBuilder().build(subscribers(1)[0], "1", post.title, content=content)

        assert content.url == f"{SITE}/blog/{post.slug}"
        assert content.image_url is None
        assert "<img" not in message.html_body
        assert "слово39" in content.excerpt_text and "слово40" not in content.excerpt_text
        assert content.excerpt_text.endswith("…")
        assert "слово0" in message.html_body and "слово0" in message.text_body

    def test_fallback_excerpt_keeps_paragraph_boundaries(self):
        post = make_post(
            excerpt="",
            content="<p>Конец первого абзаца.</p><p>Начало второго.</p><ul><li>пункт</li><li>ещё</li></ul>"
            "<p>строка<br>перенос<br/>и&nbsp;так</p>",
        )

        content = article_content(post)

        assert content.excerpt_text == "Конец первого абзаца. Начало второго. пункт ещё строка перенос и так"
        assert "абзаца.Начало" not in content.excerpt_html

    def test_test_letter_has_notice_first_and_no_list_unsubscribe(self):
        news = make_news()

        message = MarketingMessageBuilder().build_test("staff@example.com", article_content(news))

        assert message.headers == {}
        assert message.text_body.splitlines()[0] == TEST_EMAIL_NOTICE
        body = message.html_body.split("<body", 1)[1]
        assert body.index(TEST_EMAIL_NOTICE) < body.index(news.title)
        assert f'href="{SITE}/unsubscribe"' in message.html_body
        assert f"Отписаться от рассылки: {SITE}/unsubscribe\n" in message.text_body


# --------------------------------------------------------------------------
# SMTP-транспорт
# --------------------------------------------------------------------------


def message(recipient: str = "one@example.com") -> MarketingMessage:
    return MarketingMessage(
        recipient=recipient,
        subject="Тема",
        html_body="<p>HTML</p>",
        text_body="Текст",
        headers={"List-Unsubscribe": "<https://x/one-click/t/>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"},
        campaign_id="1",
        recipient_ref=1,
    )


class FakeConnection:
    """Подмена SMTP-соединения: `None` в очереди сбоев — успешная отправка, `refuse` — отказ по адресу."""

    def __init__(
        self,
        failures: list[BaseException | None],
        open_error: BaseException | None = None,
        refuse: dict[str, BaseException] | None = None,
    ):
        self.failures = failures
        self.open_error = open_error
        self.refuse = refuse or {}
        self.opened = 0
        self.closed = 0
        self.sent: list[Any] = []

    def open(self) -> bool:
        self.opened += 1
        if self.open_error is not None:
            raise self.open_error
        return True

    def close(self) -> None:
        self.closed += 1

    def send_messages(self, messages: list[Any]) -> int:
        if self.failures:
            failure = self.failures.pop(0)
            if failure is not None:
                raise failure
        for email in messages:
            if email.to[0] in self.refuse:
                raise self.refuse[email.to[0]]
        self.sent.extend(messages)
        return len(messages)


class TestSmtpTransport:
    def test_sends_one_recipient_with_headers_from_default_sender(self):
        transport = SmtpMarketingTransport()
        try:
            result = transport.send(message())
        finally:
            transport.close()

        assert result.status == "sent"
        assert len(mail.outbox) == 1
        email = mail.outbox[0]
        assert email.to == ["one@example.com"]
        assert email.cc == [] and email.bcc == []
        assert email.from_email == "noreply@optisport.example"
        assert email.extra_headers["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
        assert email.alternatives[0][1] == "text/html"

    def test_connection_is_lazy_shared_and_has_timeout(self):
        connection = FakeConnection([])
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection) as factory:
            transport = SmtpMarketingTransport()
            assert factory.call_count == 0
            transport.send(message("a@example.com"))
            transport.send(message("b@example.com"))
            transport.close()

        factory.assert_called_once_with(fail_silently=False, timeout=30)
        assert (connection.opened, connection.closed, len(connection.sent)) == (1, 1, 2)

    def test_disconnect_reconnects_and_retries_once(self):
        connection = FakeConnection([SMTPServerDisconnected("bye")])
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection) as factory:
            transport = SmtpMarketingTransport()
            result = transport.send(message())
            transport.close()

        assert result.status == "sent"
        assert factory.call_count == 2
        assert len(connection.sent) == 1

    def test_second_disconnect_in_a_row_is_mailbox_failure(self):
        connection = FakeConnection([SMTPServerDisconnected("bye"), SMTPServerDisconnected("bye again")])
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection) as factory:
            transport = SmtpMarketingTransport()
            result = transport.send(message())

        assert result.status == STATUS_MAILBOX_FAILED
        assert "bye again" in result.error
        assert factory.call_count == 2
        assert transport._connection is None

    def test_address_refusal_keeps_connection_for_next_address(self):
        connection = FakeConnection(
            [], refuse={"a@example.com": SMTPRecipientsRefused({"a@example.com": (550, b"5.7.1 No such user!")})}
        )
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection) as factory:
            transport = SmtpMarketingTransport()
            refused = transport.send(message("a@example.com"))
            delivered = transport.send(message("b@example.com"))
            closed_before = connection.closed
            transport.close()

        assert (refused.status, delivered.status) == ("failed", "sent")
        assert "5.7.1 No such user!" in refused.error
        assert factory.call_count == 1 and connection.opened == 1
        assert closed_before == 0
        assert [email.to for email in connection.sent] == [["b@example.com"]]

    def test_data_error_by_address_keeps_connection(self):
        connection = FakeConnection([SMTPDataError(552, b"5.3.4 Message size exceeds limit"), None])
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection) as factory:
            transport = SmtpMarketingTransport()
            first = transport.send(message("a@example.com"))
            second = transport.send(message("b@example.com"))
            transport.close()

        assert (first.status, second.status) == ("failed", "sent")
        assert factory.call_count == 1

    def test_network_error_mid_session_closes_connection(self):
        connection = FakeConnection([ConnectionResetError(104, "reset"), None])
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection) as factory:
            transport = SmtpMarketingTransport()
            first = transport.send(message("a@example.com"))
            second = transport.send(message("b@example.com"))
            transport.close()

        assert (first.status, second.status) == ("failed", "sent")
        assert factory.call_count == 2

    def test_smtp_error_on_address_is_failed(self):
        refused = SMTPRecipientsRefused({"one@example.com": (550, b"no such user")})
        connection = FakeConnection([refused])
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection):
            transport = SmtpMarketingTransport()
            result = transport.send(message())
            transport.close()

        assert result.status == "failed"
        assert result.error == "SMTPRecipientsRefused: 550 no such user"
        assert "one@example.com" not in result.error

    @pytest.mark.parametrize(
        "open_error",
        [
            pytest.param(SMTPAuthenticationError(535, b"5.7.8 Error: authentication failed"), id="auth"),
            pytest.param(ConnectionRefusedError(111, "Connection refused"), id="refused"),
            pytest.param(socket.timeout("timed out"), id="timeout"),
        ],
    )
    def test_open_failure_is_mailbox_failure(self, open_error):
        connection = FakeConnection([], open_error=open_error)
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection):
            transport = SmtpMarketingTransport()
            result = transport.send(message())
            transport.close()

        assert result.status == STATUS_MAILBOX_FAILED
        assert type(open_error).__name__ in result.error
        assert connection.sent == []

    def test_reconnect_failure_after_disconnect_is_mailbox_failure(self):
        connection = FakeConnection([SMTPServerDisconnected("bye")])
        opened = {"count": 0}

        def factory(**kwargs):
            opened["count"] += 1
            if opened["count"] == 2:
                connection.open_error = ConnectionRefusedError(111, "Connection refused")
            return connection

        with patch("apps.common.services.marketing_email.get_connection", side_effect=factory):
            transport = SmtpMarketingTransport()
            result = transport.send(message())
            transport.close()

        assert result.status == STATUS_MAILBOX_FAILED

    @pytest.mark.parametrize(
        "error",
        [
            pytest.param(SMTPSenderRefused(553, b"5.7.1 Sender address rejected", "noreply@x"), id="sender"),
            pytest.param(SMTPDataError(421, b"4.7.0 Try again later"), id="421"),
            pytest.param(SMTPDataError(451, b"4.7.1 Ratelimit"), id="451"),
            pytest.param(SMTPDataError(554, b"5.7.1 Message rejected under suspicion of SPAM"), id="5.7.1"),
            pytest.param(SMTPRecipientsRefused({"one@example.com": (421, b"4.7.0 Closing")}), id="rcpt-421"),
        ],
    )
    def test_mailbox_replies_are_mailbox_failure(self, error):
        connection = FakeConnection([error])
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection):
            transport = SmtpMarketingTransport()
            result = transport.send(message())
            transport.close()

        assert result.status == STATUS_MAILBOX_FAILED

    @pytest.mark.parametrize(
        "error",
        [
            # Реальный ответ Яндекса на несуществующий адрес — отказ адреса, не ящика.
            pytest.param(
                SMTPRecipientsRefused({"one@example.com": (550, b"5.7.1 No such user!")}), id="yandex-no-user"
            ),
            pytest.param(SMTPRecipientsRefused({"one@example.com": (451, b"4.7.1 Try later")}), id="rcpt-451"),
            pytest.param(
                SMTPRecipientsRefused({"one@example.com": (550, b"5.7.1 Sending limit exceeded")}), id="rcpt-5.7"
            ),
            pytest.param(SMTPDataError(552, b"5.3.4 Message size exceeds limit"), id="size"),
        ],
    )
    def test_address_errors_stay_failed(self, error):
        connection = FakeConnection([error])
        with patch("apps.common.services.marketing_email.get_connection", return_value=connection):
            transport = SmtpMarketingTransport()
            result = transport.send(message())
            transport.close()

        assert result.status == "failed"


# --------------------------------------------------------------------------
# Запуск рассылки
# --------------------------------------------------------------------------


class TestStartCampaign:
    def test_creates_rows_for_active_only_and_audit(self):
        news = make_news()
        active = subscribers(3)
        Newsletter.objects.create(email="gone@example.com", is_active=False)
        staff = make_staff()

        started = start_campaign(news, staff)

        assert started.queued == 3
        assert started.campaign.news == news and started.campaign.blog_post is None
        assert started.campaign.created_by == staff and started.campaign.last_run_at is not None
        assert sorted(started.campaign.deliveries.values_list("newsletter_id", flat=True)) == sorted(
            s.pk for s in active
        )
        assert not AuditLog.objects.filter(action="newsletter_send").exists()

        log_campaign_start(news, staff, started.queued)

        entry = AuditLog.objects.get(action="newsletter_send")
        assert (entry.user, entry.resource_type, entry.resource_id) == (staff, "News", str(news.pk))
        assert entry.changes == {"kind": "news", "title": news.title, "recipients": 3}

    @pytest.mark.parametrize(
        "overrides",
        [
            pytest.param({"is_published": False}, id="unpublished"),
            pytest.param({"published_at": None}, id="no-date"),
            pytest.param({"published_at": timezone.now() + timedelta(days=1)}, id="future"),
        ],
    )
    def test_unpublished_is_refused_without_campaign(self, overrides):
        news = make_news(**overrides)
        subscribers(1)

        with pytest.raises(NewsletterCampaignError, match=NOT_PUBLISHED_MESSAGE):
            start_campaign(news, make_staff())

        assert not NewsletterCampaign.objects.exists()
        assert not AuditLog.objects.filter(action="newsletter_send").exists()

    def test_cap_exhausted_still_queues(self, settings):
        # Матрица: «Запуск при потолке 0» — кампания создана, строки ждут прогонов beat.
        settings.NEWSLETTER_DAILY_CAP = 2
        set_sent(2)
        news = make_news()
        subscribers(1)

        started = start_campaign(news, make_staff())
        result = run(started.campaign)

        assert started.queued == 1 and started.campaign.last_run_at is not None
        assert result["stopped"] == "daily_cap"
        assert statuses(started.campaign) == {"pending": 1}
        assert mail.outbox == []

        NewsletterDelivery.objects.filter(campaign__news__isnull=False, status="sent").exclude(
            campaign=started.campaign
        ).update(sent_at=timezone.now() - timedelta(hours=25))
        run()
        assert statuses(started.campaign) == {"sent": 1}

    def test_sent_older_than_day_do_not_count(self, settings):
        settings.NEWSLETTER_DAILY_CAP = 2
        set_sent(2, at=timezone.now() - timedelta(hours=25))
        news = make_news()
        subscribers(1)

        assert start_campaign(news, make_staff()).queued == 1

    def test_repeat_after_all_sent_queues_nothing(self):
        news = make_news()
        subscribers(2)
        staff = make_staff()
        run(start_campaign(news, staff).campaign)
        mail.outbox.clear()

        assert recipients_to_send(news) == 0
        again = start_campaign(news, staff)

        assert again.queued == 0
        assert not AuditLog.objects.filter(action="newsletter_send").exists()
        assert NewsletterCampaign.objects.filter(news=news).count() == 1

    def test_repeat_requeues_failed_resubscribed_and_new(self):
        news = make_news()
        sent, failed, resubscribed, gone = subscribers(4)
        staff = make_staff()
        campaign = start_campaign(news, staff).campaign
        campaign.deliveries.filter(newsletter=sent).update(status="sent", sent_at=timezone.now())
        campaign.deliveries.filter(newsletter=failed).update(status="failed", error="boom")
        campaign.deliveries.filter(newsletter__in=[resubscribed, gone]).update(status="suppressed")
        Newsletter.objects.filter(pk=gone.pk).update(is_active=False)
        newcomer = subscribers(1)[0]

        again = start_campaign(news, staff)

        assert again.campaign.pk == campaign.pk
        assert again.queued == 3
        rows = dict(campaign.deliveries.values_list("newsletter_id", "status"))
        assert rows == {
            sent.pk: "sent",
            failed.pk: "pending",
            resubscribed.pk: "pending",
            gone.pk: "suppressed",
            newcomer.pk: "pending",
        }

    def test_stale_sending_returns_to_pending_fresh_stays(self):
        news = make_news()
        stale, fresh = subscribers(2)
        campaign = start_campaign(news, make_staff()).campaign
        now = timezone.now()
        campaign.deliveries.filter(newsletter=stale).update(status="sending", claimed_at=now - timedelta(minutes=16))
        campaign.deliveries.filter(newsletter=fresh).update(status="sending", claimed_at=now - timedelta(minutes=5))

        again = start_campaign(news, make_staff())

        assert again.queued == 1
        assert dict(campaign.deliveries.values_list("newsletter_id", "status")) == {
            stale.pk: "pending",
            fresh.pk: "sending",
        }

    def test_blog_post_campaign(self):
        post = make_post()
        subscribers(1)

        staff = make_staff()
        started = start_campaign(post, staff)
        log_campaign_start(post, staff, started.queued)

        assert started.campaign.blog_post == post and started.campaign.news is None
        assert AuditLog.objects.get(action="newsletter_send").changes["kind"] == "blog"
        assert AuditLog.objects.get(action="newsletter_send").resource_type == "BlogPost"

    def test_pending_of_inactive_and_deleted_subscriptions_become_suppressed(self):
        news = make_news()
        stays, leaves, deleted = subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        leaves.unsubscribe()
        deleted.delete()

        again = start_campaign(news, make_staff())

        assert again.queued == 1
        assert sorted(campaign.deliveries.values_list("newsletter_id", "status"), key=str) == sorted(
            [(stays.pk, "pending"), (leaves.pk, "suppressed"), (None, "suppressed")], key=str
        )


# --------------------------------------------------------------------------
# Задача рассылки
# --------------------------------------------------------------------------


class TestSendTask:
    def test_blog_post_goes_through_task(self):
        post = make_post()
        subscribers(2)
        campaign = start_campaign(post, make_staff()).campaign

        result = run(campaign)

        assert result["sent"] == 2
        assert result["stopped"] == ""
        assert statuses(campaign) == {"sent": 2}
        assert len(mail.outbox) == 2
        for email in mail.outbox:
            assert f"/blog/{post.slug}" in email.body

    def test_first_run_sends_each_own_unsubscribe_link(self):
        news = make_news()
        readers = subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign

        result = run(campaign)

        assert result["sent"] == 3
        assert statuses(campaign) == {"sent": 3}
        assert sorted(email.to[0] for email in mail.outbox) == sorted(r.email for r in readers)
        for email in mail.outbox:
            reader = next(r for r in readers if r.email == email.to[0])
            assert email.subject == news.title
            assert f"/unsubscribe#{reader.unsubscribe_token}" in email.body
            assert reader.unsubscribe_token in email.extra_headers["List-Unsubscribe"]
            assert email.bcc == [] and email.cc == []
        assert all(row.sent_at for row in campaign.deliveries.all())

    def test_unsubscribed_after_queue_is_suppressed(self):
        news = make_news()
        stays, leaves = subscribers(2)
        campaign = start_campaign(news, make_staff()).campaign
        leaves.unsubscribe()

        run(campaign)

        assert [email.to for email in mail.outbox] == [[stays.email]]
        assert campaign.deliveries.get(newsletter=leaves).status == "suppressed"

    def test_unsubscribe_excludes_from_next_mailing(self):
        first, second = make_news(), make_news()
        stays, leaves = subscribers(2)
        run(start_campaign(first, make_staff()).campaign)
        leaves.unsubscribe()
        mail.outbox.clear()

        run(start_campaign(second, make_staff()).campaign)

        assert [email.to for email in mail.outbox] == [[stays.email]]

    def test_daily_cap_stops_and_leaves_pending(self, settings):
        settings.NEWSLETTER_DAILY_CAP = 5
        set_sent(2)
        news = make_news()
        subscribers(5)
        campaign = start_campaign(news, make_staff()).campaign

        result = run(campaign)

        assert result["stopped"] == "daily_cap"
        assert len(mail.outbox) == 3
        assert statuses(campaign) == {"sent": 3, "pending": 2}

    def test_unpublished_during_run_waits_in_queue(self):
        news = make_news()
        subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        original = SmtpMarketingTransport.send

        def send_and_unpublish(transport, message):
            result = original(transport, message)
            News.objects.filter(pk=news.pk).update(is_published=False)
            return result

        with patch.object(SmtpMarketingTransport, "send", send_and_unpublish):
            result = run(campaign)

        assert result["sent"] == 1 and result["stopped"] == ""
        assert statuses(campaign) == {"sent": 1, "pending": 2}

    def test_deleted_article_removes_campaign_keeps_rows(self):
        news = make_news()
        subscribers(2)
        campaign = start_campaign(news, make_staff()).campaign
        row_ids = list(campaign.deliveries.values_list("pk", flat=True))

        news.delete()

        assert not NewsletterCampaign.objects.filter(pk=campaign.pk).exists()
        rows = NewsletterDelivery.objects.filter(pk__in=row_ids)
        assert rows.count() == 2 and not rows.filter(campaign__isnull=False).exists()

    def test_deleted_during_run_keeps_sent_in_cap_and_orphans_expire(self):
        news = make_news()
        subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        row_ids = list(campaign.deliveries.values_list("pk", flat=True))
        original = SmtpMarketingTransport.send

        def send_and_delete(transport, message):
            result = original(transport, message)
            News.objects.filter(pk=news.pk).delete()
            return result

        with patch.object(SmtpMarketingTransport, "send", send_and_delete):
            result = run(campaign)

        assert result["sent"] == 1
        assert len(mail.outbox) == 1
        rows = NewsletterDelivery.objects.filter(pk__in=row_ids)
        assert sorted(rows.values_list("status", flat=True)) == ["pending", "pending", "sent"]
        assert not rows.filter(campaign__isnull=False).exists()
        assert daily_sent_count() == 1

    def test_deleting_mailed_article_and_subscription_keeps_cap(self, settings):
        settings.NEWSLETTER_DAILY_CAP = 2
        news = make_news()
        first, _second = subscribers(2)
        run(start_campaign(news, make_staff()).campaign)
        assert daily_sent_count() == 2

        news.delete()
        first.delete()

        assert daily_sent_count() == 2
        subscribers(1)
        mail.outbox.clear()
        run(start_campaign(make_news(), make_staff()).campaign)
        assert mail.outbox == []

    def test_subscription_deleted_after_queue_is_suppressed(self):
        news = make_news()
        stays, gone = subscribers(2)
        campaign = start_campaign(news, make_staff()).campaign
        row = campaign.deliveries.get(newsletter=gone)
        gone.delete()

        run(campaign)

        assert [email.to for email in mail.outbox] == [[stays.email]]
        row.refresh_from_db()
        assert (row.newsletter_id, row.status) == (None, "suppressed")

    def test_smtp_failure_on_one_address_others_go(self):
        news = make_news()
        good, bad, other = subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        original = SmtpMarketingTransport.send

        def flaky(transport, message):
            if message.recipient == bad.email:
                return TransportResult(status="failed", error="SMTPDataError: 554")
            return original(transport, message)

        with patch.object(SmtpMarketingTransport, "send", flaky):
            result = run(campaign)

        assert (result["sent"], result["failed"]) == (2, 1)
        row = campaign.deliveries.get(newsletter=bad)
        assert (row.status, row.error) == ("failed", "SMTPDataError: 554")
        assert sorted(email.to[0] for email in mail.outbox) == sorted([good.email, other.email])

    def test_claimed_row_is_skipped(self):
        news = make_news()
        claimed, free = subscribers(2)
        campaign = start_campaign(news, make_staff()).campaign
        campaign.deliveries.filter(newsletter=claimed).update(status="sending", claimed_at=timezone.now())

        run(campaign)

        assert [email.to for email in mail.outbox] == [[free.email]]
        assert campaign.deliveries.get(newsletter=claimed).status == "sending"

    def test_double_claim_returns_false(self):
        news = make_news()
        subscribers(1)
        campaign = start_campaign(news, make_staff()).campaign
        row = campaign.deliveries.get()

        assert tasks._claim(row.pk) is True
        assert tasks._claim(row.pk) is False
        row.refresh_from_db()
        assert row.status == "sending" and row.claimed_at is not None

    def test_unexpected_error_in_deliver_fails_one_address(self):
        news = make_news()
        good, bad, other = subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        original = MarketingDeliveryService.deliver

        def broken(service, recipient_ref, *args, **kwargs):
            if recipient_ref == bad.pk:
                raise ValueError("битый шаблон")
            return original(service, recipient_ref, *args, **kwargs)

        with patch.object(MarketingDeliveryService, "deliver", broken):
            result = run(campaign)

        assert (result["sent"], result["failed"], result["stopped"]) == (2, 1, "")
        row = campaign.deliveries.get(newsletter=bad)
        assert (row.status, row.error) == ("failed", "ValueError: битый шаблон")
        assert sorted(email.to[0] for email in mail.outbox) == sorted([good.email, other.email])

    def test_mailbox_failure_stops_run_and_requeues(self, caplog):
        news = make_news()
        subscribers(4)
        campaign = start_campaign(news, make_staff()).campaign
        original = SmtpMarketingTransport.send
        calls = []

        def blocked_after_first(transport, message):
            calls.append(message.recipient)
            if len(calls) == 1:
                return original(transport, message)
            return TransportResult(status=STATUS_MAILBOX_FAILED, error="SMTPDataError: (451, b'4.7.1 Try later')")

        with caplog.at_level(logging.ERROR, logger="apps.common.tasks"):
            with patch.object(SmtpMarketingTransport, "send", blocked_after_first):
                result = run(campaign)

        assert result["stopped"] == "mailbox"
        assert len(calls) == 2
        assert statuses(campaign) == {"sent": 1, "pending": 3}
        assert not campaign.deliveries.filter(claimed_at__isnull=False, status="pending").exists()
        assert "4.7.1 Try later" in caplog.text
        assert NewsletterMailboxFailure.objects.get().error == "SMTPDataError: (451, b'4.7.1 Try later')"

        mail.outbox.clear()
        assert run(campaign)["stopped"] == "mailbox_pause"
        assert mail.outbox == []

        NewsletterMailboxFailure.objects.update(occurred_at=timezone.now() - timedelta(hours=24, minutes=1))
        run(campaign)
        assert statuses(campaign) == {"sent": 4}
        assert len(mail.outbox) == 3

    def test_yandex_no_such_user_fails_address_and_run_goes_on(self):
        news = make_news()
        good, typo, other = subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        connection = FakeConnection(
            [], refuse={typo.email: SMTPRecipientsRefused({typo.email: (550, b"5.7.1 No such user!")})}
        )

        with patch("apps.common.services.marketing_email.get_connection", return_value=connection) as factory:
            result = run(campaign)

        assert (result["sent"], result["failed"], result["stopped"]) == (2, 1, "")
        row = campaign.deliveries.get(newsletter=typo)
        assert row.status == "failed" and "5.7.1 No such user!" in row.error
        assert sorted(email.to[0] for email in connection.sent) == sorted([good.email, other.email])
        assert factory.call_count == 1 and connection.opened == 1

    def test_double_disconnect_stops_run_and_keeps_pending(self):
        news = make_news()
        subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        connection = FakeConnection([SMTPServerDisconnected("bye"), SMTPServerDisconnected("bye again")])

        with patch("apps.common.services.marketing_email.get_connection", return_value=connection) as factory:
            result = run(campaign)

        assert result["stopped"] == "mailbox"
        assert statuses(campaign) == {"pending": 3}
        assert factory.call_count == 2
        assert connection.sent == []

    def test_login_refused_sends_nothing_and_opens_once(self):
        news = make_news()
        subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        connection = FakeConnection([], open_error=SMTPAuthenticationError(535, b"5.7.8 Invalid user or password"))

        with patch("apps.common.services.marketing_email.get_connection", return_value=connection):
            result = run(campaign)

        assert result["stopped"] == "mailbox"
        assert connection.opened == 1
        assert statuses(campaign) == {"pending": 3}

    def test_pause_runs_before_checks(self, settings):
        settings.NEWSLETTER_SEND_INTERVAL_SECONDS = 2
        news = make_news()
        subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign

        def unpublish_during_pause(seconds):
            News.objects.filter(pk=news.pk).update(is_published=False)

        with patch("apps.common.tasks.time.sleep", side_effect=unpublish_during_pause) as sleep:
            result = run(campaign)

        assert sleep.call_count == 1
        assert result["sent"] == 1
        assert len(mail.outbox) == 1
        assert statuses(campaign) == {"sent": 1, "pending": 2}

    def test_pause_between_letters(self, settings):
        settings.NEWSLETTER_SEND_INTERVAL_SECONDS = 2
        news = make_news()
        subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign

        with patch("apps.common.tasks.time.sleep") as sleep:
            run(campaign)

        assert [call.args for call in sleep.call_args_list] == [(2.0,), (2.0,)]

    def test_empty_queue_sends_nothing(self):
        result = run()

        assert result == {"sent": 0, "failed": 0, "suppressed": 0, "expired": 0, "stopped": ""}
        assert mail.outbox == []


# --------------------------------------------------------------------------
# Тестовое письмо
# --------------------------------------------------------------------------


class TestSendTest:
    def test_goes_only_to_staff_without_campaign(self):
        news = make_news(is_published=False)
        subscribers(2)
        staff = make_staff("me@example.com")

        result = send_test(news, staff)

        assert result.status == "sent"
        assert [email.to for email in mail.outbox] == [["me@example.com"]]
        email = mail.outbox[0]
        assert "List-Unsubscribe" not in email.extra_headers
        assert "List-Unsubscribe-Post" not in email.extra_headers
        assert email.body.splitlines()[0] == TEST_EMAIL_NOTICE
        assert not NewsletterCampaign.objects.exists() and not NewsletterDelivery.objects.exists()

    def test_staff_without_email_is_refused(self):
        staff = make_staff()
        staff.email = ""

        with pytest.raises(NewsletterCampaignError, match=NO_EMAIL_MESSAGE):
            send_test(make_news(), staff)

        assert mail.outbox == []

    def test_mailbox_pause_refuses_test_letter(self):
        # Тест во время паузы ящика не уходит: попытка продлила бы блокировку Яндекса.
        failed_at = timezone.make_aware(datetime(2026, 12, 14, 12, 5))
        NewsletterMailboxFailure.objects.create(occurred_at=failed_at, error="SMTPDataError: 451")
        staff = make_staff("me@example.com")

        with patch.object(timezone, "now", return_value=failed_at + timedelta(hours=3)):
            with pytest.raises(NewsletterCampaignError) as refused:
                send_test(make_news(), staff)

        assert str(refused.value) == (
            "Почтовый ящик отклонил отправку 14.12 в 12:05. Тестовое письмо можно отправить после 15.12 12:05."
        )
        assert mail.outbox == []

    def test_mailbox_failure_on_test_letter_starts_pause(self):
        failure = TransportResult(status=STATUS_MAILBOX_FAILED, error="SMTPAuthenticationError: 535")

        with patch.object(SmtpMarketingTransport, "send", return_value=failure):
            result = send_test(make_news(), make_staff())

        assert result.status == STATUS_MAILBOX_FAILED
        assert NewsletterMailboxFailure.objects.get().error == "SMTPAuthenticationError: 535"
        pause = mailbox_pause()
        assert pause is not None and pause.until == pause.failed_at + timedelta(hours=24)

    def test_pause_ends_after_24_hours(self):
        NewsletterMailboxFailure.objects.create(occurred_at=timezone.now() - timedelta(hours=24, seconds=1))

        assert mailbox_pause() is None
        assert send_test(make_news(), make_staff()).status == "sent"


# --------------------------------------------------------------------------
# Автодосылка (GH-475): матрица I/O спеки, по тесту на строку
# --------------------------------------------------------------------------


def launched(article: Any, *, ago: timedelta = timedelta(0)) -> NewsletterCampaign:
    """Запуск сотрудником, сдвинутый в прошлое на `ago` (`last_run_at`)."""
    campaign = start_campaign(article, make_staff()).campaign
    NewsletterCampaign.objects.filter(pk=campaign.pk).update(last_run_at=timezone.now() - ago)
    campaign.refresh_from_db()
    return campaign


class TestAutoResend:
    def test_first_run_after_rollout_expires_old_remainder_and_sends_nothing(self):
        readers = subscribers(3)
        old = [launched(make_news(), ago=timedelta(days=days)) for days in (4, 5, 8)]
        never_run = NewsletterCampaign.objects.create(news=make_news())  # last_run_at IS NULL
        NewsletterDelivery.objects.create(campaign=never_run, newsletter=readers[0])
        stale = old[0].deliveries.get(newsletter=readers[0])
        NewsletterDelivery.objects.filter(pk=stale.pk).update(
            status="sending", claimed_at=timezone.now() - timedelta(minutes=16)
        )

        result = run()

        assert result["expired"] == 3 * 3 + 1
        assert result["sent"] == 0 and mail.outbox == []
        for campaign in [*old, never_run]:
            assert set(statuses(campaign)) == {"expired"}

    def test_orphan_rows_of_deleted_article_expire_first_step(self):
        # Матрица: «Строки-сироты» — материал удалён, у `pending` и брошенной
        # `sending` `campaign IS NULL`; первым шагом прогона → `expired`, писем нет.
        news = make_news()
        stale, waiting = subscribers(2)
        campaign = start_campaign(news, make_staff()).campaign
        campaign.deliveries.filter(newsletter=stale).update(
            status="sending", claimed_at=timezone.now() - timedelta(minutes=16)
        )
        row_ids = list(campaign.deliveries.values_list("pk", flat=True))
        news.delete()
        rows = NewsletterDelivery.objects.filter(pk__in=row_ids)
        assert not rows.filter(campaign__isnull=False).exists()

        result = run()

        assert result["expired"] == 2
        assert result["sent"] == 0 and mail.outbox == []
        assert dict(rows.values_list("newsletter_id", "status")) == {stale.pk: "expired", waiting.pk: "expired"}

    def test_fresh_sending_of_overdue_campaign_waits_for_stale_threshold(self):
        # Письмо может ещё уходить: `sending` моложе 15 минут не трогаем и вне срока.
        in_flight, waiting = subscribers(2)
        campaign = launched(make_news(), ago=timedelta(days=4))
        campaign.deliveries.filter(newsletter=in_flight).update(status="sending", claimed_at=timezone.now())

        assert expire_overdue() == 1

        assert dict(campaign.deliveries.values_list("newsletter_id", "status")) == {
            in_flight.pk: "sending",
            waiting.pk: "expired",
        }

    def test_new_campaign_goes_first_old_continues_when_new_is_empty(self):
        subscribers(2)
        old_news, new_news = make_news(), make_news()
        old = launched(old_news, ago=timedelta(days=1))
        new = start_campaign(new_news, make_staff()).campaign

        run()

        assert [email.subject for email in mail.outbox] == [new_news.title] * 2 + [old_news.title] * 2
        assert statuses(old) == {"sent": 2} and statuses(new) == {"sent": 2}

    def test_newer_launch_preempts_running_campaign_from_next_letter(self):
        subscribers(3)
        old_news, new_news = make_news(), make_news()
        launched(old_news, ago=timedelta(hours=1))
        original = SmtpMarketingTransport.send
        started: list[bool] = []

        def send_and_launch_new(transport, message):
            result = original(transport, message)
            if not started:
                started.append(True)
                start_campaign(new_news, make_staff())
            return result

        with patch.object(SmtpMarketingTransport, "send", send_and_launch_new):
            run()

        subjects = [email.subject for email in mail.outbox]
        assert subjects == [old_news.title] + [new_news.title] * 3 + [old_news.title] * 2

    def test_inside_campaign_longest_without_letters_first(self):
        y, z, x = subscribers(3)  # pk: Y < Z < X — порядок по pk дал бы Y, Z, X
        earlier = NewsletterCampaign.objects.create(news=make_news())
        now = timezone.now()
        NewsletterDelivery.objects.create(
            campaign=earlier, newsletter=y, status="sent", sent_at=now - timedelta(days=1)
        )
        NewsletterDelivery.objects.create(
            campaign=earlier, newsletter=z, status="sent", sent_at=now - timedelta(days=7)
        )
        NewsletterDelivery.objects.create(campaign=earlier, newsletter=x, status="expired")
        start_campaign(make_news(), make_staff())

        run()

        assert [email.to[0] for email in mail.outbox] == [x.email, z.email, y.email]

    def test_inside_campaign_order_uses_latest_letter_of_subscription(self):
        # У Y письма 10 и 1 день назад, у Z — 5 дней назад: считается последнее
        # письмо, поэтому Z (5 дней) раньше Y (1 день), хотя первое письмо Y старше.
        y, z = subscribers(2)
        now = timezone.now()
        for newsletter, ago in ((y, 10), (y, 1), (z, 5)):
            NewsletterDelivery.objects.create(
                campaign=NewsletterCampaign.objects.create(news=make_news()),
                newsletter=newsletter,
                status="sent",
                sent_at=now - timedelta(days=ago),
            )
        start_campaign(make_news(), make_staff())

        run()

        assert [email.to[0] for email in mail.outbox] == [z.email, y.email]

    def test_unpublished_rows_wait_and_go_after_republish_in_window(self):
        news = make_news()
        subscribers(2)
        campaign = launched(news, ago=timedelta(days=1))
        News.objects.filter(pk=news.pk).update(is_published=False)

        assert run()["sent"] == 0
        assert statuses(campaign) == {"pending": 2}

        News.objects.filter(pk=news.pk).update(is_published=True)
        run()
        assert statuses(campaign) == {"sent": 2}

    def test_future_publication_date_waits_in_queue(self):
        # Флаг публикации стоит, но дата перенесена в будущее: материал не
        # опубликован (`_published_q` с условием о дате), строки ждут, прогон
        # завершается, а не крутит `_claim` → `_release` под блокировкой.
        news = make_news()
        subscribers(2)
        campaign = launched(news, ago=timedelta(days=1))
        News.objects.filter(pk=news.pk).update(is_published=True, published_at=timezone.now() + timedelta(hours=2))

        result = run()

        assert result["sent"] == 0 and result["stopped"] == ""
        assert mail.outbox == []
        assert statuses(campaign) == {"pending": 2}

        News.objects.filter(pk=news.pk).update(published_at=timezone.now() - timedelta(minutes=1))
        run()
        assert statuses(campaign) == {"sent": 2}

    def test_future_publication_date_of_blog_post_waits_in_queue(self):
        post = make_post()
        subscribers(2)
        campaign = launched(post, ago=timedelta(days=1))
        BlogPost.objects.filter(pk=post.pk).update(is_published=True, published_at=timezone.now() + timedelta(hours=2))

        result = run()

        assert result["sent"] == 0 and result["stopped"] == ""
        assert mail.outbox == []
        assert statuses(campaign) == {"pending": 2}

        BlogPost.objects.filter(pk=post.pk).update(published_at=timezone.now() - timedelta(minutes=1))
        run()
        assert statuses(campaign) == {"sent": 2}

    def test_cap_exhausted_with_empty_queue_is_quiet(self, settings, caplog):
        # beat заходит каждые 15 минут: при пустой очереди потолок — не остановка.
        settings.NEWSLETTER_DAILY_CAP = 2
        set_sent(2)

        with caplog.at_level(logging.WARNING, logger="apps.common.tasks"):
            result = run()

        assert result["stopped"] == ""
        assert "потолок" not in caplog.text

    def test_mailbox_pause_with_empty_queue_is_quiet(self, caplog):
        NewsletterMailboxFailure.objects.create(error="SMTPDataError: 451")

        with caplog.at_level(logging.WARNING, logger="apps.common.tasks"):
            result = run()

        assert result["stopped"] == ""
        assert "пауза" not in caplog.text

    def test_unpublished_rows_expire_with_window(self):
        news = make_news(is_published=False)
        reader = subscribers(1)[0]
        campaign = NewsletterCampaign.objects.create(news=news, last_run_at=timezone.now() - timedelta(days=4))
        NewsletterDelivery.objects.create(campaign=campaign, newsletter=reader)

        run()

        assert statuses(campaign) == {"expired": 1}

    def test_relaunch_of_expired_requeues_with_new_window(self):
        news = make_news()
        subscribers(2)
        campaign = launched(news, ago=timedelta(days=4))
        run()
        assert statuses(campaign) == {"expired": 2}

        before = timezone.now()
        again = start_campaign(news, make_staff())

        assert again.queued == 2
        assert statuses(campaign) == {"pending": 2}
        assert again.campaign.last_run_at >= before
        assert campaign_deadline(again.campaign) == again.campaign.last_run_at + timedelta(days=3)
        run()
        assert statuses(campaign) == {"sent": 2}

    def test_expired_of_inactive_subscription_becomes_suppressed(self):
        # Решение владельца 15.12.2026: как `pending` отписавшихся — в `suppressed`.
        news = make_news()
        stays, leaves, deleted = subscribers(3)
        campaign = launched(news, ago=timedelta(days=4))
        run()
        assert statuses(campaign) == {"expired": 3}
        leaves.unsubscribe()
        deleted.delete()

        again = start_campaign(news, make_staff())

        assert again.queued == 1
        assert sorted(campaign.deliveries.values_list("newsletter_id", "status"), key=str) == sorted(
            [(stays.pk, "pending"), (leaves.pk, "suppressed"), (None, "suppressed")], key=str
        )

    def test_failed_is_not_resent_automatically(self):
        news = make_news()
        good, bad = subscribers(2)
        campaign = start_campaign(news, make_staff()).campaign
        campaign.deliveries.filter(newsletter=bad).update(status="failed", error="550")

        run()
        run()

        assert dict(campaign.deliveries.values_list("newsletter_id", "status")) == {good.pk: "sent", bad.pk: "failed"}
        assert [email.to for email in mail.outbox] == [[good.email]]

    def test_stale_sending_in_window_returns_to_queue(self):
        news = make_news()
        stale, fresh = subscribers(2)
        campaign = start_campaign(news, make_staff()).campaign
        now = timezone.now()
        campaign.deliveries.filter(newsletter=stale).update(status="sending", claimed_at=now - timedelta(minutes=16))
        campaign.deliveries.filter(newsletter=fresh).update(status="sending", claimed_at=now - timedelta(minutes=5))

        run()

        assert dict(campaign.deliveries.values_list("newsletter_id", "status")) == {
            stale.pk: "sent",
            fresh.pk: "sending",
        }

    def test_mailbox_failure_on_third_letter_requeues_and_pauses_runs(self):
        news = make_news()
        subscribers(5)
        campaign = start_campaign(news, make_staff()).campaign
        original = SmtpMarketingTransport.send
        calls: list[str] = []

        def blocked_on_third(transport, message):
            calls.append(message.recipient)
            if len(calls) == 3:
                return TransportResult(status=STATUS_MAILBOX_FAILED, error="SMTPDataError: (554, b'5.7.1 limit')")
            return original(transport, message)

        with patch.object(SmtpMarketingTransport, "send", blocked_on_third):
            result = run()

        assert result["stopped"] == "mailbox"
        assert statuses(campaign) == {"sent": 2, "pending": 3}
        assert NewsletterMailboxFailure.objects.count() == 1
        with patch.object(SmtpMarketingTransport, "send", blocked_on_third):
            later = run()
        assert later["stopped"] == "mailbox_pause" and len(calls) == 3

    def test_mailbox_failure_elsewhere_during_run_stops_before_next_letter(self):
        # Отказ ящика на тестовом письме из другого процесса посреди прогона: пауза
        # проверяется перед каждым письмом, следующее письмо не уходит.
        news = make_news()
        subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        original = SmtpMarketingTransport.send

        def send_then_test_letter_fails(transport, message):
            result = original(transport, message)
            record_mailbox_failure("SMTPDataError: (554, b'5.7.1 limit')")
            return result

        with patch.object(SmtpMarketingTransport, "send", send_then_test_letter_fails):
            result = run()

        assert result["stopped"] == "mailbox_pause"
        assert len(mail.outbox) == 1
        assert statuses(campaign) == {"sent": 1, "pending": 2}

    def test_launch_during_pause_is_accepted_and_waits(self):
        NewsletterMailboxFailure.objects.create(error="SMTPDataError: 451")
        news = make_news()
        subscribers(1)

        started = start_campaign(news, make_staff())

        assert started.queued == 1
        assert run()["stopped"] == "mailbox_pause"
        assert statuses(started.campaign) == {"pending": 1}

    def test_queue_of_other_campaigns_new_first_with_published_flag(self):
        subscribers(2)
        older, hidden, own = make_news(), make_news(), make_news()
        older_campaign = launched(older, ago=timedelta(days=2))
        launched(hidden, ago=timedelta(days=1))
        News.objects.filter(pk=hidden.pk).update(is_published=False)
        launched(make_news(), ago=timedelta(days=4))  # вне срока — не в очереди
        launched(own)

        others = queued_elsewhere(own)

        assert [(o.title, o.pending, o.published) for o in others] == [
            (hidden.title, 2, False),
            (older.title, 2, True),
        ]
        assert others[1].deadline == campaign_deadline(older_campaign)

    def test_queue_of_other_campaigns_counts_only_active_subscriptions(self):
        # Решение владельца 15.12.2026: строку отписавшегося задача не отправит —
        # в подтверждении её не обещаем.
        _stays, leaves, deleted = subscribers(3)
        other, own = make_news(), make_news()
        launched(other, ago=timedelta(days=1))
        leaves.unsubscribe()
        deleted.delete()

        others = queued_elsewhere(own)

        assert [(o.title, o.pending) for o in others] == [(other.title, 1)]

    def test_queue_of_other_campaigns_skips_campaign_with_only_inactive_rows(self):
        reader = subscribers(1)[0]
        other, own = make_news(), make_news()
        launched(other, ago=timedelta(days=1))
        reader.unsubscribe()

        assert queued_elsewhere(own) == []

    def test_plural_forms(self):
        forms = {n: plural(n, "письмо", "письма", "писем") for n in (0, 1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 101, 111)}

        assert forms == {
            0: "писем",
            1: "письмо",
            2: "письма",
            4: "письма",
            5: "писем",
            11: "писем",
            12: "писем",
            14: "писем",
            21: "письмо",
            22: "письма",
            25: "писем",
            101: "письмо",
            111: "писем",
        }

    def test_registered_in_beat_every_15_minutes(self):
        entry = django_settings.CELERY_BEAT_SCHEDULE["process-newsletter-queue"]

        assert entry == {
            "task": "apps.common.tasks.process_newsletter_queue",
            "schedule": 900,
            "options": {"expires": 840},
        }
        assert tasks.process_newsletter_queue.name == entry["task"]
        assert django_settings.NEWSLETTER_RESEND_DAYS == 3

    def test_lock_is_released_after_error(self):
        with patch.object(tasks, "_process_queue", side_effect=RuntimeError("boom")):
            with pytest.raises(RuntimeError):
                run()

        assert lock_free_elsewhere()


def lock_free_elsewhere() -> bool:
    """Свободна ли блокировка очереди: проба из второго соединения, сразу отпускает."""
    other = connections.create_connection(DEFAULT_DB_ALIAS)
    try:
        with other.cursor() as cursor:
            cursor.execute("SELECT pg_try_advisory_lock(%s)", [NEWSLETTER_QUEUE_LOCK_ID])
            free = cursor.fetchone()[0]
            if free:
                cursor.execute("SELECT pg_advisory_unlock(%s)", [NEWSLETTER_QUEUE_LOCK_ID])
    finally:
        other.close()
    return bool(free)


WAIT_SECONDS = 10


def backend_pid() -> int:
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_backend_pid()")
        return int(cursor.fetchone()[0])


def wait_until_blocked_by(blocked_pid: int, holder_pid: int) -> bool:
    """Ждёт, пока соединение `blocked_pid` встанет на блокировке соединения `holder_pid`."""
    other = connections.create_connection(DEFAULT_DB_ALIAS)
    try:
        with other.cursor() as cursor:
            deadline = timezone.now() + timedelta(seconds=WAIT_SECONDS)
            while timezone.now() < deadline:
                # pg_blocking_pids читает менеджер блокировок напрямую, снимка статистики у неё нет.
                cursor.execute("SELECT %s = ANY(pg_blocking_pids(%s))", [holder_pid, blocked_pid])
                if cursor.fetchone()[0]:
                    return True
                threading.Event().wait(0.05)
    finally:
        other.close()
    return False


def wait_until_lock_free() -> bool:
    """Ждёт, пока PostgreSQL уберёт сессию умершего соединения и снимет его advisory-блокировку.

    `close()` на клиенте и уборка сессии на сервере не синхронны: backend замечает обрыв
    и освобождает блокировки асинхронно, поэтому проба сразу после close() — гонка.
    """
    deadline = timezone.now() + timedelta(seconds=WAIT_SECONDS)
    while timezone.now() < deadline:
        if lock_free_elsewhere():
            return True
        threading.Event().wait(0.05)
    return False


@pytest.mark.django_db(transaction=True)
class TestConcurrency:
    """Второе соединение: данные теста закоммичены (`transactional_db`), поток — своё соединение Django."""

    def test_second_run_without_lock_exits_without_sending(self):
        news = make_news()
        readers = subscribers(3)
        campaign = start_campaign(news, make_staff()).campaign
        original = SmtpMarketingTransport.send
        inside_send = threading.Event()
        parallel_done = threading.Event()
        outcome: dict[str, Any] = {}

        def send_waiting_for_parallel_run(transport, message):
            if not inside_send.is_set():
                inside_send.set()
                parallel_done.wait(WAIT_SECONDS)
            return original(transport, message)

        def first_run() -> None:
            try:
                outcome["first"] = tasks.process_newsletter_queue()
            except Exception as exc:  # ошибку потока проверяет тест после join
                outcome["error"] = exc
            finally:
                inside_send.set()
                connection.close()

        with patch.object(SmtpMarketingTransport, "send", send_waiting_for_parallel_run):
            thread = threading.Thread(target=first_run)
            thread.start()
            try:
                assert inside_send.wait(WAIT_SECONDS)
                outcome["second"] = tasks.process_newsletter_queue()
            finally:
                parallel_done.set()
                thread.join(2 * WAIT_SECONDS)

        assert "error" not in outcome
        assert outcome["second"]["stopped"] == "locked" and outcome["second"]["sent"] == 0
        assert outcome["first"]["sent"] == 3
        assert sorted(email.to[0] for email in mail.outbox) == sorted(r.email for r in readers)
        assert statuses(campaign) == {"sent": 3}
        assert lock_free_elsewhere()

    def test_lock_dies_with_holder_connection(self):
        news = make_news()
        subscribers(2)
        start_campaign(news, make_staff())
        holder = connections.create_connection(DEFAULT_DB_ALIAS)
        with holder.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_lock(%s)", [NEWSLETTER_QUEUE_LOCK_ID])

        try:
            assert run()["stopped"] == "locked"
            assert mail.outbox == []
        finally:
            holder.close()  # упавший воркер: PostgreSQL снимает сессионную блокировку сам

        assert wait_until_lock_free()  # уборка сессии на сервере асинхронна закрытию клиента
        assert run()["sent"] == 2

    def test_relaunch_racing_expiry_keeps_rows_pending(self):
        # Матрица: «Повторный запуск во время просрочки». Запуск держит строку
        # кампании, expire_overdue во втором соединении ждёт его коммита и
        # перепроверяет last_run_at на новой версии строки.
        news = make_news()
        subscribers(2)
        campaign = launched(news, ago=timedelta(days=3, minutes=1))
        assert statuses(campaign) == {"pending": 2}
        holder_pid = backend_pid()
        started_expiry = threading.Event()
        outcome: dict[str, Any] = {}

        def expire_in_other_connection() -> None:
            try:
                outcome["pid"] = backend_pid()
                started_expiry.set()
                outcome["expired"] = expire_overdue()
            except Exception as exc:  # ошибку потока проверяет тест после join
                outcome["error"] = exc
            finally:
                started_expiry.set()
                connection.close()

        thread = threading.Thread(target=expire_in_other_connection)
        with transaction.atomic():
            again = start_campaign(news, make_staff())
            thread.start()
            assert started_expiry.wait(WAIT_SECONDS)
            outcome["waited"] = wait_until_blocked_by(outcome["pid"], holder_pid)
        thread.join(2 * WAIT_SECONDS)

        assert "error" not in outcome
        assert outcome["waited"] is True
        assert outcome["expired"] == 0
        assert statuses(campaign) == {"pending": 2}
        assert campaign_deadline(again.campaign) > timezone.now() + timedelta(days=2)
