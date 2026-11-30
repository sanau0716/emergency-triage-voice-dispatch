# System Architecture & Shared Contracts

## 1. Overview

The **Emergency Triage & Field Dispatch Voice AI System** separates **conversational intake** (Retell AI) from **deterministic business logic** (n8n + Node.js rules engine). The voice LLM never decides urgency tiers, geofence eligibility, or on-call escalation routing—it strictly enforces life-safety scripts, gathers structured facts, and invokes deterministic tools.

### Stack Defaults (Philippines-Ready)
- **Target Trade:** Plumbing & HVAC (configurable via `SUPPORTED_TRADES`; supports both 4-digit PH postal codes like `1200` Makati / `1634` BGC and 5-digit ZIP codes)
- **Voice AI:** Retell AI (Web Call widget for instant testing + Custom SIP Trunking via Telnyx / engageSPARK / PLDT / Globe for `+63` PSTN calls)
- **Caller Notifications:** Gmail OAuth2 (delivers clickable zero-login `/upload?token=...` photo button & ticket confirmations with zero SMS cost and zero PH NTC carrier URL-blocking)
- **Technician & Ops Alerts:** Telegram Bot (instant push alerts with inline `✅ 1-Click Accept Job` button)
- **Orchestration:** n8n (3 modular workflows with webhook auth, error handling, and `call_id` idempotency)
- **Database:** Supabase (PostgreSQL with RLS & atomic `claim_ticket` RPC) + local JSON fallback when `SUPABASE_URL` is unset
- **Web Interface:** Lightweight Express + mobile-first HTML/Tailwind (`/upload`, `/dispatch`, `/api/ack`)

---

## 2. End-to-End Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Caller
    participant Retell as Retell AI Voice Agent
    participant WF1 as n8n WF01: Mid-Call Tools
    participant Web as Express Web App (/upload, /dispatch, /api/ack)
    participant WF2 as n8n WF02: Triage & Sync
    participant DB as Supabase / Dispatch Store
    participant WF3 as n8n WF03: Escalation Ladder
    actor Tech1 as Tech 1 (Priority 1)
    actor Tech2 as Tech 2 (Priority 2)
    actor Ops as Ops Manager

    Caller->>Retell: Inbound call (Plumbing / HVAC issue)
    Note over Retell: Gate 0: Life-Safety Screening<br/>(gas leak, fire, electrical arcing, CO alarm)<br/>If triggered -> HARD STOP -> Evacuate & call 911

    Retell->>WF1: POST /webhook/midcall/check-service-area (zip, job_type)
    Note over WF1: Pure JS geofence + trade check (<300ms)
    WF1-->>Retell: { eligible, after_hours, emergency_fee, spoken_guidance }

    alt Out of Service Area / Unsupported Trade
        Retell-->>Caller: Polite rejection + referral guidance
        Retell->>WF2: POST /webhook/triage/submit (status: out_of_area)
        WF2->>DB: Upsert REJECTED ticket (zero dispatch)
    else Eligible Area & Trade
        Retell->>WF1: POST /webhook/midcall/send-photo-link (call_id, phone, caller_name)
        WF1->>DB: Upsert pending_intake ticket by call_id
        WF1->>Caller: Twilio SMS with signed /upload?token=... URL
        WF1-->>Retell: { sent: true, ticket_id, upload_url }

        opt Caller uploads 1-3 photos mid-call
            Caller->>Web: POST /api/upload?token=... (multipart images)
            Web->>DB: Save ticket_photos linked to ticket_id & call_id
            Web-->>Caller: Upload confirmed (zero login)
        end

        Note over Retell: If after-hours P1, state $149 fee<br/>& capture explicit verbal approval
        Retell->>WF2: POST /webhook/triage/submit (structured intake + transcript + recording_url)
        WF2->>DB: Idempotency check on call_id
        Note over WF2: Deterministic JS Rules Engine<br/>(Gate 0..4 -> LIFE_SAFETY / REJECTED / P1 / P2 / P3)
        WF2->>DB: Upsert finalized ticket + link mid-call photos
        WF2->>Caller: Twilio SMS confirmation (ticket # + next step)

        alt Urgency == P1 AND dispatch_on_call == true
            WF2->>WF3: Trigger Escalation Ladder (ticket_id)
            WF3->>DB: Fetch active on-call roster (ORDER BY on_call_priority ASC)
            WF3->>Tech1: SMS alert + summary + photos + 1-click /api/ack link
            WF3->>DB: Log alert_sent (step 1)
            Note over WF3: Wait ESCALATION_TIMEOUT_SEC (120s prod / 1-2s test)
            WF3->>DB: Re-check ticket.status
            alt Tech 1 Timed Out
                WF3->>DB: Log timeout (step 1)
                WF3->>Tech2: SMS alert + summary + photos + 1-click /api/ack link
                WF3->>DB: Log alert_sent (step 2)
                Tech2->>Web: GET/POST /api/ack?ticket_id=...&tech_id=...&sig=...
                Web->>DB: Atomic claim_ticket() -> status = 'claimed'
                Web-->>Tech2: Job claimed confirmation + customer contact
                WF3->>DB: Re-check ticket.status == 'claimed' -> Stop Loop
            else All Techs Timed Out
                WF3->>DB: Update status = 'ops_escalated'
                WF3->>Ops: Critical SMS/Webhook fallback alert
            end
        else P2 / P3 / LIFE_SAFETY
            WF2->>DB: Log suppressed_non_p1 or suppressed_life_safety
            Note over WF2: Zero on-call technician wakeups
        end
    end
```

---

## 3. Webhook & HTTP Endpoints

| Component | Method & Path | Auth Mechanism | SLA / Behavior |
| :--- | :--- | :--- | :--- |
| **WF01 (Area Check)** | `POST /webhook/midcall/check-service-area` | `x-webhook-secret` header (or HMAC-SHA256 `x-signature`) | `<300ms`; pure JS, zero DB round-trips |
| **WF01 (Photo SMS)** | `POST /webhook/midcall/send-photo-link` | `x-webhook-secret` header | Idempotent on `call_id`; creates `pending_intake` ticket + sends SMS |
| **WF02 (Triage Sync)** | `POST /webhook/triage/submit` | `x-webhook-secret` or Retell signature | Idempotent on `call_id`; runs deterministic P1/P2/P3 engine; triggers WF03 on P1 |
| **WF03 (Escalation)** | `POST /webhook/escalation/start` | `x-webhook-secret` header | Async ladder loop; stops immediately once `status === 'claimed'` |
| **Web (Photo UI)** | `GET /upload?token=<signed>` | Expiring HMAC-SHA256 query token | Mobile-first 1–3 photo uploader; zero login |
| **Web (Photo API)** | `POST /api/upload?token=<signed>` | Expiring HMAC-SHA256 query token | Validates MIME/size, saves up to 3 images, links to `ticket_id` & `call_id` |
| **Web (1-Click Ack)** | `GET` / `POST /api/ack?ticket_id=...&tech_id=...&sig=...` | Expiring HMAC-SHA256 signature | Atomic claim (`claim_ticket`); rejects duplicate claims safely |
| **Web (Board UI)** | `GET /dispatch` | Internal / optional bearer token | Live color-coded P1/P2/P3 board with transcript, photos, escalation timeline & 1-click Accept |
| **Web (Board API)** | `GET /api/tickets`, `POST /api/tickets/:id/claim`, `GET /api/health` | Same-origin / secret header | Powers live polling in `/dispatch` and automated test verification |

> **Local Simulation Mirror:** In `SIMULATION_MODE=true`, `web-app/server.js` also mounts `/webhook/midcall/check-service-area`, `/webhook/midcall/send-photo-link`, `/webhook/triage/submit`, `/webhook/midcall/warm-transfer`, and `/webhook/escalation/start` using the exact same deterministic engine (`web-app/lib/triage-engine.js`) and contracts as the n8n workflows—enabling full end-to-end validation with zero telephony or LLM credits.

---

## 4. Shared JSON Payload Contracts

### 4.1 `check_service_area` (Tool 1 -> WF01)
**Request:**
```json
{
  "call_id": "call_retell_9001",
  "zip_code": "10001",
  "job_type": "plumbing",
  "timestamp_iso": "2026-11-29T22:15:00-05:00"
}
```
**Response (`200 OK`):**
```json
{
  "eligible": true,
  "normalized_zip": "10001",
  "normalized_trade": "plumbing",
  "reason": "ok",
  "is_after_hours": true,
  "emergency_fee_usd": 149,
  "spoken_guidance": "ZIP code 10001 is in our plumbing service area. Because it is after hours, a $149 emergency dispatch fee applies for immediate P1 dispatch—confirm verbal approval before dispatching."
}
```

### 4.2 `send_photo_upload_link` (Tool 2 -> WF01)
**Request:**
```json
{
  "call_id": "call_retell_9001",
  "phone": "+15552345678",
  "caller_name": "Marcus Vance"
}
```
**Response (`200 OK`):**
```json
{
  "sent": true,
  "ticket_id": "2c87b0b1-13a2-4a22-91b7-112233445566",
  "ticket_number": "EMG-2026-0001",
  "upload_url": "https://dispatch.example.com/upload?token=eyJ...",
  "sms_message_id": "SM_sim_0001",
  "spoken_confirmation": "I just texted a secure photo upload link to your phone. You can snap up to three quick photos right now while we stay on the line."
}
```

### 4.3 `submit_triage_ticket` (Tool 3 & Post-Call Webhook -> WF02)
**Request:**
```json
{
  "call_id": "call_retell_9001",
  "caller_name": "Marcus Vance",
  "caller_phone": "+15552345678",
  "service_address": "412 W 28th St, Apt 4B",
  "service_zip": "10001",
  "property_type": "residential",
  "trade_category": "plumbing",
  "issue_summary": "Main cold-water supply pipe burst under kitchen sink; water pouring across floor and shutoff valve is seized.",
  "severity_flags": {
    "gas_smell": false,
    "fire_or_smoke": false,
    "electrical_arcing": false,
    "co_alarm": false,
    "active_flooding": true,
    "shutoff_inaccessible": true,
    "sewage_backup": false,
    "no_heat_freezing": false,
    "no_ac_extreme_heat": false,
    "total_water_loss": false,
    "commercial_shutdown": false,
    "contained_leak": false,
    "no_hot_water": false,
    "single_fixture_clog": false,
    "partial_hvac_issue": false
  },
  "is_after_hours": true,
  "emergency_fee_approved": true,
  "life_safety_hard_stop": false,
  "whisper_summary": "P1 burst kitchen supply pipe at 412 W 28th St, shutoff seized, $149 fee approved, 1 photo attached.",
  "recording_url": "https://recordings.example.com/call_retell_9001.mp3",
  "transcript": "Agent: Apex Emergency Dispatch... Caller: My pipe burst under the sink..."
}
```
**Response (`200 OK`):**
```json
{
  "ok": true,
  "idempotent_replay": false,
  "ticket_id": "2c87b0b1-13a2-4a22-91b7-112233445566",
  "ticket_number": "EMG-2026-0001",
  "urgency_tier": "P1",
  "priority_score": 195,
  "status": "new",
  "dispatch_on_call": true,
  "classification_reasons": [
    "active_flooding (+100)",
    "shutoff_inaccessible (+95)",
    "after_hours_fee_approved"
  ],
  "photos_linked": 1,
  "escalation_triggered": true
}
```

### 4.4 `request_warm_transfer` (Tool 4 -> WF01 / Voice Platform)
**Request:**
```json
{
  "call_id": "call_retell_9001",
  "ticket_id": "2c87b0b1-13a2-4a22-91b7-112233445566",
  "whisper_summary": "P1 burst pipe at 412 W 28th St, active flooding, shutoff stuck, $149 fee approved."
}
```
**Response (`200 OK`):**
```json
{
  "transfer_allowed": true,
  "target_number": "+15550100001",
  "technician_name": "Devon Brooks",
  "whisper_summary": "P1 burst pipe at 412 W 28th St, active flooding, shutoff stuck, $149 fee approved.",
  "reason": "ok"
}
```

---

## 5. Security, Idempotency & Failure-Mode Guarantees

1. **Zero LLM Classification:** Urgency (`LIFE_SAFETY`, `P1`, `P2`, `P3`, `REJECTED`), geofencing, and escalation routing execute purely in deterministic JavaScript. A defense-in-depth regex keyword scanner also inspects `issue_summary` and `transcript` for life-safety hazards even if the LLM misses a boolean flag.
2. **Idempotency (`call_id`):** `tickets.call_id` is `UNIQUE`. Duplicate webhook deliveries return `200 OK` with `idempotent_replay: true` without duplicating tickets, SMS notifications, or escalation loops.
3. **Signed Short-Lived Tokens:** Both `/upload?token=...` and `/api/ack?...&sig=...` use HMAC-SHA256 signatures with expiration timestamps (`crypto.timingSafeEqual`) so no unauthenticated actor can spoof photo uploads or claim jobs.
4. **Atomic Job Claiming:** `claim_ticket()` updates a ticket only `WHERE id = p_ticket_id AND status IN ('new', 'escalating') AND assigned_tech_id IS NULL`. Race conditions between Tech 1 and Tech 2 cleanly reject the second claim and log `claim_rejected_already_taken`.
