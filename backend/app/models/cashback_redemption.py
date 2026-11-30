"""Cashback already given to a profile, independent of bank/account balances."""
from datetime import date, datetime
from decimal import Decimal
from typing import Optional
from uuid import UUID

from pydantic import BaseModel, Field


class CashbackRedemptionCreate(BaseModel):
    amount: Decimal = Field(gt=0, max_digits=12, decimal_places=2)
    redeemed_on: date
    notes: Optional[str] = Field(default=None, max_length=500)
    # Reusing this key makes a retry after a dropped response safe.
    request_id: UUID


class CashbackRedemption(BaseModel):
    id: str
    profile_id: str
    amount: Decimal
    redeemed_on: date
    notes: Optional[str] = None
    request_id: UUID
    created_at: datetime
