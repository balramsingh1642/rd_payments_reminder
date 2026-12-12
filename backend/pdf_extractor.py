"""PDF & tabular text extractor for RD installment schedules.

Extracts rows matching:
Account No | Account Name | Denomination | Month Paid Upto | Next RD Installment Due Date

Uses Apache PDFBox (via backend/PdfTextDump.class) when available for full CID/ToUnicode/XRef
support, with a pure-Python zlib + ToUnicode CMap fallback for portable environments.
"""

from __future__ import annotations

import csv
import io
import os
import re
import subprocess
import tempfile
import zlib
from typing import Any, Dict, List, Optional, Tuple

from backend.rd_rules import (
    infer_cycle,
    parse_amount,
    parse_date_flexible,
    parse_months_paid,
)

DATE_PATTERN = re.compile(
    r"^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[-\s/.][A-Za-z]{3,9}[-\s/.]\d{2,4})$"
)

MONTH_WORD_RE = re.compile(
    r"^(?:jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)$",
    re.IGNORECASE,
)

HEADER_KEYWORDS = (
    "account no",
    "account number",
    "a/c no",
    "ac no",
    "account name",
    "denomination",
    "installment amount",
    "month paid",
    "next rd",
    "installment due",
    "due date",
    "s.no",
    "sr no",
    "sl no",
    "page ",
    "grand total",
    "deposit accounts",
    "department of post",
    "account id(s)",
    "dopagent",
    "https://",
    "http://",
)

CURRENCY_ONLY_RE = re.compile(r"^(?:rs\.?|inr|₹|/-|cr\.?|dr\.?)$", re.IGNORECASE)


def _pdfbox_classpath() -> Optional[Tuple[str, str]]:
    backend_dir = os.path.dirname(os.path.abspath(__file__))
    class_file = os.path.join(backend_dir, "PdfTextDump.class")
    if not os.path.isfile(class_file):
        return None
    m2_repo = os.path.expanduser("~/.m2/repository")
    jars = [
        os.path.join(m2_repo, "org/apache/pdfbox/pdfbox/2.0.24/pdfbox-2.0.24.jar"),
        os.path.join(m2_repo, "org/apache/pdfbox/fontbox/2.0.24/fontbox-2.0.24.jar"),
        os.path.join(m2_repo, "commons-logging/commons-logging/1.2/commons-logging-1.2.jar"),
    ]
    if not all(os.path.isfile(j) for j in jars):
        return None
    return backend_dir, os.pathsep.join([backend_dir, *jars])


def _extract_spans_via_pdfbox(pdf_bytes: bytes) -> Optional[List[Tuple[int, float, float, str]]]:
    cp_info = _pdfbox_classpath()
    if not cp_info:
        return None
    _, classpath = cp_info
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(pdf_bytes)
            tmp_path = tmp.name

        proc = subprocess.run(
            ["java", "-cp", classpath, "PdfTextDump", tmp_path],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=25,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return None

        spans: List[Tuple[int, float, float, str]] = []
        for line in proc.stdout.splitlines():
            parts = line.split("\t", 3)
            if len(parts) != 4:
                continue
            try:
                page_no = int(parts[0])
                x = float(parts[1])
                y = float(parts[2])
                txt = parts[3].strip()
                if txt:
                    spans.append((page_no, x, y, txt))
            except ValueError:
                continue
        return spans if spans else None
    except Exception:
        return None
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def _group_spans_into_rows(spans: List[Tuple[int, float, float, str]], y_tol: float = 4.5, y_descending: bool = False) -> List[List[str]]:
    """Group (page, x, y, text) spans into visual table rows."""
    if not spans:
        return []

    pages: Dict[int, List[Tuple[float, float, str]]] = {}
    for page, x, y, text in spans:
        pages.setdefault(page, []).append((x, y, text))

    all_rows: List[List[str]] = []
    for page in sorted(pages.keys()):
        page_spans = pages[page]
        page_spans.sort(key=lambda s: (-s[1] if y_descending else s[1], s[0]))

        lines: List[List[Tuple[float, str]]] = []
        current_y: Optional[float] = None
        for x, y, text in page_spans:
            if current_y is None or abs(y - current_y) > y_tol:
                lines.append([(x, text)])
                current_y = y
            else:
                lines[-1].append((x, text))

        for line in lines:
            line.sort(key=lambda item: item[0])
            cells: List[str] = []
            prev_end_x: Optional[float] = None
            for x, txt in line:
                if not txt:
                    continue
                if prev_end_x is not None and (x - prev_end_x) < 4.0 and cells:
                    cells[-1] = f"{cells[-1]} {txt}"
                else:
                    cells.append(txt)
                prev_end_x = x + len(txt) * 4.5
            if cells:
                all_rows.append(cells)

    return all_rows


# --- Pure-Python PDF fallback (zlib + ToUnicode CMap) ---

def _decode_pdf_literal(raw: bytes) -> str:
    out = bytearray()
    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch == 0x5C and i + 1 < n:
            nxt = raw[i + 1]
            if nxt == ord("n"):
                out.append(0x0A); i += 2
            elif nxt == ord("r"):
                out.append(0x0D); i += 2
            elif nxt == ord("t"):
                out.append(0x09); i += 2
            elif nxt == ord("b"):
                out.append(0x08); i += 2
            elif nxt == ord("f"):
                out.append(0x0C); i += 2
            elif nxt in (ord("("), ord(")"), ord("\\")):
                out.append(nxt); i += 2
            elif 0x30 <= nxt <= 0x37:
                oct_digits = bytes([nxt])
                j = i + 2
                while j < min(n, i + 4) and 0x30 <= raw[j] <= 0x37:
                    oct_digits += bytes([raw[j]])
                    j += 1
                out.append(int(oct_digits, 8) & 0xFF)
                i = j
            elif nxt in (0x0A, 0x0D):
                i += 2
            else:
                out.append(nxt); i += 2
        else:
            out.append(ch)
            i += 1

    data = bytes(out)
    if data.startswith(b"\xfe\xff"):
        return data[2:].decode("utf-16-be", errors="replace")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("latin-1", errors="replace")


def _parse_tounicode_cmap(decoded_bytes: bytes, cmap: Dict[str, str]) -> None:
    text = decoded_bytes.decode("latin-1", errors="replace")
    for block in re.finditer(r"beginbfchar\s*(.*?)\s*endbfchar", text, re.DOTALL):
        for src, dst in re.findall(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block.group(1)):
            try:
                cmap[src.upper()] = bytes.fromhex(dst).decode("utf-16-be", errors="replace")
            except ValueError:
                pass
    for block in re.finditer(r"beginbfrange\s*(.*?)\s*endbfrange", text, re.DOTALL):
        for start_h, end_h, dst_h in re.findall(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block.group(1)):
            try:
                s_val = int(start_h, 16)
                e_val = int(end_h, 16)
                d_val = int(dst_h, 16)
                width = len(start_h)
                if e_val - s_val <= 512:
                    for offset in range(e_val - s_val + 1):
                        key = f"{s_val + offset:0{width}X}"
                        cmap[key] = chr(d_val + offset)
            except ValueError:
                pass


def _decode_pdf_hex(raw: bytes, cmap: Optional[Dict[str, str]] = None) -> str:
    cleaned = re.sub(rb"\s+", b"", raw).decode("ascii", errors="ignore").upper()
    if not cleaned:
        return ""
    if len(cleaned) % 2 == 1:
        cleaned += "0"

    if cmap:
        if len(cleaned) % 4 == 0 and any(cleaned[i : i + 4] in cmap for i in range(0, len(cleaned), 4)):
            out = []
            for i in range(0, len(cleaned), 4):
                code = cleaned[i : i + 4]
                if code in cmap:
                    out.append(cmap[code])
                else:
                    try:
                        out.append(bytes.fromhex(code).decode("utf-16-be", errors="ignore"))
                    except ValueError:
                        pass
            res = "".join(out)
            if res.strip():
                return res
        if any(cleaned[i : i + 2] in cmap for i in range(0, len(cleaned), 2)):
            return "".join(cmap.get(cleaned[i : i + 2], "") for i in range(0, len(cleaned), 2))

    try:
        data = bytes.fromhex(cleaned)
    except ValueError:
        return ""
    if data.startswith(b"\xfe\xff"):
        return data[2:].decode("utf-16-be", errors="replace")
    if len(data) >= 2 and data[0] == 0 and any(32 <= b <= 126 for b in data[1::2]):
        return data.decode("utf-16-be", errors="replace")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("latin-1", errors="replace")


def _tokenize_content_stream(stream_bytes: bytes, cmap: Optional[Dict[str, str]] = None) -> List[Tuple[str, Any]]:
    tokens: List[Tuple[str, Any]] = []
    i = 0
    n = len(stream_bytes)

    while i < n:
        b = stream_bytes[i]
        if b in (0x09, 0x0A, 0x0C, 0x0D, 0x20):
            i += 1
            continue
        if b == 0x25:
            while i < n and stream_bytes[i] not in (0x0A, 0x0D):
                i += 1
            continue
        if b == 0x28:
            i += 1
            depth = 1
            start = i
            while i < n and depth > 0:
                cur = stream_bytes[i]
                if cur == 0x5C:
                    i += 2
                    continue
                if cur == 0x28:
                    depth += 1
                elif cur == 0x29:
                    depth -= 1
                    if depth == 0:
                        break
                i += 1
            tokens.append(("str", _decode_pdf_literal(stream_bytes[start:i])))
            i += 1
            continue
        if b == 0x3C:
            if i + 1 < n and stream_bytes[i + 1] == 0x3C:
                tokens.append(("op", "<<"))
                i += 2
                continue
            i += 1
            start = i
            while i < n and stream_bytes[i] != 0x3E:
                i += 1
            tokens.append(("str", _decode_pdf_hex(stream_bytes[start:i], cmap=cmap)))
            i += 1
            continue
        if b == 0x3E and i + 1 < n and stream_bytes[i + 1] == 0x3E:
            tokens.append(("op", ">>"))
            i += 2
            continue
        if b == 0x5B:
            tokens.append(("arr_start", "["))
            i += 1
            continue
        if b == 0x5D:
            tokens.append(("arr_end", "]"))
            i += 1
            continue
        if b == 0x2F:
            start = i
            i += 1
            while i < n and stream_bytes[i] not in b" \t\r\n\f()<>[]{}/%":
                i += 1
            tokens.append(("name", stream_bytes[start:i].decode("latin-1")))
            continue

        start = i
        while i < n and stream_bytes[i] not in b" \t\r\n\f()<>[]{}/%":
            i += 1
        word = stream_bytes[start:i].decode("latin-1", errors="replace")
        try:
            tokens.append(("num", float(word)))
        except ValueError:
            tokens.append(("op", word))

    return tokens


def _extract_spans_python_fallback(pdf_bytes: bytes) -> List[Tuple[int, float, float, str]]:
    stream_pattern = re.compile(rb"stream[\r\n]+(.*?)[\r\n]*endstream", re.DOTALL)
    decompressed_streams: List[Tuple[bytes, bytes]] = []
    cmap: Dict[str, str] = {}

    for match in stream_pattern.finditer(pdf_bytes):
        raw_stream = match.group(1)
        header_window = pdf_bytes[max(0, match.start() - 300) : match.start()]
        decoded: Optional[bytes] = None
        if b"/FlateDecode" in header_window or b"/Fl" in header_window:
            for trim in (0, 1, 2):
                try:
                    candidate = raw_stream[:-trim] if trim else raw_stream
                    decoded = zlib.decompress(candidate)
                    break
                except zlib.error:
                    continue
        if decoded is None and (b"BT" in raw_stream or b"beginbfchar" in raw_stream):
            decoded = raw_stream
        if decoded:
            if b"beginbfchar" in decoded or b"beginbfrange" in decoded:
                _parse_tounicode_cmap(decoded, cmap)
            decompressed_streams.append((header_window, decoded))

    all_spans: List[Tuple[int, float, float, str]] = []
    page_idx = 0
    for _, decoded in decompressed_streams:
        if b"BT" not in decoded and b"Tj" not in decoded and b"TJ" not in decoded:
            continue
        page_idx += 1
        tokens = _tokenize_content_stream(decoded, cmap=cmap)
        operands: List[Tuple[str, Any]] = []
        in_array = False
        array_items: List[Tuple[str, Any]] = []
        tx, ty, leading = 0.0, 0.0, 14.0

        for ttype, tval in tokens:
            if ttype == "arr_start":
                in_array = True; array_items = []; continue
            if ttype == "arr_end":
                in_array = False; operands.append(("arr", array_items)); continue
            if in_array:
                array_items.append((ttype, tval)); continue
            if ttype in ("num", "str", "name"):
                operands.append((ttype, tval)); continue

            op = tval
            if op == "BT":
                tx, ty = 0.0, 0.0
            elif op == "Tm" and len(operands) >= 6:
                nums = [x[1] for x in operands[-6:] if x[0] == "num"]
                if len(nums) == 6:
                    tx, ty = nums[4], nums[5]
            elif op in ("Td", "TD") and len(operands) >= 2:
                nums = [x[1] for x in operands[-2:] if x[0] == "num"]
                if len(nums) == 2:
                    tx += nums[0]; ty += nums[1]
                    if op == "TD":
                        leading = -nums[1]
            elif op == "TL" and operands and operands[-1][0] == "num":
                leading = operands[-1][1]
            elif op == "T*":
                ty -= leading
            elif op in ("Tj", "'", '"') and operands:
                if op in ("'", '"'):
                    ty -= leading
                str_ops = [x[1] for x in operands if x[0] == "str"]
                if str_ops and str_ops[-1].strip():
                    text = str_ops[-1].strip()
                    all_spans.append((page_idx, tx, ty, text))
                    tx += len(text) * 4.5
            elif op == "TJ" and operands and operands[-1][0] == "arr":
                parts: List[str] = []
                for itype, ival in operands[-1][1]:
                    if itype == "str":
                        parts.append(ival)
                    elif itype == "num" and ival < -180:
                        parts.append(" ")
                text = "".join(parts).strip()
                if text:
                    all_spans.append((page_idx, tx, ty, text))
                    tx += len(text) * 4.5
            operands.clear()

    return all_spans


def extract_rows_from_pdf_bytes(pdf_bytes: bytes) -> Tuple[List[List[str]], str]:
    """Extract visual rows from PDF bytes. Returns (rows, extractor_used)."""
    pdfbox_spans = _extract_spans_via_pdfbox(pdf_bytes)
    if pdfbox_spans:
        return _group_spans_into_rows(pdfbox_spans, y_tol=4.5, y_descending=False), "pdfbox"

    py_spans = _extract_spans_python_fallback(pdf_bytes)
    return _group_spans_into_rows(py_spans, y_tol=4.5, y_descending=True), "python-fallback"


# --- Smart Row & Token Parsing ---

def _looks_like_header(text_line: str) -> bool:
    low = text_line.lower().strip()
    if not low:
        return True
    if low.startswith(("http://", "https://", "account id", "printed on", "please link", "select mode")):
        return True
    if "department of post" in low or "deposit accounts" in low or "dopagent" in low:
        return True
    hits = sum(1 for kw in HEADER_KEYWORDS if kw in low)
    return hits >= 2 or low.startswith("page ") or low.startswith("total ") or low.startswith("grand total")


def _coalesce_tokens(tokens: List[str]) -> List[str]:
    """Merge split currency, Cr./Dr. markers, month-paid units, and multi-token dates."""
    raw = [t.strip() for t in tokens if t and t.strip()]
    out: List[str] = []
    i = 0
    n = len(raw)

    while i < n:
        cur = raw[i]

        if CURRENCY_ONLY_RE.match(cur):
            if re.fullmatch(r"(?:/-|cr\.?|dr\.?)", cur, re.IGNORECASE):
                i += 1
                continue
            if i + 1 < n and re.search(r"\d", raw[i + 1]):
                out.append(raw[i + 1])
                i += 2
                continue
            i += 1
            continue

        # Strip inline Cr./Dr. or /- suffix attached to a number like "500.00 Cr."
        cur_stripped = re.sub(r"\s+(?:cr\.?|dr\.?|/-)$", "", cur, flags=re.IGNORECASE).strip()
        if cur_stripped != cur and re.search(r"\d", cur_stripped):
            cur = cur_stripped

        if (
            i + 2 < n
            and re.fullmatch(r"\d{1,2}", cur)
            and MONTH_WORD_RE.match(raw[i + 1].rstrip(",."))
            and re.fullmatch(r"\d{2,4}", raw[i + 2])
        ):
            out.append(f"{cur}-{raw[i + 1].rstrip(',.')}-{raw[i + 2]}")
            i += 3
            continue

        if i + 2 < n and re.fullmatch(r"\d{1,2}", cur) and raw[i + 1] == "/" and re.fullmatch(r"\d{1,2}", raw[i + 2]):
            out.append(f"{cur}/{raw[i + 2]}")
            i += 3
            continue

        if i + 1 < n and re.fullmatch(r"\d{1,2}", cur) and re.fullmatch(r"(?:months?|mos?|m)", raw[i + 1], re.IGNORECASE):
            out.append(cur)
            i += 2
            continue

        out.append(cur)
        i += 1

    return out


def _parse_tokens_to_record(tokens: List[str]) -> Optional[Dict[str, Any]]:
    """Parse a list of cell/column strings into a normalized RD account record."""
    cleaned = _coalesce_tokens(tokens)
    if len(cleaned) < 4:
        return None

    joined = " ".join(cleaned)
    if _looks_like_header(joined):
        return None

    date_candidates: List[Tuple[int, Any]] = []
    for idx in range(len(cleaned) - 1, 2, -1):
        candidate = cleaned[idx].strip(" ,;|")
        if DATE_PATTERN.match(candidate):
            dt = parse_date_flexible(candidate)
            if dt is not None:
                date_candidates.append((idx, dt))

    for date_idx, parsed_date in date_candidates:
        months_token = cleaned[date_idx - 1]
        denom_token = cleaned[date_idx - 2]

        if not re.search(r"\d", months_token) or not re.search(r"\d", denom_token):
            continue

        months_paid = parse_months_paid(months_token)
        denomination = parse_amount(denom_token)
        if denomination <= 0 or months_paid > 60:
            continue

        left_tokens = cleaned[: date_idx - 2]
        if len(left_tokens) < 2:
            continue

        start_idx = 0
        if (
            len(left_tokens) >= 3
            and re.fullmatch(r"\d{1,4}\.?", left_tokens[0])
            and re.search(r"\d{4,}", left_tokens[1])
        ):
            start_idx = 1

        account_no = left_tokens[start_idx].strip()
        account_name = " ".join(left_tokens[start_idx + 1 :]).strip()

        # If tight PDF columns glued digits of Account No directly onto Account Name
        glued = re.match(r"^(\d{6,})([A-Za-z].*)$", account_no)
        if glued:
            account_no = glued.group(1)
            account_name = f"{glued.group(2)} {account_name}".strip()

        if not re.search(r"\d{3,}", account_no) or not re.search(r"[A-Za-z]", account_name):
            continue

        cycle = infer_cycle(next_due_date=parsed_date)
        return {
            "account_no": account_no,
            "account_name": account_name,
            "denomination": denomination,
            "months_paid": months_paid,
            "next_due_date": parsed_date.isoformat(),
            "cycle": cycle,
        }

    return None


def _try_parse_row(cells: List[str]) -> Optional[Dict[str, Any]]:
    rec = _parse_tokens_to_record(cells)
    if rec is not None:
        return rec
    if len(cells) == 1:
        split_cells = re.split(r"\s{2,}|\t+|\s*\|\s*", cells[0].strip())
        rec = _parse_tokens_to_record(split_cells)
        if rec is not None:
            return rec
    return _parse_tokens_to_record(" ".join(cells).split())


def _parse_rows_with_multiline_fallback(rows: List[List[str]]) -> Tuple[List[Dict[str, Any]], List[str]]:
    records: List[Dict[str, Any]] = []
    skipped_rows: List[str] = []
    unmatched_buffer: List[str] = []

    for cells in rows:
        line_text = " ".join(c for c in cells if c.strip()).strip()
        if not line_text or _looks_like_header(line_text):
            unmatched_buffer.clear()
            continue

        rec = _try_parse_row(cells)
        if rec is not None:
            records.append(rec)
            unmatched_buffer.clear()
            continue

        unmatched_buffer.extend(cells)
        if len(unmatched_buffer) >= 4:
            combined_rec = _try_parse_row(unmatched_buffer)
            if combined_rec is not None:
                records.append(combined_rec)
                unmatched_buffer.clear()
                continue
        if len(unmatched_buffer) > 12:
            skipped_rows.append(" | ".join(unmatched_buffer[:6]))
            unmatched_buffer = unmatched_buffer[1:]

    if unmatched_buffer:
        txt = " | ".join(unmatched_buffer)
        if txt and not _looks_like_header(txt):
            skipped_rows.append(txt)

    return records, skipped_rows


def parse_rd_records_from_pdf(pdf_bytes: bytes) -> Dict[str, Any]:
    """Extract normalized RD account records from PDF bytes."""
    raw_rows, extractor_used = extract_rows_from_pdf_bytes(pdf_bytes)
    records, skipped_rows = _parse_rows_with_multiline_fallback(raw_rows)

    raw_preview = [" | ".join(r) for r in raw_rows[:25]]
    return {
        "records": records,
        "total_rows_scanned": len(raw_rows),
        "skipped_rows": skipped_rows[:25],
        "raw_preview": raw_preview,
        "extractor_used": extractor_used,
    }


def parse_rd_records_from_text(text: str) -> Dict[str, Any]:
    """Parse CSV, TSV, or space-delimited pasted RD data into normalized records."""
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if not lines:
        return {"records": [], "total_rows_scanned": 0, "skipped_rows": [], "raw_preview": []}

    sample = "\n".join(lines[:5])
    non_thousand_commas = sum(len(re.findall(r",(?!\d{2,3}(?:\D|$))", ln)) for ln in lines[:5])
    has_tab_or_wide_space = ("\t" in sample) or bool(re.search(r"\s{2,}", sample))
    is_csv = (non_thousand_commas >= 3) or (not has_tab_or_wide_space and lines[0].count(",") >= 3)
    if is_csv:
        reader = csv.reader(io.StringIO(text))
        rows = list(reader)
    else:
        rows = [re.split(r"\t+|\s{2,}|\s*\|\s*", ln.strip()) for ln in lines]

    records, skipped_rows = _parse_rows_with_multiline_fallback(rows)
    return {
        "records": records,
        "total_rows_scanned": len(rows),
        "skipped_rows": skipped_rows[:25],
        "raw_preview": [" | ".join(r) for r in rows[:25]],
    }


# --- Paid Installments Lot / Receipt Update Extractor ---

PAID_COLUMN_ALIASES = {
    "account_no": ("rd account number", "rd account no", "account number", "account no", "a/c no"),
    "account_name": ("account name",),
    "denomination": ("rd denomination", "denomination"),
    "total_deposit": ("rd total deposit", "total deposit amount", "deposit amount", "amount paid"),
    "installments": ("no of installments", "no of installm", "installments", "no. of installments"),
    "rebate": ("rebate",),
    "default_fee": ("default fee", "default"),
    "aslaas_no": ("aslaas number", "aslaas no", "aslaas"),
    "status": ("status",),
    "payment_date": ("last created date", "created date", "payment date", "date & time"),
}


def _match_paid_col_role(header_text: str) -> Optional[str]:
    low = re.sub(r"\s+", " ", header_text.lower()).strip()
    for role, aliases in PAID_COLUMN_ALIASES.items():
        if any(alias in low for alias in aliases):
            return role
    return None


def _detect_paid_columns_from_spans(page_spans: List[Tuple[float, float, str]]) -> Optional[Tuple[float, List[Tuple[float, str]]]]:
    """Find the header band and return (header_bottom_y, sorted [(col_x, role), ...])."""
    # Group spans by approximate Y band (headers may wrap 2-3 lines ~30pt tall)
    sorted_sp = sorted(page_spans, key=lambda s: (s[1], s[0]))
    for idx, (x, y, txt) in enumerate(sorted_sp):
        low = txt.lower()
        if "account" in low or "denomination" in low:
            # Collect all spans within [-15, +35] pt Y of this header anchor
            band = [s for s in sorted_sp if (y - 15.0) <= s[1] <= (y + 35.0)]
            # Cluster horizontally by x proximity (within 20pt so adjacent narrow columns don't merge)
            band.sort(key=lambda s: (s[0], s[1]))
            clusters: List[List[Tuple[float, float, str]]] = []
            for sp in band:
                if not clusters or (sp[0] - clusters[-1][0][0]) > 20.0:
                    clusters.append([sp])
                else:
                    clusters[-1].append(sp)

            cols: List[Tuple[float, str]] = []
            max_y = y
            for cl in clusters:
                cl_sorted = sorted(cl, key=lambda s: (s[1], s[0]))
                combined = " ".join(s[2] for s in cl_sorted)
                # Fix broken words like "Installm ents" -> "Installments"
                combined_tight = re.sub(r"installm\s+ents", "installments", combined, flags=re.IGNORECASE)
                role = _match_paid_col_role(combined_tight)
                if role:
                    cols.append((min(s[0] for s in cl), role))
                    max_y = max(max_y, max(s[1] for s in cl))

            roles_found = {r for _, r in cols}
            if "account_no" in roles_found and ("denomination" in roles_found or "total_deposit" in roles_found) and len(cols) >= 4:
                cols.sort(key=lambda c: c[0])
                return max_y, cols
    return None


def _clean_wrapped_date(text: str) -> Optional[str]:
    # Fix "11-Dec- 2026 12:30:34 AM" or "11-Dec-\n2026"
    normalized = re.sub(r"-\s+", "-", text)
    normalized = re.sub(r"\s+", " ", normalized).strip()
    m = re.search(
        r"(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[-\s/.][A-Za-z]{3,9}[-\s/.]\d{2,4})",
        normalized,
    )
    if not m:
        return None
    dt = parse_date_flexible(m.group(1))
    return dt.isoformat() if dt else None


def _build_paid_update_from_cols(col_values: Dict[str, List[Tuple[float, float, str]]]) -> Optional[Dict[str, Any]]:
    def join_tight(role: str) -> str:
        items = sorted(col_values.get(role, []), key=lambda s: (s[1], s[0]))
        return "".join(re.sub(r"\s+", "", s[2]) for s in items).strip()

    def join_spaced(role: str) -> str:
        items = sorted(col_values.get(role, []), key=lambda s: (s[1], s[0]))
        return " ".join(s[2].strip() for s in items if s[2].strip()).strip()

    account_no = join_tight("account_no")
    # Remove any non-alphanumeric noise at ends
    account_no = re.sub(r"^[^A-Za-z0-9]+|[^A-Za-z0-9]+$", "", account_no)
    if not re.search(r"\d{6,}", account_no):
        return None

    account_name = join_spaced("account_name")
    denom_str = join_spaced("denomination")
    total_str = join_spaced("total_deposit")
    inst_str = join_spaced("installments")
    rebate_str = join_spaced("rebate")
    default_str = join_spaced("default_fee")
    aslaas_no = join_tight("aslaas_no")
    status_raw = join_spaced("status") or "Success"
    date_raw = join_spaced("payment_date")

    denomination = parse_amount(re.sub(r"\s*(?:cr\.?|dr\.?)(?=\s|$)", "", denom_str, flags=re.IGNORECASE))
    total_deposit = parse_amount(re.sub(r"\s*(?:cr\.?|dr\.?)(?=\s|$)", "", total_str, flags=re.IGNORECASE))
    if denomination <= 0 and total_deposit > 0:
        denomination = total_deposit
    if total_deposit <= 0 and denomination > 0:
        total_deposit = denomination

    inst_match = re.search(r"\d+", inst_str)
    installments_paid = int(inst_match.group(0)) if inst_match else 1
    if installments_paid <= 0:
        installments_paid = 1

    rebate = parse_amount(rebate_str) if rebate_str else 0.0
    default_fee = parse_amount(default_str) if default_str else 0.0
    payment_date = _clean_wrapped_date(date_raw)

    return {
        "account_no": account_no,
        "account_name": account_name or account_no,
        "denomination": denomination,
        "total_deposit": total_deposit,
        "installments_paid": installments_paid,
        "rebate": rebate,
        "default_fee": default_fee,
        "aslaas_no": aslaas_no,
        "status": status_raw,
        "is_success": "fail" not in status_raw.lower() and "reject" not in status_raw.lower(),
        "payment_date": payment_date,
    }


def _parse_paid_spans_with_columns(spans: List[Tuple[int, float, float, str]], y_descending: bool = False) -> Tuple[List[Dict[str, Any]], List[str]]:
    pages: Dict[int, List[Tuple[float, float, str]]] = {}
    for p, x, y, txt in spans:
        # Normalize Y to top-down positive coordinate if descending
        norm_y = -y if y_descending else y
        pages.setdefault(p, []).append((x, norm_y, txt))

    updates: List[Dict[str, Any]] = []
    raw_preview: List[str] = []
    last_cols: Optional[List[Tuple[float, str]]] = None

    for p in sorted(pages.keys()):
        p_spans = pages[p]
        detected = _detect_paid_columns_from_spans(p_spans)
        if detected:
            header_bottom_y, cols = detected
            last_cols = cols
            body_spans = [s for s in p_spans if s[1] > header_bottom_y + 2.0]
        elif last_cols:
            cols = last_cols
            body_spans = p_spans
        else:
            continue

        # Assign each body span to its column role (with left boundary cutoff before account_no)
        acct_x = next((cx for cx, role in cols if role == "account_no"), cols[0][0])
        col_buckets_by_span: List[Tuple[float, float, str, str]] = []
        for sx, sy, stxt in body_spans:
            if sx < acct_x - 8.0:
                continue  # Skip leftmost clipped Banking Ref No column
            # Choose the column whose start X is closest without exceeding sx + 8pt
            best_role = cols[0][1]
            for cx, role in cols:
                if sx >= cx - 8.0:
                    best_role = role
                else:
                    break
            col_buckets_by_span.append((sx, sy, stxt, best_role))

        # Find row anchor Y positions from Status ("Success"/"Failed") or Denomination ("... Cr.") spans
        anchors: List[float] = []
        anchor_candidates = [
            sy for _, sy, stxt, role in col_buckets_by_span
            if (role == "status" and stxt.lower() in ("success", "failed", "pending"))
            or (role == "denomination" and re.search(r"\d", stxt))
        ]
        for ay in sorted(anchor_candidates):
            if not anchors or abs(ay - anchors[-1]) > 18.0:
                anchors.append(ay)

        if not anchors:
            continue

        row_groups: Dict[int, Dict[str, List[Tuple[float, float, str]]]] = {i: {} for i in range(len(anchors))}
        for sx, sy, stxt, role in col_buckets_by_span:
            # Skip Chrome footer/header noise
            low = stxt.lower()
            if low.startswith(("http://", "https://", "printed on", "department of post")) or "dopagent" in low:
                continue
            nearest_idx = min(range(len(anchors)), key=lambda i: abs(sy - anchors[i]))
            if abs(sy - anchors[nearest_idx]) <= 26.0:
                row_groups[nearest_idx].setdefault(role, []).append((sx, sy, stxt))

        for idx in sorted(row_groups.keys()):
            rec = _build_paid_update_from_cols(row_groups[idx])
            if rec:
                updates.append(rec)
                if len(raw_preview) < 25:
                    raw_preview.append(
                        f"{rec['account_no']} | {rec['account_name']} | {rec['denomination']} | {rec['installments_paid']} | {rec['aslaas_no']} | {rec['status']} | {rec['payment_date'] or ''}"
                    )

    return updates, raw_preview


def parse_paid_updates_from_pdf(pdf_bytes: bytes) -> Dict[str, Any]:
    """Extract Paid Installment Lot updates from DOP / RD payment receipt PDFs."""
    pdfbox_spans = _extract_spans_via_pdfbox(pdf_bytes)
    if pdfbox_spans:
        updates, preview = _parse_paid_spans_with_columns(pdfbox_spans, y_descending=False)
        if updates:
            return {
                "updates": updates,
                "total_rows_scanned": len(updates),
                "raw_preview": preview,
                "extractor_used": "pdfbox",
            }
        rows = _group_spans_into_rows(pdfbox_spans, y_tol=4.5, y_descending=False)
        text_res = parse_paid_updates_from_text("\n".join(" | ".join(r) for r in rows))
        text_res["extractor_used"] = "pdfbox-text"
        return text_res

    py_spans = _extract_spans_python_fallback(pdf_bytes)
    updates, preview = _parse_paid_spans_with_columns(py_spans, y_descending=True)
    if updates:
        return {
            "updates": updates,
            "total_rows_scanned": len(updates),
            "raw_preview": preview,
            "extractor_used": "python-fallback",
        }
    rows = _group_spans_into_rows(py_spans, y_tol=4.5, y_descending=True)
    text_res = parse_paid_updates_from_text("\n".join(" | ".join(r) for r in rows))
    text_res["extractor_used"] = "python-fallback"
    return text_res


def parse_paid_updates_from_text(text: str) -> Dict[str, Any]:
    """Parse pasted / CSV / TSV Paid Installment updates."""
    raw_text = str(text or "")
    # Rejoin wrapped DOP account numbers (e.g., 0200296130\n09 -> 020029613009) and wrapped dates (11-Dec-\n2026)
    repaired = re.sub(r"(\b\d{9,11})\r?\n(\d{1,3}\b)", r"\1\2", raw_text)
    repaired = re.sub(r"(\d{1,2}-[A-Za-z]{3,9}-)\r?\n(\d{4}\b)", r"\1\2", repaired)

    lines = [ln.strip() for ln in repaired.splitlines() if ln.strip()]
    if not lines:
        return {"updates": [], "total_rows_scanned": 0, "raw_preview": []}

    sample = "\n".join(lines[:5])
    non_thousand_commas = sum(len(re.findall(r",(?!\d{2,3}(?:\D|$))", ln)) for ln in lines[:5])
    has_tab_or_wide_space = ("\t" in sample) or bool(re.search(r"\s{2,}|\s*\|\s*", sample))
    is_csv = (non_thousand_commas >= 3) or (not has_tab_or_wide_space and lines[0].count(",") >= 3)

    if is_csv:
        rows = list(csv.reader(io.StringIO(repaired)))
    else:
        rows = [re.split(r"\t+|\s{2,}|\s*\|\s*", ln) for ln in lines]

    header_map: Optional[Dict[int, str]] = None
    updates: List[Dict[str, Any]] = []

    for row in rows:
        cells = [c.strip() for c in row if c is not None]
        joined_low = " ".join(cells).lower()
        if not joined_low.strip():
            continue

        # Detect header row
        if ("account" in joined_low and ("denomination" in joined_low or "deposit" in joined_low or "installment" in joined_low)):
            candidate_map: Dict[int, str] = {}
            for idx, c in enumerate(cells):
                role = _match_paid_col_role(c)
                if role:
                    candidate_map[idx] = role
            if "account_no" in candidate_map.values():
                header_map = candidate_map
                continue

        if header_map:
            col_vals: Dict[str, List[Tuple[float, float, str]]] = {}
            for idx, role in header_map.items():
                if idx < len(cells) and cells[idx]:
                    col_vals.setdefault(role, []).append((float(idx), 0.0, cells[idx]))
            rec = _build_paid_update_from_cols(col_vals)
            if rec:
                updates.append(rec)
                continue

        # Heuristic line parse: find RD Account No (10-16 digits), Name, Denomination, Total, Installments, Status, Date
        cleaned = _coalesce_tokens(cells)
        acct_idx = -1
        for idx, tok in enumerate(cleaned):
            # Prefer 10-16 digit RD account numbers (skip clipped 5-6 char banking ref no at idx 0)
            if re.fullmatch(r"\d{9,16}", tok):
                acct_idx = idx
                break
        if acct_idx < 0:
            for idx, tok in enumerate(cleaned):
                if re.fullmatch(r"\d{6,16}", tok):
                    acct_idx = idx
                    break
        if acct_idx < 0 or acct_idx + 3 >= len(cleaned):
            continue

        account_no = cleaned[acct_idx]
        # Find first numeric amount token after account_no (denomination)
        denom_idx = -1
        for idx in range(acct_idx + 1, len(cleaned)):
            if re.search(r"\d", cleaned[idx]) and not re.search(r"[A-Za-z]{3,}", cleaned[idx]):
                amt = parse_amount(cleaned[idx])
                if amt >= 10:
                    denom_idx = idx
                    break
        if denom_idx < 0:
            continue

        account_name = " ".join(cleaned[acct_idx + 1 : denom_idx]).strip() or account_no
        denomination = parse_amount(cleaned[denom_idx])
        total_deposit = denomination
        installments_paid = 1
        next_idx = denom_idx + 1
        if next_idx < len(cleaned) and re.search(r"\d", cleaned[next_idx]):
            cand_total = parse_amount(cleaned[next_idx])
            if cand_total >= denomination:
                total_deposit = cand_total
                next_idx += 1
        if next_idx < len(cleaned) and re.fullmatch(r"\d{1,2}", cleaned[next_idx]):
            installments_paid = max(1, int(cleaned[next_idx]))

        aslaas_no = ""
        for tok in cleaned[next_idx:]:
            if re.fullmatch(r"[A-Z]{2,5}\d{4,10}", tok, re.IGNORECASE):
                aslaas_no = tok
                break

        status_raw = "Success"
        for tok in cleaned[next_idx:]:
            if tok.lower() in ("success", "failed", "pending", "rejected"):
                status_raw = tok.title()
                break

        pay_date = None
        for tok in reversed(cleaned):
            dt = _clean_wrapped_date(tok)
            if dt:
                pay_date = dt
                break

        updates.append({
            "account_no": account_no,
            "account_name": account_name,
            "denomination": denomination,
            "total_deposit": total_deposit,
            "installments_paid": installments_paid,
            "rebate": 0.0,
            "default_fee": 0.0,
            "aslaas_no": aslaas_no,
            "status": status_raw,
            "is_success": "fail" not in status_raw.lower() and "reject" not in status_raw.lower(),
            "payment_date": pay_date,
        })

    return {
        "updates": updates,
        "total_rows_scanned": len(rows),
        "raw_preview": [" | ".join(r) for r in rows[:25]],
    }
