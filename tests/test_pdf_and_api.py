"""Integration tests for PDF extraction (FlateDecode + plain) and SQLite REST API."""

import base64
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import zlib

from backend.pdf_extractor import (
    parse_paid_updates_from_pdf,
    parse_paid_updates_from_text,
    parse_rd_records_from_pdf,
    parse_rd_records_from_text,
)
from server import create_server


def build_positioned_test_pdf(spans):
    """Build a FlateDecode PDF from explicit (x, y, text) spans."""
    lines = ["BT", "/F1 9 Tf"]
    for x, y, text in spans:
        esc = str(text).replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        lines.append(f"1 0 0 1 {x} {y} Tm ({esc}) Tj")
    lines.append("ET")
    stream_raw = "\n".join(lines).encode("latin-1")
    compressed = zlib.compress(stream_raw)

    objs = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
        (
            f"4 0 obj\n<< /Length {len(compressed)} /Filter /FlateDecode >>\nstream\n".encode("latin-1")
            + compressed
            + b"\nendstream\nendobj\n"
        ),
        b"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ]

    pdf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(len(pdf))
        pdf.extend(obj)
    xref_pos = len(pdf)
    pdf.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("latin-1"))
    for off in offsets[1:]:
        pdf.extend(f"{off:010d} 00000 n \n".encode("latin-1"))
    pdf.extend(
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("latin-1")
    )
    return bytes(pdf)


def build_compressed_test_pdf(rows):
    """Build a valid multi-column FlateDecode PDF containing RD tabular data."""
    col_x = [28, 125, 255, 345, 425, 495, 560]
    lines = ["BT", "/F1 9 Tf"]
    y = 760
    for row in rows:
        for idx, cell in enumerate(row):
            x_pos = col_x[idx] if idx < len(col_x) else 36 + idx * 70
            esc = str(cell).replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            lines.append(f"1 0 0 1 {x_pos} {y} Tm ({esc}) Tj")
        y -= 18
    lines.append("ET")
    stream_raw = "\n".join(lines).encode("latin-1")
    compressed = zlib.compress(stream_raw)

    objs = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
        (
            f"4 0 obj\n<< /Length {len(compressed)} /Filter /FlateDecode >>\nstream\n".encode("latin-1")
            + compressed
            + b"\nendstream\nendobj\n"
        ),
        b"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ]

    pdf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(len(pdf))
        pdf.extend(obj)
    xref_pos = len(pdf)
    pdf.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("latin-1"))
    for off in offsets[1:]:
        pdf.extend(f"{off:010d} 00000 n \n".encode("latin-1"))
    pdf.extend(
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("latin-1")
    )
    return bytes(pdf)


class TestPdfAndApi(unittest.TestCase):
    def test_compressed_pdf_extraction(self):
        rows = [
            ["Account No", "Account Name", "Denomination", "Month Paid Upto", "Next RD Installment Due Date"],
            ["020045123456", "Ramesh Kumar Sharma", "1,000.00", "18", "15-12-2026"],
            ["020045129821", "Priya Verma", "2500", "24/60", "31/12/2026"],
            ["020045134019", "Amitabh Patel", "1500", "11", "15-Nov-2026"],
        ]
        pdf_bytes = build_compressed_test_pdf(rows)
        res = parse_rd_records_from_pdf(pdf_bytes)
        self.assertEqual(len(res["records"]), 3)
        self.assertEqual(res["records"][0]["account_no"], "020045123456")
        self.assertEqual(res["records"][0]["account_name"], "Ramesh Kumar Sharma")
        self.assertEqual(res["records"][0]["denomination"], 1000.0)
        self.assertEqual(res["records"][0]["months_paid"], 18)
        self.assertEqual(res["records"][0]["next_due_date"], "2026-12-15")
        self.assertEqual(res["records"][0]["cycle"], "01-15")

        self.assertEqual(res["records"][1]["cycle"], "16-END")
        self.assertEqual(res["records"][2]["next_due_date"], "2026-11-15")

    def test_tricky_pdf_formats_and_multiline_fallback(self):
        # Rows with S.No, currency tokens, "18 Months", dot-dates, space dates, and trailing remarks
        rows = [
            ["S.No", "Account No", "Account Name", "Denomination", "Month Paid Upto", "Next RD Due Date", "Remark"],
            ["1", "020045123456", "Ramesh Kumar", "Rs. 1,000.00", "18 Months", "15.12.2026", "Active"],
            ["2", "020045129821", "Priya Verma", "INR 2500 /-", "24 / 60", "31 Dec 2026", "Active"],
        ]
        pdf_bytes = build_compressed_test_pdf(rows)
        res = parse_rd_records_from_pdf(pdf_bytes)
        self.assertEqual(len(res["records"]), 2)
        self.assertEqual(res["records"][0]["denomination"], 1000.0)
        self.assertEqual(res["records"][0]["months_paid"], 18)
        self.assertEqual(res["records"][0]["next_due_date"], "2026-12-15")
        self.assertEqual(res["records"][1]["denomination"], 2500.0)
        self.assertEqual(res["records"][1]["months_paid"], 24)
        self.assertEqual(res["records"][1]["next_due_date"], "2026-12-31")

        # Cell-per-line / wrapped text fallback
        cell_per_line = "\n".join([
            "Account No",
            "Account Name",
            "Denomination",
            "Month Paid Upto",
            "Next RD Installment Due Date",
            "020045147704",
            "Sunita Devi",
            "2000",
            "32",
            "15-01-2027",
        ])
        text_res = parse_rd_records_from_text(cell_per_line)
        self.assertEqual(len(text_res["records"]), 1)
        self.assertEqual(text_res["records"][0]["account_no"], "020045147704")
        self.assertEqual(text_res["records"][0]["account_name"], "Sunita Devi")

    def test_dop_agent_portal_cr_format_pdf(self):
        """Reproduces India Post DOP Agent Login PDF layout with 'Cr.' suffix and page headers/footers."""
        rows = [
            ["Account Id(s):"],
            ["Deposit Accounts List"],
            ["Select", "Account No", "Account Name", "Denomination", "Month Paid Upto", "Next RD Installment Due Date"],
            ["1", "020020115272", "V VIVEK MISHRA", "500.00 Cr.", "60", "20-Sep-2026"],
            ["2", "020029562389", "VEER SINGH RANA", "1,000.00 Cr.", "59", "22-Dec-2026"],
            ["5", "020035735247", "RABIYA", "500.00 Cr.", "53", "23-Aug-2026"],
            ["4", "020033526639", "RAM PRAKASH PANDEY", "1,000.00 Cr.", "58", "03-Jan-2027"],
            ["11", "020038524998", "JYOTI DWIVEDI", "1,000.00 Cr.", "56", "22-Dec-2026"],
            ["12", "020038525790", "JYOTI DWIVEDI", "1,000.00 Cr.", "56", "22-Dec-2026"],
            ["https://dopagent.indiapost.gov.in/corp/Finacle;jsessionid=00001HoTSGzVy3zvxnNe6znoYya:1a35u848h", "1/11"],
            ["11/12/2026, 00:30", "Department of Post Agent Login : Deposit Accounts"],
            ["14", "020039350032", "SARASWATI DEVI", "500.00 Cr.", "56", "05-Jan-2027"],
        ]
        pdf_bytes = build_compressed_test_pdf(rows)
        res = parse_rd_records_from_pdf(pdf_bytes)
        self.assertEqual(len(res["records"]), 7)
        self.assertEqual(res["records"][0]["account_no"], "020020115272")
        self.assertEqual(res["records"][0]["denomination"], 500.0)
        self.assertEqual(res["records"][0]["months_paid"], 60)
        self.assertEqual(res["records"][1]["denomination"], 1000.0)
        self.assertEqual(res["records"][2]["account_name"], "RABIYA")
        self.assertEqual(res["records"][6]["account_no"], "020039350032")

    def test_csv_sample_parsing(self):
        csv_path = os.path.join(os.path.dirname(__file__), "sample_rd_data.csv")
        with open(csv_path, "r", encoding="utf-8") as f:
            res = parse_rd_records_from_text(f.read())
        self.assertEqual(len(res["records"]), 6)

    def test_sqlite_rest_api_end_to_end(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "test.db")
            server = create_server(host="127.0.0.1", port=0, db_path=db_path)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()

            try:
                base = f"http://127.0.0.1:{port}"
                # Health
                with urllib.request.urlopen(f"{base}/api/health") as r:
                    self.assertTrue(json.loads(r.read())["ok"])

                # Parse PDF endpoint
                rows = [
                    ["Account No", "Account Name", "Denomination", "Month Paid Upto", "Next RD Installment Due Date"],
                    ["020045123456", "Ramesh Kumar", "1000", "18", "15-12-2026"],
                    ["020045129821", "Priya Verma", "2500", "24", "31-12-2026"],
                ]
                pdf_bytes = build_compressed_test_pdf(rows)
                req = urllib.request.Request(
                    f"{base}/api/parse-pdf",
                    data=pdf_bytes,
                    headers={"Content-Type": "application/pdf"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    parsed = json.loads(r.read())
                    self.assertEqual(len(parsed["records"]), 2)

                # Import parsed accounts
                req = urllib.request.Request(
                    f"{base}/api/accounts/import?ref_date=2026-12-11",
                    data=json.dumps({"records": parsed["records"], "mode": "merge"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    imp = json.loads(r.read())
                    self.assertEqual(imp["imported"], 2)
                    self.assertEqual(len(imp["accounts"]), 2)
                    acc_id = imp["accounts"][0]["id"]

                # Record payment for first account
                req = urllib.request.Request(
                    f"{base}/api/accounts/{acc_id}/pay?ref_date=2026-12-11",
                    data=json.dumps({"installments_count": 1, "payment_date": "2026-12-11"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    pay_res = json.loads(r.read())
                    self.assertEqual(pay_res["account"]["months_paid"], 19)
                    self.assertEqual(pay_res["account"]["status"], "paid_on_time")
                    self.assertEqual(pay_res["payment"]["amount_paid"], 1000.0)
                    self.assertEqual(pay_res["payment"]["timeliness"], "on_time")

                # Verify payments ledger
                with urllib.request.urlopen(f"{base}/api/payments") as r:
                    pays = json.loads(r.read())["payments"]
                    self.assertEqual(len(pays), 1)
                    self.assertEqual(pays[0]["account_name"], "Ramesh Kumar")

                # Serve index.html
                with urllib.request.urlopen(f"{base}/") as r:
                    html = r.read().decode("utf-8")
                    self.assertIn("RD Ledger", html)
            finally:
                server.shutdown()
                server.server_close()

    def test_paid_lot_wrapped_pdf_and_bulk_update_api(self):
        # Reproduce exact wrapped layout from DOP Paid Installments screenshot
        spans = [
            # Multi-line wrapped header
            (10, 560, "No"),
            (45, 565, "RD Account"), (45, 553, "Number"),
            (115, 565, "Account"), (115, 553, "Name"),
            (185, 565, "RD"), (185, 553, "Denomination"),
            (255, 565, "RD Total"), (255, 553, "Deposit Amount"),
            (335, 565, "No of"), (335, 553, "Installments"),
            (395, 560, "Rebate"),
            (440, 565, "Default"), (440, 553, "fee"),
            (555, 565, "ASLAAS"), (555, 553, "Number"),
            (620, 560, "Status"),
            (675, 565, "Last Created"), (675, 553, "Date & Time"),

            # Row 1: SHIVA KANT (wrapped account no, ASLAAS, date)
            (10, 520, "64550"),
            (45, 525, "0200296130"), (45, 513, "09"),
            (115, 520, "SHIVA KANT"),
            (185, 520, "2,000.00 Cr."),
            (255, 520, "2,000.00 Cr."),
            (335, 520, "1"),
            (395, 520, "0.00"),
            (440, 520, "0.00"),
            (555, 525, "ITQ00718"), (555, 513, "7"),
            (620, 520, "Success"),
            (675, 528, "11-Dec-"), (675, 517, "2026"), (675, 506, "12:30:34 AM"),

            # Row 2: SAHADAT HUSAIN (wrapped name + wrapped account no + ASLAAS + date)
            (10, 470, "64550"),
            (45, 475, "0200529576"), (45, 463, "77"),
            (115, 475, "SAHADAT"), (115, 463, "HUSAIN"),
            (185, 470, "1,000.00 Cr."),
            (255, 470, "1,000.00 Cr."),
            (335, 470, "1"),
            (395, 470, "0.00"),
            (440, 470, "0.00"),
            (555, 475, "IWU00062"), (555, 463, "7"),
            (620, 470, "Success"),
            (675, 478, "11-Dec-"), (675, 467, "2026"), (675, 456, "12:30:34 AM"),
        ]
        pdf_bytes = build_positioned_test_pdf(spans)
        parsed = parse_paid_updates_from_pdf(pdf_bytes)
        self.assertEqual(len(parsed["updates"]), 2)
        self.assertEqual(parsed["updates"][0]["account_no"], "020029613009")
        self.assertEqual(parsed["updates"][0]["account_name"], "SHIVA KANT")
        self.assertEqual(parsed["updates"][0]["denomination"], 2000.0)
        self.assertEqual(parsed["updates"][0]["installments_paid"], 1)
        self.assertEqual(parsed["updates"][0]["aslaas_no"], "ITQ007187")
        self.assertEqual(parsed["updates"][0]["payment_date"], "2026-12-11")
        self.assertEqual(parsed["updates"][1]["account_no"], "020052957677")
        self.assertEqual(parsed["updates"][1]["account_name"], "SAHADAT HUSAIN")

        # End-to-end DB + API bulk paid update + duplicate protection
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "paid_test.db")
            server = create_server(host="127.0.0.1", port=0, db_path=db_path)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                base = f"http://127.0.0.1:{port}"
                # Seed SHIVA KANT at 59/60 due 22-Dec-2026
                req = urllib.request.Request(
                    f"{base}/api/accounts?ref_date=2026-12-11",
                    data=json.dumps({
                        "account_no": "020029613009",
                        "account_name": "SHIVA KANT",
                        "denomination": 2000,
                        "months_paid": 59,
                        "next_due_date": "2026-12-22",
                    }).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    self.assertEqual(json.loads(r.read())["account"]["status"], "pending")

                # Parse via /api/parse-paid-pdf
                req = urllib.request.Request(
                    f"{base}/api/parse-paid-pdf",
                    data=pdf_bytes,
                    headers={"Content-Type": "application/pdf"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    api_parsed = json.loads(r.read())
                    self.assertEqual(len(api_parsed["updates"]), 2)

                # Apply updates (skip missing SAHADAT HUSAIN, update SHIVA KANT 59 -> 60/60)
                req = urllib.request.Request(
                    f"{base}/api/payments/bulk-import?ref_date=2026-12-11",
                    data=json.dumps({
                        "updates": api_parsed["updates"],
                        "create_missing": False,
                        "skip_duplicates": True,
                    }).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    res = json.loads(r.read())
                    self.assertEqual(res["applied"], 1)
                    self.assertEqual(res["skipped_missing"], 1)
                    self.assertEqual(res["accounts"][0]["months_paid"], 60)
                    self.assertEqual(res["accounts"][0]["status"], "matured")
                    self.assertIn("ITQ007187", res["payments"][0]["note"])

                # Re-applying same file skips duplicate
                req = urllib.request.Request(
                    f"{base}/api/payments/bulk-import?ref_date=2026-12-11",
                    data=json.dumps({
                        "updates": api_parsed["updates"],
                        "create_missing": False,
                        "skip_duplicates": True,
                    }).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    dup_res = json.loads(r.read())
                    self.assertEqual(dup_res["applied"], 0)
                    self.assertEqual(dup_res["skipped_duplicate"], 1)

                # Verify upload lot history & inspection
                with urllib.request.urlopen(f"{base}/api/lots") as r:
                    lots = json.loads(r.read())["lots"]
                    self.assertEqual(len(lots), 1)
                    lot_id = lots[0]["id"]
                    self.assertEqual(lots[0]["lot_type"], "paid_update")
                    self.assertEqual(lots[0]["record_count"], 1)
                    self.assertTrue(lots[0]["uploaded_at"].endswith("Z"))

                with urllib.request.urlopen(f"{base}/api/lots/{lot_id}") as r:
                    lot_detail = json.loads(r.read())["lot"]
                    self.assertEqual(len(lot_detail["items"]), 1)
                    pay_id = lot_detail["items"][0]["id"]

                # Update payment note via /api/payments/<id>
                req = urllib.request.Request(
                    f"{base}/api/payments/{pay_id}",
                    data=json.dumps({"note": "ASLAAS: ITQ007187-FIXED"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    upd_pay = json.loads(r.read())
                    self.assertEqual(upd_pay["payment"]["note"], "ASLAAS: ITQ007187-FIXED")

                # Delete & revert the entire lot -> SHIVA KANT reverts from 60 back to 59/60
                req = urllib.request.Request(f"{base}/api/lots/{lot_id}", method="DELETE")
                with urllib.request.urlopen(req) as r:
                    del_res = json.loads(r.read())
                    self.assertTrue(del_res["deleted"])
                    self.assertEqual(del_res["reverted"], 1)

                with urllib.request.urlopen(f"{base}/api/accounts?ref_date=2026-12-11") as r:
                    accs = json.loads(r.read())["accounts"]
                    self.assertEqual(accs[0]["months_paid"], 59)
                    self.assertEqual(accs[0]["status"], "pending")

                with urllib.request.urlopen(f"{base}/api/payments") as r:
                    self.assertEqual(len(json.loads(r.read())["payments"]), 0)
            finally:
                server.shutdown()
                server.server_close()

    def test_private_auth_and_robots_headers(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "test_private.db")
            server = create_server(host="127.0.0.1", port=0, db_path=db_path, auth_credentials="agent:secret123")
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            base = f"http://127.0.0.1:{port}"
            try:
                # robots.txt is publicly readable with Disallow: / and noindex header
                with urllib.request.urlopen(f"{base}/robots.txt") as r:
                    self.assertIn("Disallow: /", r.read().decode("utf-8"))
                    self.assertIn("noindex", r.headers.get("X-Robots-Tag", ""))

                # Unauthenticated /api/health returns 401
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(f"{base}/api/health")
                self.assertEqual(ctx.exception.code, 401)

                # Authenticated /api/health succeeds
                token = base64.b64encode(b"agent:secret123").decode("ascii")
                req = urllib.request.Request(f"{base}/api/health", headers={"Authorization": f"Basic {token}"})
                with urllib.request.urlopen(req) as r:
                    self.assertTrue(json.loads(r.read())["ok"])
                    self.assertIn("noindex", r.headers.get("X-Robots-Tag", ""))
            finally:
                server.shutdown()
                server.server_close()

    def test_app_lock_sync_api(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "test_lock.db")
            server = create_server(host="127.0.0.1", port=0, db_path=db_path)
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            base = f"http://127.0.0.1:{port}"
            try:
                # Initially disabled
                with urllib.request.urlopen(f"{base}/api/app-lock") as r:
                    cfg = json.loads(r.read())["lock_config"]
                    self.assertFalse(cfg["enabled"])
                    self.assertEqual(cfg["webauthnCredentials"], [])
                    self.assertEqual(cfg["users"], [])

                # Save lock config with multiple users and per-user fingerprint credentials
                payload = {
                    "lock_config": {
                        "enabled": True,
                        "updatedAt": 1765500000000,
                        "users": [
                            {
                                "userId": "Admin",
                                "displayName": "Main Admin",
                                "role": "admin",
                                "salt": "s1",
                                "passwordHash": "h1",
                                "webauthnCredentials": [
                                    {"id": "cred_phone", "rpId": "example.trycloudflare.com", "label": "iPhone", "addedAt": 1765500000000},
                                ],
                            },
                            {
                                "userId": "agent1",
                                "displayName": "Rahul Agent",
                                "role": "user",
                                "salt": "s2",
                                "passwordHash": "h2",
                                "webauthnCredentials": [
                                    {"id": "cred_mac", "rpId": "localhost", "label": "Mac", "addedAt": 1765500001000},
                                ],
                            },
                        ],
                    }
                }
                req = urllib.request.Request(
                    f"{base}/api/app-lock",
                    data=json.dumps(payload).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    saved = json.loads(r.read())["lock_config"]
                    self.assertTrue(saved["enabled"])
                    self.assertEqual(len(saved["users"]), 2)
                    self.assertEqual(saved["users"][0]["userId"], "admin")
                    self.assertEqual(saved["users"][1]["userId"], "agent1")

                # Read back from a second device / fresh fetch
                with urllib.request.urlopen(f"{base}/api/app-lock") as r:
                    fetched = json.loads(r.read())["lock_config"]
                    self.assertTrue(fetched["enabled"])
                    self.assertEqual(fetched["updatedAt"], 1765500000000)
                    self.assertEqual(fetched["users"][0]["webauthnCredentials"][0]["label"], "iPhone")
                    self.assertEqual(fetched["users"][1]["webauthnCredentials"][0]["label"], "Mac")
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
