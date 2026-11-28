"""Bulk reimbursement must only change the selected owner's unpaid rows."""
from copy import deepcopy

import pytest
from fastapi.testclient import TestClient

import app.database as database
from app.main import app


def _profile(api, name="Mom"):
    return api.client.post("/api/profiles", json={"name": name}).json()["id"]


def _transaction(api, profile_id, **changes):
    data = {
        "profile_id": profile_id,
        "transaction_date": "2026-06-01",
        "amount": -100,
        "credit_card_id": "card-1",
    }
    data.update(changes)
    response = api.client.post("/api/transactions", json=data)
    assert response.status_code == 201
    return response.json()["id"]


def _reimburse(api, profile_id, day="2026-11-27"):
    return api.client.post(
        f"/api/profiles/{profile_id}/reimburse-all", json={"paid_back_date": day}
    )


def test_reimburse_all_preserves_everything_except_unpaid_reimbursement_state(api):
    selected = _profile(api)
    other = _profile(api, "Other")
    account = api.client.post("/api/accounts", json={"name": "Checking", "balance": 500}).json()["id"]
    api.client.post("/api/buckets", json={"name": "Savings", "account_id": account, "current_amount": 200})
    purchase = _transaction(api, selected, cashback_rate=0.03)
    refund = _transaction(api, selected, amount=25, refund_for_id=purchase)
    bank_paid = _transaction(api, selected, paid_to_bank=True)
    account_expense = _transaction(api, selected, credit_card_id=None, account_id=account)
    _transaction(api, selected, is_paid_back=True, paid_back_date="2026-01-15")
    # A previously allocated row must not move money or have its flag reset.
    api.fake.store["transactions"][0]["reimbursement_allocated"] = True
    _transaction(api, other, refund_for_id=purchase, amount=10)
    api.login("user-b", "b@example.com")
    foreign = _profile(api, "Foreign")
    _transaction(api, foreign)
    # Even an inconsistent cross-owner row cannot be changed by this action.
    _transaction(api, selected)
    api.login("user-a", "a@example.com")
    before = deepcopy(api.fake.store)

    response = _reimburse(api, selected)
    assert response.status_code == 200
    assert response.json() == {"updated_count": 4}
    changed_ids = {purchase, refund, bank_paid, account_expense}
    expected = deepcopy(before)
    for row in expected["transactions"]:
        if row["id"] in changed_ids:
            row.update(is_paid_back=True, paid_back_date="2026-11-27")
    assert api.fake.store == expected
    summary = api.client.get(f"/api/profiles/{selected}/summary").json()
    assert summary["total_unpaid"] == 0
    assert summary["cashback_pending"] == 0
    assert summary["cashback_earned"] == 3
    assert api.client.get(f"/api/profiles/{selected}/statement").json()["total_owed"] == 0


def test_reimburse_all_is_idempotent_and_keeps_existing_dates(api):
    selected = _profile(api)
    _transaction(api, selected, is_paid_back=True, paid_back_date="2026-01-15")
    _transaction(api, selected)
    # The summary was opened before another action reimbursed the first row.
    assert _reimburse(api, selected).json() == {"updated_count": 1}
    before = deepcopy(api.fake.store)
    assert _reimburse(api, selected, "2026-11-28").json() == {"updated_count": 0}
    assert api.fake.store == before


def test_reimburse_all_empty_profile(api):
    assert _reimburse(api, _profile(api)).json() == {"updated_count": 0}


def test_reimburse_all_updates_and_counts_past_response_row_cap(api, monkeypatch):
    selected = _profile(api)
    for _ in range(5):
        _transaction(api, selected)
    monkeypatch.setattr(database, "PAGE_SIZE", 2)
    assert _reimburse(api, selected).json() == {"updated_count": 5}
    rows = api.client.get(f"/api/profiles/{selected}/summary").json()["transactions"]
    assert len(rows) == 5
    assert all(t["is_paid_back"] and t["paid_back_date"] == "2026-11-27" for t in rows)


def test_reimburse_all_rejects_foreign_shared_and_missing_profiles(api):
    selected = _profile(api)
    _transaction(api, selected)
    shared = api.client.post(f"/api/profiles/{selected}/shares", json={"email": "b@example.com"})
    assert shared.status_code == 201
    before = deepcopy(api.fake.store)
    api.login("user-b", "b@example.com")
    assert _reimburse(api, selected).status_code == 404
    assert _reimburse(api, "missing-profile").status_code == 404
    assert api.fake.store == before


@pytest.mark.parametrize("payload", [{}, {"paid_back_date": "invalid"}, {"paid_back_date": None}])
def test_reimburse_all_requires_a_valid_date(api, payload):
    selected = _profile(api)
    _transaction(api, selected)
    before = deepcopy(api.fake.store)
    assert api.client.post(f"/api/profiles/{selected}/reimburse-all", json=payload).status_code == 422
    assert api.fake.store == before


def test_reimburse_all_requires_authentication():
    response = TestClient(app).post(
        "/api/profiles/any-profile/reimburse-all", json={"paid_back_date": "2026-11-27"}
    )
    assert response.status_code == 401
