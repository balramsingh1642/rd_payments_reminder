"""Core 60-month RD installment rules, cycle calculation, masking, and status distribution."""

from __future__ import annotations

import calendar
import re
from datetime import date, datetime
from typing import Any, Dict, Optional, Tuple

MAX_INSTALLMENTS = 60
CYCLE_FIRST_HALF = "01-15"
CYCLE_SECOND_HALF = "16-END"
DEFAULT_INTEREST_RATE = 6.7

MONTH_NAMES = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}


def last_day_of_month(year: int, month: int) -> int:
    return calendar.monthrange(year, month)[1]


def parse_date_flexible(value: Any) -> Optional[date]:
    """Parse common date formats into a datetime.date object."""
    if value is None:
        return None
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    if isinstance(value, datetime):
        return value.date()

    raw = str(value).strip()
    if not raw:
        return None

    # ISO YYYY-MM-DD, YYYY/MM/DD, YYYY.MM.DD
    m = re.match(r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$", raw)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        return date(y, mo, min(d, last_day_of_month(y, mo)))

    # DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY
    m = re.match(r"^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$", raw)
    if m:
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        return date(y, mo, min(d, last_day_of_month(y, mo)))

    # DD-MM-YY or DD/MM/YY or DD.MM.YY
    m = re.match(r"^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2})$", raw)
    if m:
        d, mo, y = int(m.group(1)), int(m.group(2)), 2000 + int(m.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            return date(y, mo, min(d, last_day_of_month(y, mo)))

    # DD-MMM-YYYY or DD MMM YYYY or DD.MMM.YYYY or DD-MMM-YY
    m = re.match(r"^(\d{1,2})[-\s/.]([A-Za-z]{3,9})[-\s/.](\d{2,4})$", raw)
    if m:
        d = int(m.group(1))
        mo = MONTH_NAMES.get(m.group(2).lower())
        y = int(m.group(3))
        if y < 100:
            y += 2000
        if mo:
            return date(y, mo, min(d, last_day_of_month(y, mo)))

    # MMM-YYYY or MMM YYYY (fallback to 15th if ambiguous)
    m = re.match(r"^([A-Za-z]{3,9})[-\s/](\d{4})$", raw)
    if m:
        mo = MONTH_NAMES.get(m.group(1).lower())
        y = int(m.group(2))
        if mo:
            return date(y, mo, 15)

    return None


def infer_cycle(next_due_date: Optional[date] = None, opening_date: Optional[date] = None, explicit_cycle: Optional[str] = None) -> str:
    """Determine whether account belongs to 01-15 or 16-END monthly cycle."""
    if explicit_cycle in (CYCLE_FIRST_HALF, CYCLE_SECOND_HALF):
        return explicit_cycle
    ref = opening_date or next_due_date
    if ref is None:
        return CYCLE_FIRST_HALF
    return CYCLE_FIRST_HALF if ref.day <= 15 else CYCLE_SECOND_HALF


def cycle_due_date_for_month(year: int, month: int, cycle: str) -> date:
    """Return the exact due date within (year, month) for a given half-month cycle."""
    if cycle == CYCLE_FIRST_HALF:
        return date(year, month, 15)
    return date(year, month, last_day_of_month(year, month))


def advance_due_date(current_due: date, months: int, cycle: str) -> date:
    """Advance next RD installment due date by `months`, aligned to 15th or month-end."""
    total_months = (current_due.year * 12 + (current_due.month - 1)) + months
    target_year = total_months // 12
    target_month = (total_months % 12) + 1
    return cycle_due_date_for_month(target_year, target_month, cycle)


def mask_account_number(account_no: str, masked: bool = True) -> str:
    """Mask all characters of an account number except the last 3 characters."""
    s = str(account_no or "").strip()
    if not masked or len(s) <= 3:
        return s
    return ("•" * (len(s) - 3)) + s[-3:]


def parse_months_paid(value: Any) -> int:
    """Parse Month Paid Upto (e.g., 18, '18/60', '18 months') clamped to 0..60."""
    if value is None:
        return 0
    if isinstance(value, (int, float)):
        return max(0, min(MAX_INSTALLMENTS, int(value)))
    raw = str(value).strip()
    m = re.search(r"(\d+)", raw)
    if not m:
        return 0
    return max(0, min(MAX_INSTALLMENTS, int(m.group(1))))


def parse_amount(value: Any) -> float:
    """Parse denomination/installment amount cleanly."""
    if value is None:
        return 0.0
    if isinstance(value, (int, float)):
        return max(0.0, float(value))
    m = re.search(r"(\d[\d,]*(?:\.\d+)?)", str(value))
    if not m:
        return 0.0
    try:
        return max(0.0, float(m.group(1).replace(",", "")))
    except ValueError:
        return 0.0


def estimate_maturity_value(denomination: float, annual_rate: float = DEFAULT_INTEREST_RATE, total_months: int = MAX_INSTALLMENTS) -> float:
    """Estimate 5-year (60-month) RD maturity value using quarterly compounding."""
    if denomination <= 0:
        return 0.0
    r_quarter = (annual_rate / 100.0) / 4.0
    total = 0.0
    for k in range(1, total_months + 1):
        quarters_remaining = (total_months + 1 - k) / 3.0
        total += denomination * ((1.0 + r_quarter) ** quarters_remaining)
    return round(total, 2)


def classify_account(account: Dict[str, Any], ref_date: Optional[date] = None, interest_rate: float = DEFAULT_INTEREST_RATE) -> Dict[str, Any]:
    """Compute full derived status, pending/advance/on-time classification, and totals for an account."""
    today = ref_date or date.today()
    months_paid = parse_months_paid(account.get("months_paid", 0))
    denomination = parse_amount(account.get("denomination", 0))
    opening_date = parse_date_flexible(account.get("opening_date"))
    due_date = parse_date_flexible(account.get("next_due_date"))
    cycle = infer_cycle(due_date, opening_date, account.get("cycle"))

    if due_date is None:
        due_date = cycle_due_date_for_month(today.year, today.month, cycle)

    # Effective deadline follows the organization half-month rule (15th or month-end)
    effective_due = cycle_due_date_for_month(due_date.year, due_date.month, cycle)

    remaining_months = max(0, MAX_INSTALLMENTS - months_paid)
    total_deposited = round(denomination * months_paid, 2)
    total_principal_target = round(denomination * MAX_INSTALLMENTS, 2)
    est_maturity = estimate_maturity_value(denomination, interest_rate, MAX_INSTALLMENTS)
    est_interest = round(max(0.0, est_maturity - total_principal_target), 2)

    months_diff = (effective_due.year - today.year) * 12 + (effective_due.month - today.month)

    if months_paid >= MAX_INSTALLMENTS:
        status = "matured"
        status_label = "Matured (60/60)"
        is_pending = False
        pending_months = 0
        advance_months = 0
        days_delta = 0
    elif effective_due < today:
        status = "overdue"
        status_label = "Overdue"
        is_pending = True
        days_delta = (today - effective_due).days
        # Number of installments overdue up to today's cycle
        current_cycle_due = cycle_due_date_for_month(today.year, today.month, cycle)
        pending_months = max(1, (today.year - effective_due.year) * 12 + (today.month - effective_due.month) + (1 if today >= current_cycle_due or effective_due.month == today.month else 0))
        pending_months = min(remaining_months, pending_months)
        advance_months = 0
    elif months_diff == 0:
        status = "pending"
        status_label = "Pending (Due 15th)" if cycle == CYCLE_FIRST_HALF else "Pending (Due Month-End)"
        is_pending = True
        pending_months = 1
        advance_months = 0
        days_delta = (effective_due - today).days
    elif months_diff == 1:
        status = "paid_on_time"
        status_label = "Paid (On Time)"
        is_pending = False
        pending_months = 0
        advance_months = 0
        days_delta = (effective_due - today).days
    else:
        status = "advance"
        advance_months = months_diff - 1
        status_label = f"Advance (+{advance_months} mo)"
        is_pending = False
        pending_months = 0
        days_delta = (effective_due - today).days

    return {
        "id": account.get("id"),
        "account_no": str(account.get("account_no", "")).strip(),
        "account_name": str(account.get("account_name", "")).strip(),
        "denomination": denomination,
        "months_paid": months_paid,
        "remaining_months": remaining_months,
        "next_due_date": due_date.isoformat(),
        "opening_date": opening_date.isoformat() if opening_date else None,
        "cycle": cycle,
        "cycle_label": "01–15 (Before 15th)" if cycle == CYCLE_FIRST_HALF else "16–End (Before Month-End)",
        "status": status,
        "status_label": status_label,
        "is_pending": is_pending,
        "pending_months": pending_months,
        "pending_amount": round(denomination * pending_months, 2),
        "advance_months": advance_months,
        "days_delta": days_delta,
        "total_deposited": total_deposited,
        "total_principal_target": total_principal_target,
        "est_maturity_value": est_maturity,
        "est_interest_earned": est_interest,
        "last_payment_date": account.get("last_payment_date"),
        "last_payment_timeliness": account.get("last_payment_timeliness"),
        "notes": account.get("notes") or "",
    }


def apply_payment(account: Dict[str, Any], installments_count: int = 1, payment_date: Optional[date] = None) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """Apply `installments_count` payments to an account and return (updated_account, payment_record)."""
    pay_date = payment_date or date.today()
    months_paid = parse_months_paid(account.get("months_paid", 0))
    if months_paid >= MAX_INSTALLMENTS:
        raise ValueError("Account has already completed all 60 installments.")

    count = max(1, int(installments_count))
    remaining = MAX_INSTALLMENTS - months_paid
    if count > remaining:
        count = remaining

    denomination = parse_amount(account.get("denomination", 0))
    due_date = parse_date_flexible(account.get("next_due_date"))
    opening_date = parse_date_flexible(account.get("opening_date"))
    cycle = infer_cycle(due_date, opening_date, account.get("cycle"))
    if due_date is None:
        due_date = cycle_due_date_for_month(pay_date.year, pay_date.month, cycle)

    effective_due = cycle_due_date_for_month(due_date.year, due_date.month, cycle)

    # Determine timeliness against the half-month cycle deadline
    if pay_date > effective_due:
        timeliness = "late"
    elif count > 1 or (effective_due.year, effective_due.month) > (pay_date.year, pay_date.month):
        timeliness = "advance"
    else:
        timeliness = "on_time"

    new_months_paid = months_paid + count
    new_due_date = advance_due_date(due_date, count, cycle)
    amount_paid = round(denomination * count, 2)

    updated = dict(account)
    updated["months_paid"] = new_months_paid
    updated["next_due_date"] = new_due_date.isoformat()
    updated["cycle"] = cycle
    updated["last_payment_date"] = pay_date.isoformat()
    updated["last_payment_timeliness"] = timeliness

    payment_record = {
        "account_id": account.get("id"),
        "account_no": str(account.get("account_no", "")).strip(),
        "account_name": str(account.get("account_name", "")).strip(),
        "denomination": denomination,
        "installments_paid": count,
        "amount_paid": amount_paid,
        "from_month": months_paid + 1,
        "to_month": new_months_paid,
        "due_date_covered": due_date.isoformat(),
        "new_next_due_date": new_due_date.isoformat(),
        "payment_date": pay_date.isoformat(),
        "timeliness": timeliness,
        "cycle": cycle,
    }
    return updated, payment_record
