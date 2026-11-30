"""Profile cashback accounting, isolation, validation, and printable payloads."""
from copy import deepcopy
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

import app.database as database
from app.main import app


def setup_profile(api):
    pid = api.client.post("/api/profiles", json={"name": "Sample A"}).json()["id"]
    card = api.client.post("/api/credit-cards", json={"name": "Visa"}).json()["id"]
    paid = api.client.post("/api/transactions", json={
        "profile_id": pid, "credit_card_id": card, "transaction_date": "2026-11-01",
        "amount": "-12500", "cashback_rate": "0.04", "is_paid_back": True,
        "paid_to_bank": False,
    }).json()["id"]
    api.client.post("/api/transactions", json={
        "profile_id": pid, "credit_card_id": card, "transaction_date": "2026-11-02",
        "amount": "-100", "cashback_rate": "0.03", "paid_to_bank": True,
    })
    return pid, card, paid


def redeem(api, pid, **changes):
    payload = {"amount": "100.00", "redeemed_on": "2026-11-29", "notes": "Sample redemption",
               "request_id": str(uuid4())}
    payload.update(changes)
    return api.client.post(f"/api/profiles/{pid}/cashback-redemptions", json=payload)


def summary(api, pid):
    return api.client.get(f"/api/profiles/{pid}/summary").json()


def test_records_cashback_without_rewriting_earnings_or_moving_money(api):
    pid, card, paid = setup_profile(api)
    account = api.client.post("/api/accounts", json={"name": "Checking", "balance": 500}).json()["id"]
    api.client.post("/api/buckets", json={"name": "Savings", "account_id": account, "current_amount": 200})
    summary(api, pid)
    before = deepcopy(api.fake.store)
    response = redeem(api, pid, notes="  Sample redemption  ")
    assert response.status_code == 201
    assert response.json()["notes"] == "Sample redemption"
    assert "owner_id" not in response.json()
    got = summary(api, pid)
    assert (got["cashback_earned"], got["cashback_redeemed"], got["cashback_available"]) == (500.00, 100, 400.00)
    assert got["cashback_pending"] == 3
    assert got["total_unpaid"] == 100
    assert got["cashback_by_card"] == [{"name": "Visa", "earned": 500.00, "pending": 3}]
    for table, rows in before.items():
        if table != "cashback_redemptions":
            assert api.fake.store[table] == rows
    statement = api.client.get(f"/api/profiles/{pid}/statement").json()
    assert statement["cashback_available"] == 400.00
    assert statement["cashback_redeemed"] == 100
    assert statement["cashback_redemptions"] == got["cashback_redemptions"]
    assert statement["total_owed"] == 100


def test_redemptions_do_not_touch_other_profiles_or_owners(api):
    pid, _, _ = setup_profile(api)
    other = api.client.post("/api/profiles", json={"name": "Other"}).json()["id"]
    api.login("user-b", "b@example.com")
    foreign, _, _ = setup_profile(api)
    assert redeem(api, foreign, amount="50.01").status_code == 201
    api.login("user-a", "a@example.com")
    assert redeem(api, pid).status_code == 201
    assert summary(api, other)["cashback_redemptions"] == []
    assert summary(api, pid)["cashback_redeemed"] == 100
    api.login("user-b", "b@example.com")
    assert summary(api, foreign)["cashback_redeemed"] == 50.01


def test_undo_restores_available_cashback(api):
    pid, _, _ = setup_profile(api)
    row = redeem(api, pid, amount="500.00").json()
    assert summary(api, pid)["cashback_available"] == 0
    response = api.client.delete(f"/api/profiles/{pid}/cashback-redemptions/{row['id']}")
    assert response.status_code == 204
    assert summary(api, pid)["cashback_available"] == 500.00
    assert summary(api, pid)["cashback_redemptions"] == []


def test_idempotent_retry_even_when_all_available_cashback_was_used(api):
    pid, _, _ = setup_profile(api)
    key = str(uuid4())
    first = redeem(api, pid, amount="500.00", request_id=key)
    retry = redeem(api, pid, amount="500.00", request_id=key)
    assert first.status_code == retry.status_code == 201
    assert first.json()["id"] == retry.json()["id"]
    assert len(api.fake.store["cashback_redemptions"]) == 1
    assert redeem(api, pid, amount="1", request_id=key).status_code == 409


@pytest.mark.parametrize("amount", ["500.01", "503.00"])
def test_cannot_redeem_over_available_or_pending_cashback(api, amount):
    pid, _, _ = setup_profile(api)
    assert redeem(api, pid, amount=amount).status_code == 400
    assert summary(api, pid)["cashback_redeemed"] == 0


@pytest.mark.parametrize("changes", [
    {"amount": "0"}, {"amount": "-1"}, {"amount": "0.001"}, {"amount": "NaN"},
    {"amount": "Infinity"}, {"amount": "10000000000"}, {"redeemed_on": "2026-02-30"},
    {"notes": "x" * 501}, {"request_id": "invalid"},
])
def test_rejects_invalid_redemption_values(api, changes):
    pid, _, _ = setup_profile(api)
    assert redeem(api, pid, **changes).status_code == 422


def test_foreign_and_shared_profiles_cannot_be_redeemed_or_undone(api):
    pid, _, _ = setup_profile(api)
    row = redeem(api, pid).json()
    assert api.client.post(f"/api/profiles/{pid}/shares", json={"email": "b@example.com"}).status_code == 201
    api.login("user-b", "b@example.com")
    assert redeem(api, pid).status_code == 404
    assert redeem(api, "missing").status_code == 404
    assert api.client.delete(f"/api/profiles/{pid}/cashback-redemptions/{row['id']}").status_code == 404
    other = api.client.post("/api/profiles", json={"name": "Other"}).json()["id"]
    assert api.client.delete(f"/api/profiles/{other}/cashback-redemptions/{row['id']}").status_code == 404
    api.login("user-a", "a@example.com")
    assert summary(api, pid)["cashback_redeemed"] == 100


def test_unauthenticated_cashback_writes_are_rejected():
    client = TestClient(app)
    assert client.post("/api/profiles/x/cashback-redemptions", json={}).status_code == 401
    assert client.delete("/api/profiles/x/cashback-redemptions/y").status_code == 401


def test_history_pages_past_response_cap_and_keeps_exact_cents(api, monkeypatch):
    pid, _, _ = setup_profile(api)
    for _ in range(5):
        assert redeem(api, pid, amount="0.01").status_code == 201
    monkeypatch.setattr(database, "PAGE_SIZE", 2)
    got = summary(api, pid)
    assert got["cashback_redeemed"] == 0.05
    assert got["cashback_available"] == 499.95
    assert len(got["cashback_redemptions"]) == 5


def test_existing_redirected_cashback_attribution_is_preserved(api):
    pid, card, _ = setup_profile(api)
    source = api.client.post("/api/profiles", json={"name": "Redirecting"}).json()["id"]
    api.client.put(f"/api/profiles/{source}", json={"cashback_to_profile_id": pid})
    api.client.post("/api/transactions", json={"profile_id": source, "credit_card_id": card,
                    "transaction_date": "2026-11-01", "amount": -100, "cashback_rate": "0.03", "is_paid_back": True})
    assert redeem(api, pid, amount="503.00").status_code == 201
    assert summary(api, pid)["cashback_available"] == 0
    assert summary(api, source)["cashback_redeemed"] == 0


def test_later_earnings_correction_exposes_shortfall_and_blocks_new_redemption(api):
    pid, _, paid = setup_profile(api)
    redeem(api, pid)
    api.client.put(f"/api/transactions/{paid}", json={"is_paid_back": False})
    assert summary(api, pid)["cashback_available"] == -100
    assert redeem(api, pid, amount="0.01").status_code == 400


def test_database_balance_race_returns_a_readable_error(api, monkeypatch):
    from conftest import _Query
    pid, _, _ = setup_profile(api)
    original = _Query.execute

    def execute(query):
        if query._table == "cashback_redemptions" and query._op == "insert":
            raise APIError({"code": "23514", "message": "Amount exceeds available cashback"})
        return original(query)

    monkeypatch.setattr(_Query, "execute", execute)
    response = redeem(api, pid)
    assert response.status_code == 400
    assert "available cashback" in response.json()["detail"]
