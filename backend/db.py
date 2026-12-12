"""SQLite persistence layer for RD accounts and payment ledger."""

from __future__ import annotations

import json
import os
import sqlite3
from contextlib import closing, contextmanager
from datetime import date, datetime, timezone
from typing import Any, Dict, Iterator, List, Optional

from backend.rd_rules import (
    DEFAULT_INTEREST_RATE,
    advance_due_date,
    apply_payment,
    classify_account,
    cycle_due_date_for_month,
    infer_cycle,
    parse_amount,
    parse_date_flexible,
    parse_months_paid,
)

DEFAULT_DB_PATH = os.path.join(os.path.dirname(os.path.dirname(__file__)), "rd_tracker.db")


class Database:
    def __init__(self, db_path: str = DEFAULT_DB_PATH):
        self.db_path = db_path
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys = ON;")
            with conn:
                yield conn

    @staticmethod
    def _utc_now_iso() -> str:
        return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS accounts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    account_no TEXT NOT NULL UNIQUE,
                    account_name TEXT NOT NULL,
                    denomination REAL NOT NULL DEFAULT 0,
                    months_paid INTEGER NOT NULL DEFAULT 0,
                    next_due_date TEXT NOT NULL,
                    opening_date TEXT,
                    cycle TEXT NOT NULL DEFAULT '01-15',
                    last_payment_date TEXT,
                    last_payment_timeliness TEXT,
                    notes TEXT DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS payments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    account_id INTEGER NOT NULL,
                    account_no TEXT NOT NULL,
                    account_name TEXT NOT NULL,
                    denomination REAL NOT NULL,
                    installments_paid INTEGER NOT NULL DEFAULT 1,
                    amount_paid REAL NOT NULL,
                    from_month INTEGER NOT NULL,
                    to_month INTEGER NOT NULL,
                    due_date_covered TEXT NOT NULL,
                    new_next_due_date TEXT NOT NULL,
                    payment_date TEXT NOT NULL,
                    timeliness TEXT NOT NULL,
                    cycle TEXT NOT NULL,
                    note TEXT DEFAULT '',
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS upload_lots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    lot_type TEXT NOT NULL,
                    label TEXT NOT NULL,
                    record_count INTEGER NOT NULL DEFAULT 0,
                    total_amount REAL NOT NULL DEFAULT 0,
                    summary TEXT DEFAULT '',
                    rollback_data TEXT NOT NULL DEFAULT '[]',
                    uploaded_at TEXT NOT NULL
                );
                """
            )
            # Safe schema migrations for existing databases
            acc_cols = {r["name"] for r in conn.execute("PRAGMA table_info(accounts)").fetchall()}
            if "lot_id" not in acc_cols:
                conn.execute("ALTER TABLE accounts ADD COLUMN lot_id INTEGER")

            pay_cols = {r["name"] for r in conn.execute("PRAGMA table_info(payments)").fetchall()}
            if "lot_id" not in pay_cols:
                conn.execute("ALTER TABLE payments ADD COLUMN lot_id INTEGER")

            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value) VALUES ('interest_rate', ?)",
                (str(DEFAULT_INTEREST_RATE),),
            )

    def get_settings(self) -> Dict[str, Any]:
        with self._connect() as conn:
            rows = conn.execute("SELECT key, value FROM settings").fetchall()
            data = {r["key"]: r["value"] for r in rows}
            try:
                rate = float(data.get("interest_rate", DEFAULT_INTEREST_RATE))
            except ValueError:
                rate = DEFAULT_INTEREST_RATE
            return {"interest_rate": rate}

    def update_settings(self, interest_rate: Optional[float] = None) -> Dict[str, Any]:
        with self._connect() as conn:
            if interest_rate is not None:
                rate = max(0.0, min(25.0, float(interest_rate)))
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES ('interest_rate', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (str(rate),),
                )
        return self.get_settings()

    @staticmethod
    def _normalize_lock_creds(raw_creds: Any) -> List[Dict[str, Any]]:
        creds: List[Dict[str, Any]] = []
        if isinstance(raw_creds, list):
            for item in raw_creds:
                if isinstance(item, dict) and item.get("id"):
                    creds.append({
                        "id": str(item["id"]),
                        "rpId": str(item.get("rpId") or ""),
                        "label": str(item.get("label") or "Device"),
                        "addedAt": int(item.get("addedAt") or 0),
                    })
        return creds

    @classmethod
    def _normalize_lock_user(cls, raw_user: Any) -> Optional[Dict[str, Any]]:
        if not isinstance(raw_user, dict):
            return None
        uid = str(raw_user.get("userId") or "").strip().lower()
        if not uid:
            return None
        user: Dict[str, Any] = {
            "userId": uid,
            "displayName": str(raw_user.get("displayName") or uid).strip(),
            "role": "admin" if str(raw_user.get("role") or "") == "admin" else "user",
            "updatedAt": int(raw_user.get("updatedAt") or 0),
            "createdAt": int(raw_user.get("createdAt") or 0),
            "webauthnCredentials": cls._normalize_lock_creds(raw_user.get("webauthnCredentials")),
        }
        for str_key in (
            "salt",
            "passwordHash",
            "recoveryQuestion",
            "recoverySalt",
            "recoveryAnswerHash",
            "recoveryKeySalt",
            "recoveryKeyHash",
        ):
            val = raw_user.get(str_key)
            if val is not None and val != "":
                user[str_key] = str(val)
        return user

    def get_app_lock_config(self) -> Dict[str, Any]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT value FROM settings WHERE key = 'app_lock_config'"
            ).fetchone()
            if not row or not row["value"]:
                return {"enabled": False, "updatedAt": 0, "webauthnCredentials": [], "users": []}
            try:
                cfg = json.loads(row["value"])
                if not isinstance(cfg, dict):
                    return {"enabled": False, "updatedAt": 0, "webauthnCredentials": [], "users": []}
                if "webauthnCredentials" not in cfg or not isinstance(cfg["webauthnCredentials"], list):
                    cfg["webauthnCredentials"] = []
                if "users" not in cfg or not isinstance(cfg["users"], list):
                    cfg["users"] = []
                return cfg
            except json.JSONDecodeError:
                return {"enabled": False, "updatedAt": 0, "webauthnCredentials": [], "users": []}

    def save_app_lock_config(self, config: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(config, dict):
            raise ValueError("Invalid app lock config payload.")
        clean: Dict[str, Any] = {
            "enabled": bool(config.get("enabled", False)),
            "updatedAt": int(config.get("updatedAt") or 0),
        }
        for str_key in (
            "salt",
            "passwordHash",
            "recoveryQuestion",
            "recoverySalt",
            "recoveryAnswerHash",
            "recoveryKeySalt",
            "recoveryKeyHash",
            "webauthnCredId",
        ):
            val = config.get(str_key)
            if val is not None and val != "":
                clean[str_key] = str(val)

        clean["webauthnCredentials"] = self._normalize_lock_creds(config.get("webauthnCredentials"))

        users_out: List[Dict[str, Any]] = []
        seen_ids = set()
        raw_users = config.get("users")
        if isinstance(raw_users, list):
            for u in raw_users:
                norm = self._normalize_lock_user(u)
                if norm and norm["userId"] not in seen_ids:
                    seen_ids.add(norm["userId"])
                    users_out.append(norm)
        clean["users"] = users_out

        with self._connect() as conn:
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('app_lock_config', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (json.dumps(clean),),
            )
        return self.get_app_lock_config()

    def list_accounts(self, ref_date: Optional[date] = None) -> List[Dict[str, Any]]:
        settings = self.get_settings()
        rate = settings["interest_rate"]
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM accounts ORDER BY next_due_date ASC, account_name ASC"
            ).fetchall()
            return [classify_account(dict(r), ref_date=ref_date, interest_rate=rate) for r in rows]

    def get_account(self, account_id: int, ref_date: Optional[date] = None) -> Optional[Dict[str, Any]]:
        settings = self.get_settings()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if not row:
                return None
            return classify_account(dict(row), ref_date=ref_date, interest_rate=settings["interest_rate"])

    def upsert_account(self, payload: Dict[str, Any], ref_date: Optional[date] = None, lot_id: Optional[int] = None) -> Dict[str, Any]:
        account_no = str(payload.get("account_no", "")).strip()
        account_name = str(payload.get("account_name", "")).strip()
        if not account_no or not account_name:
            raise ValueError("Both account_no and account_name are required.")

        denomination = parse_amount(payload.get("denomination", 0))
        months_paid = parse_months_paid(payload.get("months_paid", 0))
        opening_date = parse_date_flexible(payload.get("opening_date"))
        due_date = parse_date_flexible(payload.get("next_due_date"))
        cycle = infer_cycle(due_date, opening_date, payload.get("cycle"))
        if due_date is None:
            today = ref_date or date.today()
            due_date = cycle_due_date_for_month(today.year, today.month, cycle)

        now_iso = self._utc_now_iso()
        notes = str(payload.get("notes") or "").strip()

        with self._connect() as conn:
            existing = conn.execute("SELECT id FROM accounts WHERE account_no = ?", (account_no,)).fetchone()
            if existing:
                conn.execute(
                    """
                    UPDATE accounts
                    SET account_name = ?, denomination = ?, months_paid = ?, next_due_date = ?,
                        opening_date = ?, cycle = ?, notes = ?, lot_id = COALESCE(?, lot_id), updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        account_name,
                        denomination,
                        months_paid,
                        due_date.isoformat(),
                        opening_date.isoformat() if opening_date else None,
                        cycle,
                        notes,
                        lot_id,
                        now_iso,
                        existing["id"],
                    ),
                )
                acc_id = existing["id"]
            else:
                cur = conn.execute(
                    """
                    INSERT INTO accounts (
                        account_no, account_name, denomination, months_paid, next_due_date,
                        opening_date, cycle, last_payment_date, last_payment_timeliness,
                        notes, lot_id, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        account_no,
                        account_name,
                        denomination,
                        months_paid,
                        due_date.isoformat(),
                        opening_date.isoformat() if opening_date else None,
                        cycle,
                        payload.get("last_payment_date"),
                        payload.get("last_payment_timeliness"),
                        notes,
                        lot_id,
                        now_iso,
                        now_iso,
                    ),
                )
                acc_id = cur.lastrowid

        result = self.get_account(acc_id, ref_date=ref_date)
        assert result is not None
        return result

    def import_accounts(
        self,
        records: List[Dict[str, Any]],
        mode: str = "merge",
        label: str = "Master Schedule Import",
        ref_date: Optional[date] = None,
    ) -> Dict[str, Any]:
        if mode == "replace":
            with self._connect() as conn:
                conn.execute("DELETE FROM payments")
                conn.execute("DELETE FROM accounts")
                conn.execute("DELETE FROM upload_lots")

        with self._connect() as conn:
            prev_map = {
                r["account_no"]: dict(r)
                for r in conn.execute("SELECT * FROM accounts").fetchall()
            }
            now_iso = self._utc_now_iso()
            cur = conn.execute(
                """
                INSERT INTO upload_lots (lot_type, label, record_count, total_amount, summary, rollback_data, uploaded_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                ("master_import", label or "Master Schedule Import", 0, 0.0, "", "[]", now_iso),
            )
            lot_id = cur.lastrowid

        imported = 0
        total_amt = 0.0
        errors: List[str] = []
        rollback_items: List[Dict[str, Any]] = []

        for idx, rec in enumerate(records):
            try:
                acc_no = str(rec.get("account_no", "")).strip()
                prev = prev_map.get(acc_no)
                saved = self.upsert_account(rec, ref_date=ref_date, lot_id=lot_id)
                imported += 1
                total_amt += float(saved.get("denomination", 0) or 0)
                if prev:
                    rollback_items.append({"account_no": acc_no, "was_created": False, "prev": prev})
                else:
                    rollback_items.append({"account_no": acc_no, "was_created": True})
            except Exception as exc:
                errors.append(f"Row {idx + 1}: {exc}")

        with self._connect() as conn:
            if imported == 0:
                conn.execute("DELETE FROM upload_lots WHERE id = ?", (lot_id,))
                lot_id = None
            else:
                conn.execute(
                    "UPDATE upload_lots SET record_count = ?, total_amount = ?, summary = ?, rollback_data = ? WHERE id = ?",
                    (
                        imported,
                        round(total_amt, 2),
                        f"{imported} account(s) imported",
                        json.dumps(rollback_items),
                        lot_id,
                    ),
                )

        return {"imported": imported, "errors": errors, "lot_id": lot_id}

    def delete_account(self, account_id: int) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM accounts WHERE id = ?", (account_id,))
            return cur.rowcount > 0

    def record_payment(
        self,
        account_id: int,
        installments_count: int = 1,
        payment_date: Optional[date] = None,
        note: str = "",
        ref_date: Optional[date] = None,
        lot_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        pay_date = payment_date or date.today()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if not row:
                raise KeyError(f"Account {account_id} not found")

            updated, payment_rec = apply_payment(dict(row), installments_count=installments_count, payment_date=pay_date)
            now_iso = self._utc_now_iso()

            conn.execute(
                """
                UPDATE accounts
                SET months_paid = ?, next_due_date = ?, cycle = ?,
                    last_payment_date = ?, last_payment_timeliness = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    updated["months_paid"],
                    updated["next_due_date"],
                    updated["cycle"],
                    updated["last_payment_date"],
                    updated["last_payment_timeliness"],
                    now_iso,
                    account_id,
                ),
            )

            cur = conn.execute(
                """
                INSERT INTO payments (
                    account_id, account_no, account_name, denomination, installments_paid,
                    amount_paid, from_month, to_month, due_date_covered, new_next_due_date,
                    payment_date, timeliness, cycle, note, lot_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    account_id,
                    payment_rec["account_no"],
                    payment_rec["account_name"],
                    payment_rec["denomination"],
                    payment_rec["installments_paid"],
                    payment_rec["amount_paid"],
                    payment_rec["from_month"],
                    payment_rec["to_month"],
                    payment_rec["due_date_covered"],
                    payment_rec["new_next_due_date"],
                    payment_rec["payment_date"],
                    payment_rec["timeliness"],
                    payment_rec["cycle"],
                    note.strip(),
                    lot_id,
                    now_iso,
                ),
            )
            payment_rec["id"] = cur.lastrowid
            payment_rec["lot_id"] = lot_id

        account_view = self.get_account(account_id, ref_date=ref_date)
        return {"account": account_view, "payment": payment_rec}

    def list_payments(self, limit: int = 500) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM payments ORDER BY payment_date DESC, id DESC LIMIT ?",
                (limit,),
            ).fetchall()
            return [dict(r) for r in rows]

    def delete_payment(self, payment_id: int) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM payments WHERE id = ?", (payment_id,))
            return cur.rowcount > 0

    def apply_paid_updates(
        self,
        updates: List[Dict[str, Any]],
        create_missing: bool = False,
        skip_duplicates: bool = True,
        label: str = "Paid Update Lot",
        ref_date: Optional[date] = None,
    ) -> Dict[str, Any]:
        """Apply a batch of parsed Paid Installments Lot rows to existing accounts and record an upload lot."""
        today = ref_date or date.today()
        applied = 0
        total_amount_applied = 0.0
        skipped_duplicate = 0
        skipped_failed = 0
        skipped_missing = 0
        errors: List[str] = []
        rollback_items: List[Dict[str, Any]] = []

        with self._connect() as conn:
            existing_accounts = {
                r["account_no"]: dict(r)
                for r in conn.execute("SELECT * FROM accounts").fetchall()
            }
            existing_payments = conn.execute(
                "SELECT account_no, payment_date, amount_paid, note FROM payments"
            ).fetchall()
            now_iso = self._utc_now_iso()
            lot_cur = conn.execute(
                """
                INSERT INTO upload_lots (lot_type, label, record_count, total_amount, summary, rollback_data, uploaded_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                ("paid_update", label or "Paid Update Lot", 0, 0.0, "", "[]", now_iso),
            )
            lot_id = lot_cur.lastrowid

        seen_keys = {
            (r["account_no"], r["payment_date"], round(float(r["amount_paid"]), 2))
            for r in existing_payments
        }
        seen_aslaas = set()
        for r in existing_payments:
            note_txt = r["note"] or ""
            if "ASLAAS:" in note_txt:
                for part in note_txt.split("|"):
                    part = part.strip()
                    if part.startswith("ASLAAS:"):
                        code = part.split(":", 1)[1].strip()
                        if code:
                            seen_aslaas.add((r["account_no"], code))

        for idx, item in enumerate(updates):
            if item.get("is_success") is False:
                skipped_failed += 1
                continue

            acc_no = str(item.get("account_no", "")).strip()
            if not acc_no:
                continue

            pay_date = parse_date_flexible(item.get("payment_date")) or today
            count = max(1, int(item.get("installments_paid", 1) or 1))
            denom = parse_amount(item.get("denomination", 0))
            total_dep = parse_amount(item.get("total_deposit", 0))
            aslaas = str(item.get("aslaas_no") or "").strip()
            rebate = parse_amount(item.get("rebate", 0))
            default_fee = parse_amount(item.get("default_fee", 0))

            acc = existing_accounts.get(acc_no)
            was_created = False
            prev_snapshot = None
            if not acc:
                if not create_missing:
                    skipped_missing += 1
                    continue
                was_created = True
                cycle = infer_cycle(next_due_date=pay_date)
                due_for_new = cycle_due_date_for_month(pay_date.year, pay_date.month, cycle)
                acc = self.upsert_account(
                    {
                        "account_no": acc_no,
                        "account_name": item.get("account_name") or acc_no,
                        "denomination": denom or (total_dep / count if count else 0),
                        "months_paid": 0,
                        "next_due_date": due_for_new.isoformat(),
                        "cycle": cycle,
                    },
                    ref_date=ref_date,
                    lot_id=lot_id,
                )
                existing_accounts[acc_no] = acc
            else:
                prev_snapshot = {
                    "id": acc["id"],
                    "months_paid": acc["months_paid"],
                    "next_due_date": acc["next_due_date"],
                    "last_payment_date": acc.get("last_payment_date"),
                    "last_payment_timeliness": acc.get("last_payment_timeliness"),
                }

            expected_amt = round(parse_amount(acc.get("denomination", 0)) * count, 2)
            dup_key = (acc_no, pay_date.isoformat(), expected_amt)
            if skip_duplicates and (dup_key in seen_keys or (aslaas and (acc_no, aslaas) in seen_aslaas)):
                skipped_duplicate += 1
                continue

            note_parts = []
            if aslaas:
                note_parts.append(f"ASLAAS: {aslaas}")
            if rebate > 0:
                note_parts.append(f"Rebate: {rebate}")
            if default_fee > 0:
                note_parts.append(f"Default fee: {default_fee}")
            if not note_parts:
                note_parts.append("Paid lot upload")

            try:
                res = self.record_payment(
                    int(acc["id"]),
                    installments_count=count,
                    payment_date=pay_date,
                    note=" | ".join(note_parts),
                    ref_date=ref_date,
                    lot_id=lot_id,
                )
                applied += 1
                total_amount_applied += float(res["payment"]["amount_paid"] or 0)
                rollback_items.append({
                    "account_no": acc_no,
                    "was_created": was_created,
                    "prev": prev_snapshot,
                    "payment_id": res["payment"]["id"],
                })
                seen_keys.add(dup_key)
                if aslaas:
                    seen_aslaas.add((acc_no, aslaas))
            except Exception as exc:
                errors.append(f"Row {idx + 1} ({acc_no}): {exc}")

        with self._connect() as conn:
            if applied == 0:
                conn.execute("DELETE FROM upload_lots WHERE id = ?", (lot_id,))
                lot_id = None
            else:
                conn.execute(
                    "UPDATE upload_lots SET record_count = ?, total_amount = ?, summary = ?, rollback_data = ? WHERE id = ?",
                    (
                        applied,
                        round(total_amount_applied, 2),
                        f"{applied} payment(s) applied",
                        json.dumps(rollback_items),
                        lot_id,
                    ),
                )

        return {
            "applied": applied,
            "skipped_duplicate": skipped_duplicate,
            "skipped_failed": skipped_failed,
            "skipped_missing": skipped_missing,
            "errors": errors,
            "lot_id": lot_id,
        }

    def list_lots(self) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT id, lot_type, label, record_count, total_amount, summary, uploaded_at "
                "FROM upload_lots ORDER BY id DESC"
            ).fetchall()
            return [dict(r) for r in rows]

    def get_lot_details(self, lot_id: int, ref_date: Optional[date] = None) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            lot = conn.execute(
                "SELECT id, lot_type, label, record_count, total_amount, summary, rollback_data, uploaded_at "
                "FROM upload_lots WHERE id = ?",
                (lot_id,),
            ).fetchone()
            if not lot:
                return None
            lot_dict = dict(lot)
            if lot_dict["lot_type"] == "paid_update":
                items = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM payments WHERE lot_id = ? ORDER BY id ASC",
                        (lot_id,),
                    ).fetchall()
                ]
            else:
                items = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT * FROM accounts WHERE lot_id = ? ORDER BY account_name ASC",
                        (lot_id,),
                    ).fetchall()
                ]
            lot_dict.pop("rollback_data", None)
            lot_dict["items"] = items
            return lot_dict

    def _revert_single_payment_in_conn(self, conn: sqlite3.Connection, pay_row: sqlite3.Row) -> None:
        acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (pay_row["account_id"],)).fetchone()
        if acc:
            count = int(pay_row["installments_paid"] or 1)
            new_months = max(0, int(acc["months_paid"]) - count)
            curr_due = parse_date_flexible(acc["next_due_date"]) or date.today()
            reverted_due = advance_due_date(curr_due, -count, acc["cycle"])
            prev_pay = conn.execute(
                "SELECT payment_date, timeliness FROM payments WHERE account_id = ? AND id != ? ORDER BY id DESC LIMIT 1",
                (acc["id"], pay_row["id"]),
            ).fetchone()
            conn.execute(
                """
                UPDATE accounts
                SET months_paid = ?, next_due_date = ?, last_payment_date = ?,
                    last_payment_timeliness = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    new_months,
                    reverted_due.isoformat(),
                    prev_pay["payment_date"] if prev_pay else None,
                    prev_pay["timeliness"] if prev_pay else None,
                    self._utc_now_iso(),
                    acc["id"],
                ),
            )
        conn.execute("DELETE FROM payments WHERE id = ?", (pay_row["id"],))

    def revert_and_delete_payment(self, payment_id: int) -> bool:
        with self._connect() as conn:
            pay = conn.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone()
            if not pay:
                return False
            lot_id = pay["lot_id"]
            amt = float(pay["amount_paid"] or 0)
            self._revert_single_payment_in_conn(conn, pay)
            if lot_id:
                conn.execute(
                    """
                    UPDATE upload_lots
                    SET record_count = MAX(0, record_count - 1),
                        total_amount = MAX(0, ROUND(total_amount - ?, 2))
                    WHERE id = ?
                    """,
                    (amt, lot_id),
                )
            return True

    def update_payment(
        self,
        payment_id: int,
        installments_count: Optional[int] = None,
        payment_date: Optional[date] = None,
        note: Optional[str] = None,
        ref_date: Optional[date] = None,
    ) -> Dict[str, Any]:
        with self._connect() as conn:
            pay = conn.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone()
            if not pay:
                raise KeyError(f"Payment {payment_id} not found")
            acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (pay["account_id"],)).fetchone()
            if not acc:
                raise KeyError("Linked account not found")

            old_count = int(pay["installments_paid"] or 1)
            new_count = max(1, int(installments_count)) if installments_count is not None else old_count
            delta = new_count - old_count
            max_allowed = MAX_INSTALLMENTS_LOCAL = 60
            new_months = max(0, min(max_allowed, int(acc["months_paid"]) + delta))
            actual_delta = new_months - int(acc["months_paid"])
            new_count = old_count + actual_delta

            new_pay_date = payment_date.isoformat() if payment_date else pay["payment_date"]
            new_note = note.strip() if note is not None else (pay["note"] or "")
            denom = float(pay["denomination"] or acc["denomination"] or 0)
            old_amt = float(pay["amount_paid"] or 0)
            new_amt = round(denom * new_count, 2)

            curr_due = parse_date_flexible(acc["next_due_date"]) or date.today()
            new_due = advance_due_date(curr_due, actual_delta, acc["cycle"]) if actual_delta != 0 else curr_due
            new_to_month = int(pay["from_month"]) + new_count - 1

            due_cov = parse_date_flexible(pay["due_date_covered"]) or curr_due
            eff_cov = cycle_due_date_for_month(due_cov.year, due_cov.month, acc["cycle"])
            p_dt = parse_date_flexible(new_pay_date) or date.today()
            if p_dt > eff_cov:
                timeliness = "late"
            elif new_count > 1 or (eff_cov.year, eff_cov.month) > (p_dt.year, p_dt.month):
                timeliness = "advance"
            else:
                timeliness = "on_time"

            now_iso = self._utc_now_iso()
            conn.execute(
                """
                UPDATE accounts
                SET months_paid = ?, next_due_date = ?, last_payment_date = ?,
                    last_payment_timeliness = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_months, new_due.isoformat(), new_pay_date, timeliness, now_iso, acc["id"]),
            )
            conn.execute(
                """
                UPDATE payments
                SET installments_paid = ?, amount_paid = ?, to_month = ?,
                    new_next_due_date = ?, payment_date = ?, timeliness = ?, note = ?
                WHERE id = ?
                """,
                (new_count, new_amt, new_to_month, new_due.isoformat(), new_pay_date, timeliness, new_note, payment_id),
            )
            if pay["lot_id"]:
                conn.execute(
                    "UPDATE upload_lots SET total_amount = MAX(0, ROUND(total_amount + ?, 2)) WHERE id = ?",
                    (new_amt - old_amt, pay["lot_id"]),
                )
            updated_pay = dict(conn.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone())
        return {"payment": updated_pay, "account": self.get_account(int(acc["id"]), ref_date=ref_date)}

    def delete_lot(self, lot_id: int) -> Dict[str, Any]:
        """Delete an uploaded lot and roll back all account/payment changes made by that lot."""
        with self._connect() as conn:
            lot = conn.execute("SELECT * FROM upload_lots WHERE id = ?", (lot_id,)).fetchone()
            if not lot:
                raise KeyError(f"Upload lot {lot_id} not found")

            rollback_items = json.loads(lot["rollback_data"] or "[]")
            reverted = 0

            if lot["lot_type"] == "paid_update":
                lot_payments = conn.execute(
                    "SELECT * FROM payments WHERE lot_id = ? ORDER BY id DESC",
                    (lot_id,),
                ).fetchall()
                rb_by_pid = {item.get("payment_id"): item for item in rollback_items if isinstance(item, dict)}

                for pay in lot_payments:
                    rb = rb_by_pid.get(pay["id"])
                    later_pay = conn.execute(
                        "SELECT id FROM payments WHERE account_id = ? AND id > ? LIMIT 1",
                        (pay["account_id"], pay["id"]),
                    ).fetchone()
                    if rb and rb.get("was_created") and not later_pay:
                        conn.execute("DELETE FROM accounts WHERE id = ?", (pay["account_id"],))
                    elif rb and rb.get("prev") and not later_pay:
                        prev = rb["prev"]
                        conn.execute(
                            """
                            UPDATE accounts
                            SET months_paid = ?, next_due_date = ?, last_payment_date = ?,
                                last_payment_timeliness = ?, updated_at = ?
                            WHERE id = ?
                            """,
                            (
                                prev["months_paid"],
                                prev["next_due_date"],
                                prev.get("last_payment_date"),
                                prev.get("last_payment_timeliness"),
                                self._utc_now_iso(),
                                prev["id"],
                            ),
                        )
                        conn.execute("DELETE FROM payments WHERE id = ?", (pay["id"],))
                    else:
                        self._revert_single_payment_in_conn(conn, pay)
                    reverted += 1
            else:
                # master_import rollback
                for item in rollback_items:
                    acc_no = item.get("account_no")
                    if not acc_no:
                        continue
                    if item.get("was_created"):
                        conn.execute("DELETE FROM accounts WHERE account_no = ?", (acc_no,))
                        reverted += 1
                    elif item.get("prev"):
                        prev = item["prev"]
                        conn.execute(
                            """
                            UPDATE accounts
                            SET account_name = ?, denomination = ?, months_paid = ?, next_due_date = ?,
                                opening_date = ?, cycle = ?, notes = ?, lot_id = ?, updated_at = ?
                            WHERE account_no = ?
                            """,
                            (
                                prev["account_name"],
                                prev["denomination"],
                                prev["months_paid"],
                                prev["next_due_date"],
                                prev.get("opening_date"),
                                prev["cycle"],
                                prev.get("notes", ""),
                                prev.get("lot_id"),
                                self._utc_now_iso(),
                                acc_no,
                            ),
                        )
                        reverted += 1

            conn.execute("DELETE FROM upload_lots WHERE id = ?", (lot_id,))
            return {"deleted": True, "reverted": reverted, "lot_type": lot["lot_type"]}
