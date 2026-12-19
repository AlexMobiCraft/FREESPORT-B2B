"""
URLconf для приложения integrations.
"""

from django.urls import include, path

app_name = "integrations"

urlpatterns = [
    path("1c/exchange/", include("apps.integrations.onec_exchange.urls")),
]
