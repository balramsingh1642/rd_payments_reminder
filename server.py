"""Lightweight Python HTTP + SQLite REST API server for RD Installment Tracker."""

from __future__ import annotations

import argparse
import base64
import hmac
import json
import mimetypes
import os
import socket
import sys
from datetime import date
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, Optional
from urllib.parse import parse_qs, urlparse

from backend.db import Database
from backend.pdf_extractor import (
    parse_paid_updates_from_pdf,
    parse_paid_updates_from_text,
    parse_rd_records_from_pdf,
    parse_rd_records_from_text,
)
from backend.rd_rules import parse_date_flexible

PUBLIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "public")


class RDTrackerHandler(BaseHTTPRequestHandler):
    db: Database = None  # type: ignore
    auth_token: Optional[str] = None

    def log_message(self, format: str, *args: Any) -> None:
        # Clean concise server logging
        sys.stderr.write(f"[RD-Tracker] {self.address_string()} - {format % args}\n")

    def _send_privacy_headers(self) -> None:
        self.send_header("X-Robots-Tag", "noindex, nofollow, noarchive")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")

    def _check_auth(self) -> bool:
        expected = self.auth_token
        if not expected:
            return True
        auth_header = self.headers.get("Authorization", "")
        if auth_header.startswith("Basic "):
            provided = auth_header[6:].strip()
            if hmac.compare_digest(provided, expected):
                return True
        body = b"Authentication required."
        self.send_response(HTTPStatus.UNAUTHORIZED)
        self.send_header("WWW-Authenticate", 'Basic realm="RD Ledger Private", charset="UTF-8"')
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._send_privacy_headers()
        self.end_headers()
        self.wfile.write(body)
        return False

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._send_privacy_headers()
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _get_ref_date(self, query: Dict[str, list[str]]) -> Optional[date]:
        vals = query.get("ref_date")
        if vals and vals[0]:
            return parse_date_flexible(vals[0])
        return None

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path == "/robots.txt":
            robots = b"User-agent: *\nDisallow: /\n"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(robots)))
            self._send_privacy_headers()
            self.end_headers()
            self.wfile.write(robots)
            return

        if not self._check_auth():
            return

        if path == "/api/health":
            self._send_json(HTTPStatus.OK, {"ok": True, "backend": "sqlite"})
            return

        if path == "/api/settings":
            self._send_json(HTTPStatus.OK, self.db.get_settings())
            return

        if path == "/api/app-lock":
            self._send_json(HTTPStatus.OK, {"lock_config": self.db.get_app_lock_config()})
            return

        if path == "/api/accounts":
            ref_date = self._get_ref_date(query)
            accounts = self.db.list_accounts(ref_date=ref_date)
            self._send_json(HTTPStatus.OK, {"accounts": accounts, "settings": self.db.get_settings()})
            return

        if path == "/api/payments":
            limit = int(query.get("limit", ["500"])[0])
            payments = self.db.list_payments(limit=limit)
            self._send_json(HTTPStatus.OK, {"payments": payments})
            return

        if path == "/api/lots":
            lots = self.db.list_lots()
            self._send_json(HTTPStatus.OK, {"lots": lots})
            return

        if path == "/api/fd":
            ref_date = self._get_ref_date(query)
            fds = self.db.list_fd_accounts(ref_date=ref_date)
            self._send_json(HTTPStatus.OK, {"fd_accounts": fds})
            return

        if path.startswith("/api/lots/"):
            parts = path.strip("/").split("/")
            if len(parts) == 3 and parts[2].isdigit():
                lot = self.db.get_lot_details(int(parts[2]), ref_date=self._get_ref_date(query))
                if not lot:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "Upload lot not found"})
                else:
                    self._send_json(HTTPStatus.OK, {"lot": lot})
                return

        if path.startswith("/api/"):
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "API endpoint not found"})
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        if not self._check_auth():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        ref_date = self._get_ref_date(query)

        try:
            if path == "/api/accounts":
                data = self._read_json_body()
                acc = self.db.upsert_account(data, ref_date=ref_date)
                self._send_json(HTTPStatus.CREATED, {"account": acc})
                return

            if path == "/api/accounts/import":
                data = self._read_json_body()
                records = data.get("records", [])
                mode = data.get("mode", "merge")
                label = str(data.get("label") or "Master Schedule Import")
                res = self.db.import_accounts(records, mode=mode, label=label, ref_date=ref_date)
                self._send_json(
                    HTTPStatus.OK,
                    {
                        **res,
                        "accounts": self.db.list_accounts(ref_date=ref_date),
                        "lots": self.db.list_lots(),
                    },
                )
                return

            if path == "/api/accounts/bulk-pay":
                data = self._read_json_body()
                ids = data.get("account_ids", [])
                count = int(data.get("installments_count", 1))
                pay_date = parse_date_flexible(data.get("payment_date")) or date.today()
                note = str(data.get("note", ""))
                results = []
                errors = []
                for acc_id in ids:
                    try:
                        res = self.db.record_payment(
                            int(acc_id),
                            installments_count=count,
                            payment_date=pay_date,
                            note=note,
                            ref_date=ref_date,
                        )
                        results.append(res)
                    except Exception as exc:
                        errors.append({"account_id": acc_id, "error": str(exc)})
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "processed": len(results),
                        "errors": errors,
                        "accounts": self.db.list_accounts(ref_date=ref_date),
                        "payments": self.db.list_payments(),
                    },
                )
                return

            if path.startswith("/api/accounts/") and path.endswith("/pay"):
                parts = path.strip("/").split("/")
                if len(parts) == 4 and parts[2].isdigit():
                    acc_id = int(parts[2])
                    data = self._read_json_body()
                    count = int(data.get("installments_count", 1))
                    pay_date = parse_date_flexible(data.get("payment_date")) or date.today()
                    note = str(data.get("note", ""))
                    res = self.db.record_payment(
                        acc_id,
                        installments_count=count,
                        payment_date=pay_date,
                        note=note,
                        ref_date=ref_date,
                    )
                    self._send_json(HTTPStatus.OK, res)
                    return

            if path == "/api/parse-pdf":
                content_type = self.headers.get("Content-Type", "")
                if "application/json" in content_type:
                    data = self._read_json_body()
                    b64 = data.get("pdf_base64", "")
                    if "," in b64:
                        b64 = b64.split(",", 1)[1]
                    pdf_bytes = base64.b64decode(b64)
                else:
                    length = int(self.headers.get("Content-Length", "0") or 0)
                    pdf_bytes = self.rfile.read(length)
                parsed_res = parse_rd_records_from_pdf(pdf_bytes)
                self._send_json(HTTPStatus.OK, parsed_res)
                return

            if path == "/api/parse-text":
                data = self._read_json_body()
                text = str(data.get("text", ""))
                parsed_res = parse_rd_records_from_text(text)
                self._send_json(HTTPStatus.OK, parsed_res)
                return

            if path == "/api/parse-paid-pdf":
                content_type = self.headers.get("Content-Type", "")
                if "application/json" in content_type:
                    data = self._read_json_body()
                    b64 = data.get("pdf_base64", "")
                    if "," in b64:
                        b64 = b64.split(",", 1)[1]
                    pdf_bytes = base64.b64decode(b64)
                else:
                    length = int(self.headers.get("Content-Length", "0") or 0)
                    pdf_bytes = self.rfile.read(length)
                parsed_res = parse_paid_updates_from_pdf(pdf_bytes)
                self._send_json(HTTPStatus.OK, parsed_res)
                return

            if path == "/api/parse-paid-text":
                data = self._read_json_body()
                text = str(data.get("text", ""))
                parsed_res = parse_paid_updates_from_text(text)
                self._send_json(HTTPStatus.OK, parsed_res)
                return

            if path == "/api/payments/bulk-import":
                data = self._read_json_body()
                updates = data.get("updates", [])
                create_missing = bool(data.get("create_missing", False))
                skip_duplicates = bool(data.get("skip_duplicates", True))
                label = str(data.get("label") or "Paid Update Lot")
                res = self.db.apply_paid_updates(
                    updates,
                    create_missing=create_missing,
                    skip_duplicates=skip_duplicates,
                    label=label,
                    ref_date=ref_date,
                )
                self._send_json(
                    HTTPStatus.OK,
                    {
                        **res,
                        "accounts": self.db.list_accounts(ref_date=ref_date),
                        "payments": self.db.list_payments(),
                        "lots": self.db.list_lots(),
                    },
                )
                return

            if path.startswith("/api/payments/"):
                parts = path.strip("/").split("/")
                if len(parts) == 3 and parts[2].isdigit():
                    pay_id = int(parts[2])
                    data = self._read_json_body()
                    count = int(data["installments_count"]) if "installments_count" in data else None
                    pay_date = parse_date_flexible(data.get("payment_date")) if "payment_date" in data else None
                    note = data.get("note")
                    res = self.db.update_payment(
                        pay_id,
                        installments_count=count,
                        payment_date=pay_date,
                        note=note,
                        ref_date=ref_date,
                    )
                    self._send_json(HTTPStatus.OK, res)
                    return

            if path == "/api/settings":
                data = self._read_json_body()
                updated = self.db.update_settings(interest_rate=data.get("interest_rate"))
                self._send_json(HTTPStatus.OK, updated)
                return

            if path == "/api/app-lock":
                data = self._read_json_body()
                payload = data.get("lock_config", data)
                if isinstance(payload, dict) and isinstance(payload.get("auditLog"), list):
                    client_ip = (
                        self.headers.get("CF-Connecting-IP")
                        or (self.headers.get("X-Forwarded-For", "").split(",")[0].strip())
                        or self.address_string()
                    )
                    for ev in payload["auditLog"]:
                        if isinstance(ev, dict) and not ev.get("ip"):
                            ev["ip"] = client_ip
                saved = self.db.save_app_lock_config(payload)
                self._send_json(HTTPStatus.OK, {"lock_config": saved})
                return

            if path == "/api/fd":
                data = self._read_json_body()
                fd = self.db.upsert_fd_account(data, ref_date=ref_date)
                self._send_json(HTTPStatus.CREATED, {"fd_account": fd})
                return

            if path == "/api/fd/import":
                data = self._read_json_body()
                records = data.get("records", [])
                mode = data.get("mode", "merge")
                res = self.db.import_fd_accounts(records, mode=mode, ref_date=ref_date)
                self._send_json(
                    HTTPStatus.OK,
                    {**res, "fd_accounts": self.db.list_fd_accounts(ref_date=ref_date)},
                )
                return

            if path.startswith("/api/fd/") and path.endswith("/renew"):
                parts = path.strip("/").split("/")
                if len(parts) == 4 and parts[2].isdigit():
                    fd_id = int(parts[2])
                    data = self._read_json_body()
                    start_dt = parse_date_flexible(data.get("start_date")) if data.get("start_date") else None
                    tenure = int(data["tenure_months"]) if data.get("tenure_months") else None
                    rate = float(data["interest_rate"]) if data.get("interest_rate") is not None else None
                    inc_int = bool(data.get("include_interest", True))
                    fd = self.db.renew_fd_account(
                        fd_id,
                        new_start_date=start_dt,
                        tenure_months=tenure,
                        interest_rate=rate,
                        include_interest=inc_int,
                        ref_date=ref_date,
                    )
                    self._send_json(HTTPStatus.OK, {"fd_account": fd})
                    return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "API endpoint not found"})
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except Exception as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})

    def do_DELETE(self) -> None:
        if not self._check_auth():
            return
        parsed = urlparse(self.path)
        path = parsed.path

        if path.startswith("/api/accounts/"):
            parts = path.strip("/").split("/")
            if len(parts) == 3 and parts[2].isdigit():
                deleted = self.db.delete_account(int(parts[2]))
                if deleted:
                    self._send_json(HTTPStatus.OK, {"deleted": True})
                else:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "Account not found"})
                return

        if path.startswith("/api/payments/"):
            parts = path.strip("/").split("/")
            if len(parts) == 3 and parts[2].isdigit():
                deleted = self.db.revert_and_delete_payment(int(parts[2]))
                if deleted:
                    self._send_json(HTTPStatus.OK, {"deleted": True})
                else:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "Payment not found"})
                return

        if path.startswith("/api/lots/"):
            parts = path.strip("/").split("/")
            if len(parts) == 3 and parts[2].isdigit():
                try:
                    res = self.db.delete_lot(int(parts[2]))
                    self._send_json(HTTPStatus.OK, res)
                except KeyError as exc:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
                return

        if path.startswith("/api/fd/"):
            parts = path.strip("/").split("/")
            if len(parts) == 3 and parts[2].isdigit():
                deleted = self.db.delete_fd_account(int(parts[2]))
                if deleted:
                    self._send_json(HTTPStatus.OK, {"deleted": True})
                else:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "FD account not found"})
                return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found"})

    def _serve_static(self, req_path: str) -> None:
        rel_path = req_path.lstrip("/") or "index.html"
        safe_path = os.path.normpath(os.path.join(PUBLIC_DIR, rel_path))
        if not safe_path.startswith(PUBLIC_DIR):
            self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
            return
        if os.path.splitext(safe_path)[1].lower() in (".db", ".sqlite", ".sqlite3", ".env", ".log", ".py", ".pyc"):
            self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
            return
        if os.path.isdir(safe_path):
            safe_path = os.path.join(safe_path, "index.html")
        if not os.path.isfile(safe_path):
            # SPA fallback
            safe_path = os.path.join(PUBLIC_DIR, "index.html")
            if not os.path.isfile(safe_path):
                self.send_error(HTTPStatus.NOT_FOUND, "Not found")
                return

        ctype, _ = mimetypes.guess_type(safe_path)
        ctype = ctype or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype = f"{ctype}; charset=utf-8"

        with open(safe_path, "rb") as f:
            content = f.read()

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(content)))
        self._send_privacy_headers()
        self.end_headers()
        self.wfile.write(content)


def _detect_lan_ip() -> Optional[str]:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("8.8.8.8", 80))
            ip = sock.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except OSError:
        pass
    return None


def create_server(
    host: str = "127.0.0.1",
    port: int = 8080,
    db_path: Optional[str] = None,
    auth_credentials: Optional[str] = None,
) -> ThreadingHTTPServer:
    db = Database(db_path=db_path) if db_path else Database()
    token: Optional[str] = None
    if auth_credentials:
        if ":" not in auth_credentials:
            raise ValueError("auth_credentials must be in 'username:password' format.")
        token = base64.b64encode(auth_credentials.encode("utf-8")).decode("ascii")

    class BoundHandler(RDTrackerHandler):
        pass

    BoundHandler.db = db
    BoundHandler.auth_token = token
    return ThreadingHTTPServer((host, port), BoundHandler)


def main() -> None:
    parser = argparse.ArgumentParser(description="RD Installment Tracker Server")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"), help="Bind host (use 0.0.0.0 for LAN/mobile)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")), help="Bind port (default 8080)")
    parser.add_argument("--auth", default=os.environ.get("RD_AUTH", ""), help="Optional private Basic Auth as username:password")
    parser.add_argument("--db", default=os.environ.get("RD_DB_PATH", ""), help="Custom path to rd_tracker.db (can be outside repo)")
    args = parser.parse_args()

    auth_creds = args.auth.strip() or None
    db_path = args.db.strip() or None
    server = create_server(host=args.host, port=args.port, db_path=db_path, auth_credentials=auth_creds)
    print(f"RD Installment Tracker running at http://localhost:{args.port} (bind {args.host}:{args.port})")
    if args.host == "0.0.0.0":
        lan_ip = _detect_lan_ip()
        if lan_ip:
            print(f"Mobile / LAN access URL: http://{lan_ip}:{args.port}")
    if auth_creds:
        print("Private Basic Auth protection: ENABLED")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server.")
        server.server_close()


if __name__ == "__main__":
    main()
