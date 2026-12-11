"""UJ-100: "are you human?" check gates the ask routes (F87, Cloudflare Turnstile mocked)."""

from __future__ import annotations

import json
from http import HTTPStatus
from typing import TYPE_CHECKING, Self, cast

import pytest
from fastapi.testclient import TestClient
from vecinita_chat_rag_backend.app import create_app
from vecinita_chat_rag_backend.human_verification import (
    HUMAN_PASS_HEADER,
    TURNSTILE_VERIFY_URL,
    HumanVerificationConfig,
)
from vecinita_shared_schemas.json_types import JsonObject, as_json_object

from tests.helpers.json_response import response_json_object

if TYPE_CHECKING:
    from vecinita_chat_rag_backend.config import ChatRagSettings
    from vecinita_chat_rag_backend.service import ChatRagService


pytestmark = [pytest.mark.e2e, pytest.mark.integration]

_SIGNING_KEY = "e2e-signing-key"
_TURNSTILE_SECRET = "e2e-turnstile-secret"  # noqa: S105  # test value, not a real secret
_ASK_BODY = {"question": "What are the food pantry hours?"}
_ASK_PATHS = ["/api/v1/ask", "/api/v1/ask/stream"]

_ENABLED = HumanVerificationConfig(
    enabled=True,
    turnstile_site_key="e2e-site-key",
    turnstile_secret_key=_TURNSTILE_SECRET,
    signing_key=_SIGNING_KEY,
)


def _parse_sse(raw: str) -> list[JsonObject]:
    return [
        as_json_object(cast("object", json.loads(line.removeprefix("data: "))))
        for line in raw.splitlines()
        if line.startswith("data: ")
    ]


def _mock_turnstile(monkeypatch: pytest.MonkeyPatch, *, success: bool) -> None:
    """Replace the Cloudflare call so no real network request is made."""

    class _FakeResponse:
        @staticmethod
        def json() -> dict[str, object]:
            return {"success": success, "error-codes": []}

    class _FakeAsyncClient:
        def __init__(self, *_args: object, **_kwargs: object) -> None:
            return

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return

        async def post(self, url: str, *, data: dict[str, str]) -> _FakeResponse:
            _ = data
            assert url == TURNSTILE_VERIFY_URL
            return _FakeResponse()

    monkeypatch.setattr("httpx.AsyncClient", _FakeAsyncClient)


@pytest.fixture
def human_client(chat_settings: ChatRagSettings, chat_service: ChatRagService) -> TestClient:
    """Chat-RAG app on the seeded corpus with the human check switched on."""
    app = create_app(
        settings=chat_settings,
        chat_service=chat_service,
        human_verification=_ENABLED,
    )
    return TestClient(app)


def _verify(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> str:
    _mock_turnstile(monkeypatch, success=True)
    resp = client.post("/api/v1/human/verify", json={"token": "widget-token"})
    assert resp.status_code == HTTPStatus.OK
    human_pass = response_json_object(resp)["human_pass"]
    assert isinstance(human_pass, str)
    monkeypatch.undo()
    return human_pass


def test_uj100_verify_then_ask_and_stream(
    human_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A visitor is refused, passes the check once, then both ask routes answer."""
    config = response_json_object(human_client.get("/api/v1/human/config"))
    assert config["enabled"] is True
    assert config["site_key"] == "e2e-site-key"

    for path in _ASK_PATHS:
        refused = human_client.post(path, json=_ASK_BODY)
        assert refused.status_code == HTTPStatus.FORBIDDEN
        assert response_json_object(refused)["detail"] == "human_verification_required"

    human_pass = _verify(human_client, monkeypatch)
    headers = {HUMAN_PASS_HEADER: human_pass}

    ask = human_client.post("/api/v1/ask", json=_ASK_BODY, headers=headers)
    assert ask.status_code == HTTPStatus.OK
    assert response_json_object(ask)["answer"]

    stream = human_client.post("/api/v1/ask/stream", json=_ASK_BODY, headers=headers)
    assert stream.status_code == HTTPStatus.OK
    assert _parse_sse(stream.text)[-1].get("done") is True


def test_uj100_cloudflare_rejection_issues_no_pass(
    human_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When Cloudflare says "not human", no pass is issued and ask stays closed."""
    _mock_turnstile(monkeypatch, success=False)
    verify = human_client.post("/api/v1/human/verify", json={"token": "bad-token"})
    assert verify.status_code == HTTPStatus.FORBIDDEN
    assert "human_pass" not in verify.text
    monkeypatch.undo()

    ask = human_client.post("/api/v1/ask", json=_ASK_BODY)
    assert ask.status_code == HTTPStatus.FORBIDDEN


def test_uj100_tampered_pass_is_refused(
    human_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Altering the payload of a real pass makes both ask routes refuse it."""
    human_pass = _verify(human_client, monkeypatch)
    payload, signature = human_pass.split(".")
    tampered = f"{payload}x.{signature}"

    for path in _ASK_PATHS:
        resp = human_client.post(path, json=_ASK_BODY, headers={HUMAN_PASS_HEADER: tampered})
        assert resp.status_code == HTTPStatus.FORBIDDEN
