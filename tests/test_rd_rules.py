"""Unit tests for 60-month RD installment rules, cycles, and account masking."""

import unittest
from datetime import date

from backend.rd_rules import (
    CYCLE_FIRST_HALF,
    CYCLE_SECOND_HALF,
    advance_due_date,
    apply_payment,
    classify_account,
    estimate_maturity_value,
    infer_cycle,
    mask_account_number,
    parse_date_flexible,
)


class TestRDRules(unittest.TestCase):
    def test_mask_account_number(self):
        self.assertEqual(mask_account_number("020045123456", True), "•••••••••456")
        self.assertEqual(mask_account_number("020045123456", False), "020045123456")
        self.assertEqual(mask_account_number("123", True), "123")
        self.assertEqual(mask_account_number("9876", True), "•6" if False else "•876")

    def test_cycle_inference_and_month_end_advancement(self):
        self.assertEqual(infer_cycle(date(2026, 12, 15)), CYCLE_FIRST_HALF)
        self.assertEqual(infer_cycle(date(2026, 12, 1)), CYCLE_FIRST_HALF)
        self.assertEqual(infer_cycle(date(2026, 12, 16)), CYCLE_SECOND_HALF)
        self.assertEqual(infer_cycle(date(2026, 12, 31)), CYCLE_SECOND_HALF)

        # Month-end cycle across Dec -> Jan -> Feb -> Mar preserves last day of month!
        d1 = advance_due_date(date(2026, 12, 31), 1, CYCLE_SECOND_HALF)
        self.assertEqual(d1, date(2027, 1, 31))
        d2 = advance_due_date(d1, 1, CYCLE_SECOND_HALF)
        self.assertEqual(d2, date(2027, 2, 28))
        d3 = advance_due_date(d2, 1, CYCLE_SECOND_HALF)
        self.assertEqual(d3, date(2027, 3, 31))

        # Leap year Feb 2028
        d_leap = advance_due_date(date(2028, 1, 31), 1, CYCLE_SECOND_HALF)
        self.assertEqual(d_leap, date(2028, 2, 29))

    def test_status_classification(self):
        ref = date(2026, 12, 11)

        overdue = classify_account(
            {
                "account_no": "100001",
                "account_name": "Overdue User",
                "denomination": 1000,
                "months_paid": 10,
                "next_due_date": "2026-11-15",
            },
            ref_date=ref,
        )
        self.assertEqual(overdue["status"], "overdue")
        self.assertTrue(overdue["is_pending"])
        self.assertEqual(overdue["pending_months"], 1)

        pending_15 = classify_account(
            {
                "account_no": "100002",
                "account_name": "Pending 15",
                "denomination": 1000,
                "months_paid": 18,
                "next_due_date": "2026-12-03",
            },
            ref_date=ref,
        )
        # 03-Dec-2026 belongs to 01-15 cycle, so on 11-Dec-2026 it is still Pending (due by 15th), not Overdue
        self.assertEqual(pending_15["status"], "pending")
        self.assertEqual(pending_15["cycle"], CYCLE_FIRST_HALF)
        self.assertEqual(pending_15["days_delta"], 4)

        paid_on_time = classify_account(
            {
                "account_no": "100003",
                "account_name": "On Time User",
                "denomination": 2000,
                "months_paid": 20,
                "next_due_date": "2027-01-15",
            },
            ref_date=ref,
        )
        self.assertEqual(paid_on_time["status"], "paid_on_time")
        self.assertFalse(paid_on_time["is_pending"])

        advance = classify_account(
            {
                "account_no": "100004",
                "account_name": "Advance User",
                "denomination": 5000,
                "months_paid": 30,
                "next_due_date": "2027-03-31",
            },
            ref_date=ref,
        )
        self.assertEqual(advance["status"], "advance")
        self.assertEqual(advance["advance_months"], 2)

        matured = classify_account(
            {
                "account_no": "100005",
                "account_name": "Matured User",
                "denomination": 1000,
                "months_paid": 60,
                "next_due_date": "2026-12-31",
            },
            ref_date=ref,
        )
        self.assertEqual(matured["status"], "matured")
        self.assertEqual(matured["remaining_months"], 0)

    def test_payment_cap_at_60_and_timeliness(self):
        acc = {
            "id": 1,
            "account_no": "020012345678",
            "account_name": "Tester",
            "denomination": 1000,
            "months_paid": 58,
            "next_due_date": "2026-12-15",
        }
        updated, rec = apply_payment(acc, installments_count=5, payment_date=date(2026, 12, 11))
        # Capped at 60 months (only 2 remaining)
        self.assertEqual(updated["months_paid"], 60)
        self.assertEqual(rec["installments_paid"], 2)
        self.assertEqual(rec["amount_paid"], 2000.0)
        self.assertEqual(rec["timeliness"], "advance")
        self.assertEqual(updated["next_due_date"], "2027-02-15")

        with self.assertRaises(ValueError):
            apply_payment(updated, installments_count=1, payment_date=date(2026, 12, 11))

    def test_flexible_date_parsing_and_maturity_estimate(self):
        self.assertEqual(parse_date_flexible("15-12-2026"), date(2026, 12, 15))
        self.assertEqual(parse_date_flexible("31/12/2026"), date(2026, 12, 31))
        self.assertEqual(parse_date_flexible("15-Dec-2026"), date(2026, 12, 15))
        # ₹100/mo @ 6.7% over 60 months should be around ₹7,136
        mat = estimate_maturity_value(100, 6.7, 60)
        self.assertGreater(mat, 7100)
        self.assertLess(mat, 7200)


if __name__ == "__main__":
    unittest.main()
