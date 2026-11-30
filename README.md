# Emergency Triage & Field Dispatch Voice AI System (Philippines-Ready MVP)

Lightweight, production-ready Voice AI & field dispatch automation MVP for **Plumbing & HVAC** built for the **Philippines** (supports both 4-digit PH postal codes like `1200` Makati / `1634` BGC and 5-digit ZIP codes). Answers inbound calls via **Retell AI** (Web Call or Custom PH SIP Trunk), screens for life-safety hazards, validates service areas in `<300ms`, emails callers a zero-login camera upload button via **Gmail** (bypassing PH NTC telco URL-blocking), deterministically classifies **P1 / P2 / P3**, cascades on-call alerts via **Telegram Bot** with an inline **1-Click Accept** button, and logs everything to a Live Dispatch Board.

## Why Gmail + Telegram for the Philippines?
- **No Twilio Required:** Twilio local numbers/SMS are restricted in PH, and Philippine telcos (Globe/Smart/DITO) block clickable URLs inside standard SMS under NTC anti-smishing rules.
- **Caller Channel -> Gmail OAuth2:** Delivers a clean HTML **"Upload Issue Photos Now"** button (`/upload?token=...`) and P1/P2/P3 confirmations straight to the caller's phone inbox at **zero SMS cost** and **100% link deliverability**.
- **Technician & Ops Channel -> Telegram Bot:** Pushes instant P1 alerts with an inline **`✅ 1-Click Accept Job`** button (`/api/ack?...&sig=...`), cascading `Tech 1 -> Tech 2 -> Ops Manager` automatically.
- **Voice / PSTN in PH:** Test immediately with **Retell AI Web Call** (zero telecom KYC), or connect a PH `+63` SIP trunk (**Telnyx**, **engageSPARK**, **PLDT Enterprise**, or **Globe Business SIP**) to `sip.retellai.com`.

---

## Quick Start (Local, Zero Credits)

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Run the automated 7-check E2E test suite:**
   ```bash
   npm test
   ```
3. **Seed all simulated PH scenarios into the Live Dispatch Board & start the server:**
   ```bash
   node tests/simulate-calls.js --persist
   npm start
   ```
   Open **http://localhost:3080/dispatch** in your browser.

---

## Live n8n Workflows

- **WF01 — Mid-Call Voice Tools:** `https://n8n.awtomateai.com/workflow/i64ME5cvLwIAHmCc`
- **WF02 — Deterministic Triage & Ticket Sync:** `https://n8n.awtomateai.com/workflow/nOkr7wtx3qjI8yGo`
- **WF03 — On-Call Escalation Ladder (Telegram):** `https://n8n.awtomateai.com/workflow/32SeLpv8r0PX7jwZ`

### Connecting Technicians on Telegram (1 Minute)
1. Each technician opens Telegram, searches `@userinfobot` (or `@get_id_bot`), and copies their numeric **Chat ID**.
2. Each technician opens your n8n Telegram Bot and taps **Start** (`/start`) once so the bot is permitted to DM them.
3. Paste each technician's Chat ID into `technicians.telegram_chat_id` in Supabase (and set `OPS_MANAGER_TELEGRAM_CHAT_ID` in n8n env vars).
