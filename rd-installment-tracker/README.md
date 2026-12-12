# RD Ledger — 60-Month Installment Tracker

A lightweight web application and SQLite-backed dashboard for tracking 5-year (60-installment) Recurring Deposit (RD) accounts with half-month payment cycles.

## Core Business Rules

- **Tenure**: Maximum **60 monthly installments** (5 years) per account. Once `months_paid == 60`, the account is marked **Matured (60/60)**.
- **Half-Month Payment Cycles**:
  - **01–15 Opening Cycle**: Accounts opened between the 1st and 15th of a month must pay their installment **on or before the 15th** of each month.
  - **16–30/31 Opening Cycle**: Accounts opened between the 16th and end of month must pay their installment **on or before the last day** of each month (28/29 Feb, 30, or 31).
- **Status Classification**:
  - **Overdue**: Next RD due date is before the reference date.
  - **Pending**: Next RD due date falls within the current month (due by 15th or month-end).
  - **Paid (On Time)**: Current month cleared; next due date is next month.
  - **Advance**: Paid 2+ months ahead (`+N mo`).
  - **Matured (60/60)**: Completed all 60 installments.
- **Account Number Masking**: Toggleable in the header (`Mask A/C: ON (•••3)`), masking all characters/digits except the last 3 digits across all tabs and CSV exports.

## Project Structure

- `server.py` — Zero-dependency Python 3 HTTP + REST API server (`http.server` + `sqlite3`)
- `backend/` — `rd_rules.py` (60-month & cycle rules), `db.py` (SQLite persistence), `pdf_extractor.py` (PDF & CSV table parser)
- `public/` — Static SPA frontend (`index.html`, `css/styles.css`, `js/rd-engine.js`, `js/pdf-parser.js`, `js/api-client.js`, `js/app.js`)
  - Can also be deployed directly to any static host (Vercel, Netlify, GitHub Pages) using built-in `localStorage` + client-side PDF parsing.

## Easy Start & Stop (`rdctl` + Finder Shortcuts)

Use the built-in `./rdctl` controller (or double-click **`RD Control.command`** / **`Stop RD Server.command`** in Finder on macOS):

```bash
./rdctl              # Interactive Start / Stop / On-Air menu
./rdctl start        # Start locally in background (http://127.0.0.1:8080)
./rdctl start --lan  # Start on Wi-Fi/LAN for mobile devices (0.0.0.0:8080)
./rdctl air          # Start auth-protected server + public Cloudflare HTTPS URL
./rdctl status       # Check server & tunnel status, URL, and login info
./rdctl logs         # View recent server & tunnel logs
./rdctl stop         # Stop running server and tunnel
```

## Running Locally (Foreground)

```bash
python3 server.py
```

Then open `http://127.0.0.1:8080`.

## Opening on Mobile & Launching as a Private Website

- **Mobile / LAN Wi-Fi Access**:
  ```bash
  python3 server.py --host 0.0.0.0 --port 8080
  ```
  The terminal will print the local network URL (e.g. `http://192.168.x.x:8080`) so you can open it directly on your phone.
- **Private Website Protection (HTTP Basic Auth + `noindex`)**:
  ```bash
  python3 server.py --host 0.0.0.0 --port 8080 --auth myuser:mypassword
  ```
  *(Or set `HOST=0.0.0.0`, `PORT=8080`, `RD_AUTH=myuser:mypassword`.)*
  All responses include `X-Robots-Tag: noindex, nofollow, noarchive` and `/robots.txt` disallows crawling. For public internet / remote mobile access, put it behind HTTPS (e.g. Cloudflare Tunnel, Tailscale, or Nginx + Let's Encrypt).

## Running Tests

```bash
python3 -m unittest discover -s tests -v
```
