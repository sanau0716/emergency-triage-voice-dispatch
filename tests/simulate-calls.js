/**
 * Local Zero-Credit End-to-End Simulation & Verification Suite
 * Validates all 5 required edge cases + webhook auth + idempotency + atomic double-claim protection + JSON artifacts.
 *
 * Usage:
 *   node tests/simulate-calls.js            # Isolated ephemeral run (clean temp storage)
 *   node tests/simulate-calls.js --persist  # Also populates web-app/data/dispatch-db.json so /dispatch shows all 5 cases
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createApp } from '../web-app/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PAYLOADS = JSON.parse(fs.readFileSync(path.join(__dirname, 'mock-payloads.json'), 'utf8'));
const PERSIST_MODE = process.argv.includes('--persist');

// Valid 1x1 transparent PNG bytes (no external image file required)
const SAMPLE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const TEST_WEBHOOK_SECRET = 'test-webhook-secret-local-sim';
const TEST_SIGNING_SECRET = 'test-hmac-signing-secret-local-sim';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForCondition(fn, { timeoutMs = 4000, intervalMs = 40 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function runSuite() {
  // Configure deterministic test env
  process.env.WEBHOOK_SHARED_SECRET = TEST_WEBHOOK_SECRET;
  process.env.TOKEN_SIGNING_SECRET = TEST_SIGNING_SECRET;
  process.env.ALLOWED_ZIPS = '1200,1630,1634,1550,1100,10001,10002,10003,10011,10014';
  process.env.SUPPORTED_TRADES = 'plumbing,hvac';
  process.env.BUSINESS_TIMEZONE = 'Asia/Manila';
  process.env.AFTER_HOURS_FEE_USD = '149';
  process.env.SIMULATION_MODE = 'true';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';

  const tempDir = PERSIST_MODE ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-sim-'));
  const dataFile = PERSIST_MODE
    ? path.join(PROJECT_ROOT, 'web-app', 'data', 'dispatch-db.json')
    : path.join(tempDir, 'dispatch-db.json');
  const uploadsDir = PERSIST_MODE
    ? path.join(PROJECT_ROOT, 'web-app', 'uploads')
    : path.join(tempDir, 'uploads');

  const { app, store, escalationRunner, setPublicBaseUrl } = createApp({
    dataFile,
    uploadsDir,
    persistLocal: true,
    simulationMode: true,
    escalationTimeoutSec: 0.35 // 350ms fast timer so Tech 1 timeout -> Tech 2 cascade completes quickly
  });

  if (PERSIST_MODE) {
    store.resetLocal();
  }

  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  setPublicBaseUrl(baseUrl);

  const authHeaders = {
    'Content-Type': 'application/json',
    'x-webhook-secret': TEST_WEBHOOK_SECRET
  };

  const results = [];
  async function runCase(name, fn) {
    const t0 = performance.now();
    try {
      const detail = await fn();
      const ms = Math.round(performance.now() - t0);
      results.push({ name, passed: true, ms, detail });
      console.log(`  [PASS] ${name} (${ms}ms) — ${detail}`);
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      results.push({ name, passed: false, ms, error: err.message });
      console.error(`  [FAIL] ${name} (${ms}ms) — ${err.message}`);
    }
  }

  console.log('\n======================================================================');
  console.log(' Emergency Triage & Field Dispatch Voice AI — Local Simulation Suite');
  console.log(` Server: ${baseUrl} | Mode: ${PERSIST_MODE ? 'persist-demo' : 'isolated-temp'}`);
  console.log('======================================================================\n');

  try {
    // -----------------------------------------------------------------------
    // PRE-FLIGHT: Auth Guard & Static Workflow JSON Integrity
    // -----------------------------------------------------------------------
    await runCase('Pre-Flight: Webhook Auth & n8n/Retell JSON Validation', async () => {
      const badAuth = await fetch(`${baseUrl}/webhook/midcall/check-service-area`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'wrong-secret' },
        body: JSON.stringify({ zip_code: '10001', job_type: 'plumbing' })
      });
      assert.equal(badAuth.status, 401, 'Expected 401 on bad webhook secret');

      const jsonFiles = [
        'voice-agent/tools-schema.json',
        'n8n-workflows/midcall-tools.json',
        'n8n-workflows/triage-dispatch.json',
        'n8n-workflows/escalation-ladder.json'
      ];
      for (const rel of jsonFiles) {
        const parsed = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8'));
        assert.ok(parsed, `Invalid JSON in ${rel}`);
        if (rel.startsWith('n8n-workflows/')) {
          assert.ok(Array.isArray(parsed.nodes) && parsed.nodes.length >= 6, `${rel} missing nodes`);
          assert.ok(parsed.connections && typeof parsed.connections === 'object', `${rel} missing connections`);
          const nodeNames = new Set(parsed.nodes.map((n) => n.name));
          for (const [src, cfg] of Object.entries(parsed.connections)) {
            assert.ok(nodeNames.has(src), `${rel}: connection source "${src}" not found in nodes`);
            for (const branch of cfg.main || []) {
              for (const edge of branch || []) {
                assert.ok(nodeNames.has(edge.node), `${rel}: connection target "${edge.node}" not found in nodes`);
              }
            }
          }
        }
      }
      return '401 auth enforced; all 4 JSON configs parsed & node graphs verified';
    });

    // -----------------------------------------------------------------------
    // CASE 1: Life-Safety Gas Leak Hard-Stop
    // -----------------------------------------------------------------------
    await runCase('Case 1: Life-Safety Gas Leak (Hard-Stop & Zero Tech Dispatch)', async () => {
      const res = await fetch(`${baseUrl}/webhook/triage/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case1_life_safety_gas_leak.triage_payload)
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.urgency_tier, 'LIFE_SAFETY');
      assert.equal(body.status, 'life_safety_aborted');
      assert.equal(body.life_safety_hard_stop, true);
      assert.equal(body.dispatch_on_call, false);
      assert.equal(body.escalation_triggered, false);

      // Verify warm transfer is strictly blocked for life-safety tickets
      const transferRes = await fetch(`${baseUrl}/webhook/midcall/warm-transfer`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ ticket_id: body.ticket_id, whisper_summary: 'should be blocked' })
      });
      const transferBody = await transferRes.json();
      assert.equal(transferBody.transfer_allowed, false);
      assert.equal(transferBody.reason, 'blocked_life_safety');

      // Verify zero technician SMS alerts and suppressed_life_safety audit log
      const outbox = store.getOutboxSms(body.ticket_id);
      assert.equal(outbox.length, 0, 'Expected zero SMS dispatches for life-safety abort');
      const logs = await store.getEscalationLogs(body.ticket_id);
      assert.ok(logs.some((l) => l.action === 'suppressed_life_safety'), 'Missing suppressed_life_safety log');

      return `Ticket ${body.ticket_number} -> LIFE_SAFETY, hard_stop=true, 0 tech SMS, transfer blocked`;
    });

    // -----------------------------------------------------------------------
    // CASE 2: Out-of-Area ZIP Code Polite Rejection
    // -----------------------------------------------------------------------
    await runCase('Case 2: Out-of-Area ZIP Code (<300ms Rejection Before Triage)', async () => {
      const t0 = performance.now();
      const areaRes = await fetch(`${baseUrl}/webhook/midcall/check-service-area`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case2_out_of_area_zip.service_area_check)
      });
      const roundtripMs = performance.now() - t0;
      assert.equal(areaRes.status, 200);
      const area = await areaRes.json();

      assert.equal(area.eligible, false);
      assert.equal(area.reason, 'zip_out_of_service_area');
      assert.ok(area.spoken_guidance.includes('8000'), 'Spoken guidance should reference rejected postal code');
      assert.ok(roundtripMs < 300, `Expected <300ms geofence check, got ${roundtripMs.toFixed(1)}ms`);

      // Defense-in-depth: even if triage submit is called, engine still rejects out-of-area
      const triageRes = await fetch(`${baseUrl}/webhook/triage/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case2_out_of_area_zip.triage_payload)
      });
      const triage = await triageRes.json();
      assert.equal(triage.urgency_tier, 'REJECTED');
      assert.equal(triage.status, 'out_of_area');
      assert.equal(triage.escalation_triggered, false);
      assert.equal(store.getOutboxSms(triage.ticket_id).length, 0);

      return `Postal code 8000 rejected in ${roundtripMs.toFixed(1)}ms; ticket=${triage.ticket_number}, status=out_of_area`;
    });

    // -----------------------------------------------------------------------
    // CASE 3: P1 Emergency — Tech 1 Times Out -> Tech 2 Claims via Signed /api/ack
    // -----------------------------------------------------------------------
    await runCase('Case 3: P1 Emergency — Tech 1 Timeout Cascades & Tech 2 Claims', async () => {
      const triageRes = await fetch(`${baseUrl}/webhook/triage/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case3_p1_escalation_tech1_timeout_tech2_claims.triage_payload)
      });
      assert.equal(triageRes.status, 200);
      const triage = await triageRes.json();

      assert.equal(triage.urgency_tier, 'P1');
      assert.equal(triage.dispatch_on_call, true);
      assert.equal(triage.escalation_triggered, true);

      // Wait for Tech 1 timeout and Step 2 alert sent to Tech 2 (Elena Morales)
      const tech2Sms = await waitForCondition(() => {
        const msgs = store.getOutboxSms(triage.ticket_id);
        return msgs.find((m) => m.type === 'tech_escalation_alert' && m.metadata?.step_number === 2);
      }, { timeoutMs: 3000 });

      const logsBeforeClaim = await store.getEscalationLogs(triage.ticket_id);
      assert.ok(
        logsBeforeClaim.some((l) => l.action === 'alert_sent' && l.step_number === 1),
        'Expected Step 1 alert_sent for Tech 1'
      );
      assert.ok(
        logsBeforeClaim.some((l) => l.action === 'timeout' && l.step_number === 1),
        'Expected Step 1 timeout for Tech 1'
      );
      assert.ok(tech2Sms.metadata?.ack_url, 'Expected signed 1-click ack_url in Tech 2 SMS');

      // Tech 2 clicks 1-click Accept link
      const ackRes = await fetch(tech2Sms.metadata.ack_url, {
        headers: { Accept: 'application/json' }
      });
      assert.equal(ackRes.status, 200);
      const ackBody = await ackRes.json();
      assert.equal(ackBody.claimed, true);
      assert.equal(ackBody.ticket_status, 'claimed');
      assert.equal(ackBody.ticket.assigned_technician.name, 'Elena Morales');

      // Verify duplicate late click by Tech 1 is atomically rejected (409)
      const tech1Sms = store
        .getOutboxSms(triage.ticket_id)
        .find((m) => m.type === 'tech_escalation_alert' && m.metadata?.step_number === 1);
      const lateClick = await fetch(tech1Sms.metadata.ack_url, {
        headers: { Accept: 'application/json' }
      });
      assert.equal(lateClick.status, 409, 'Late claim by Tech 1 must return 409 Conflict');

      // Wait briefly to prove escalation loop stopped and did NOT wake Ops Manager
      await sleep(500);
      const opsAlerts = store
        .getOutboxSms(triage.ticket_id)
        .filter((m) => m.type === 'ops_fallback_alert');
      assert.equal(opsAlerts.length, 0, 'Escalation loop should stop after Tech 2 claim without alerting Ops');

      return `${triage.ticket_number} -> Tech 1 timed out -> Elena Morales claimed via /api/ack; late claim blocked (409)`;
    });

    // -----------------------------------------------------------------------
    // CASE 4: P1 Emergency With Mid-Call Photo Upload + Idempotency Replay
    // -----------------------------------------------------------------------
    await runCase('Case 4: P1 Emergency With Mid-Call Photo Upload & Idempotency', async () => {
      // 4A: Check service area
      const areaRes = await fetch(`${baseUrl}/webhook/midcall/check-service-area`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case4_p1_with_midcall_photo_upload.service_area_check)
      });
      const area = await areaRes.json();
      assert.equal(area.eligible, true);
      assert.equal(area.is_after_hours, true);
      assert.equal(area.emergency_fee_usd, 149);

      // 4B: Send mid-call photo upload link SMS
      const linkRes = await fetch(`${baseUrl}/webhook/midcall/send-photo-link`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case4_p1_with_midcall_photo_upload.photo_link_request)
      });
      assert.equal(linkRes.status, 200);
      const linkBody = await linkRes.json();
      assert.equal(linkBody.sent, true);
      assert.ok(linkBody.upload_url.includes('/upload?token='));

      // 4C: Validate upload token & upload 1 PNG photo (zero login)
      const valRes = await fetch(`${baseUrl}/api/upload/validate?token=${encodeURIComponent(linkBody.token)}`);
      assert.equal(valRes.status, 200);
      const valBody = await valRes.json();
      assert.equal(valBody.remaining_slots, 3);

      const form = new FormData();
      form.append('photos', new Blob([SAMPLE_PNG_BYTES], { type: 'image/png' }), 'burst-kitchen-pipe.png');
      const upRes = await fetch(`${baseUrl}/api/upload?token=${encodeURIComponent(linkBody.token)}`, {
        method: 'POST',
        body: form
      });
      assert.equal(upRes.status, 201);
      const upBody = await upRes.json();
      assert.equal(upBody.uploaded_count, 1);
      assert.equal(upBody.total_photos, 1);

      // Verify uploaded photo is actually retrievable
      const imgFetch = await fetch(upBody.photos[0].public_url);
      assert.equal(imgFetch.status, 200);
      assert.equal(imgFetch.headers.get('content-type'), 'image/png');

      // 4D: Submit finalized P1 triage ticket with same call_id
      const triageRes = await fetch(`${baseUrl}/webhook/triage/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case4_p1_with_midcall_photo_upload.triage_payload)
      });
      assert.equal(triageRes.status, 200);
      const triage = await triageRes.json();
      assert.equal(triage.ticket_id, linkBody.ticket_id, 'Should update same pending ticket by call_id');
      assert.equal(triage.urgency_tier, 'P1');
      assert.equal(triage.photos_linked, 1);
      assert.equal(triage.escalation_triggered, true);

      // Verify Tech 1 SMS includes attached photo URL
      const tech1Alert = await waitForCondition(() =>
        store
          .getOutboxSms(triage.ticket_id)
          .find((m) => m.type === 'tech_escalation_alert' && m.metadata?.step_number === 1)
      );
      assert.ok(tech1Alert.body.includes(upBody.photos[0].public_url), 'Tech SMS alert must include uploaded photo link');

      // Claim by Tech 1 so loop terminates cleanly
      const claimRes = await fetch(tech1Alert.metadata.ack_url, { headers: { Accept: 'application/json' } });
      assert.equal(claimRes.status, 200);

      // 4E: Idempotency check — duplicate webhook submission with same call_id must NOT re-dispatch
      const replayRes = await fetch(`${baseUrl}/webhook/triage/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case4_p1_with_midcall_photo_upload.triage_payload)
      });
      const replay = await replayRes.json();
      assert.equal(replay.idempotent_replay, true);
      assert.equal(replay.escalation_triggered, false);

      return `${triage.ticket_number} -> 1 photo uploaded mid-call, attached to ticket & tech SMS, idempotent replay safe`;
    });

    // -----------------------------------------------------------------------
    // CASE 5: P3 Routine Request Booked for Next Business Day (No On-Call Wakeup)
    // -----------------------------------------------------------------------
    await runCase('Case 5: P3 Routine Request (Next Business Day, Zero On-Call Wakeup)', async () => {
      const areaRes = await fetch(`${baseUrl}/webhook/midcall/check-service-area`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case5_p3_routine_next_business_day.service_area_check)
      });
      const area = await areaRes.json();
      assert.equal(area.eligible, true);

      const triageRes = await fetch(`${baseUrl}/webhook/triage/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(PAYLOADS.case5_p3_routine_next_business_day.triage_payload)
      });
      assert.equal(triageRes.status, 200);
      const triage = await triageRes.json();

      assert.equal(triage.urgency_tier, 'P3');
      assert.equal(triage.status, 'scheduled');
      assert.equal(triage.dispatch_on_call, false);
      assert.equal(triage.escalation_triggered, false);

      const outbox = store.getOutboxSms(triage.ticket_id);
      const callerSms = outbox.filter((m) => m.type === 'caller_confirmation_p3');
      const techSms = outbox.filter((m) => m.type === 'tech_escalation_alert' || m.type === 'ops_fallback_alert');
      assert.equal(callerSms.length, 1, 'Expected 1 caller booking confirmation SMS');
      assert.ok(callerSms[0].body.toLowerCase().includes('next business day'));
      assert.equal(techSms.length, 0, 'Expected ZERO technician or ops alerts for P3 routine ticket');

      const logs = await store.getEscalationLogs(triage.ticket_id);
      assert.ok(logs.some((l) => l.action === 'suppressed_non_p1'), 'Missing suppressed_non_p1 log');

      return `${triage.ticket_number} -> P3 scheduled, caller SMS sent, 0 on-call staff woken`;
    });

    // -----------------------------------------------------------------------
    // EXTRA RESILIENCE CHECK: Ops Fallback, Fee-Declined P2 Downgrade, Regex Hard-Stop & Web UI Routes
    // -----------------------------------------------------------------------
    await runCase('Resilience: Ops Fallback, Fee-Decline Gate, Regex Guard & UI Routes', async () => {
      // 1. Web UI pages serve cleanly
      const [upHtml, dispHtml] = await Promise.all([
        fetch(`${baseUrl}/upload`).then((r) => r.status),
        fetch(`${baseUrl}/dispatch`).then((r) => r.status)
      ]);
      assert.equal(upHtml, 200, '/upload should return 200');
      assert.equal(dispHtml, 200, '/dispatch should return 200');

      // 2. Defense-in-depth regex life-safety guard (even when LLM forgets boolean flags)
      const stealthGas = await fetch(`${baseUrl}/webhook/triage/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          call_id: 'call_sim_006_regex_guard',
          caller_phone: '+15553000006',
          service_zip: '10001',
          trade_category: 'hvac',
          issue_summary: 'Caller says there is a strong rotten egg odor coming from the heater.',
          severity_flags: { gas_smell: false, active_flooding: true },
          life_safety_hard_stop: false
        })
      }).then((r) => r.json());
      assert.equal(stealthGas.urgency_tier, 'LIFE_SAFETY');
      assert.equal(stealthGas.life_safety_hard_stop, true);
      assert.equal(stealthGas.escalation_triggered, false);

      // 3. After-hours P1 fee declined -> downgraded to P2 without waking on-call techs
      const feeDeclined = await fetch(`${baseUrl}/webhook/triage/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          call_id: 'call_sim_007_fee_declined',
          caller_name: 'Owen Park',
          caller_phone: '+15553000007',
          service_address: '90 Hudson St',
          service_zip: '10014',
          property_type: 'residential',
          trade_category: 'plumbing',
          issue_summary: 'Total loss of cold water in apartment.',
          severity_flags: { total_water_loss: true },
          is_after_hours: true,
          emergency_fee_approved: false,
          life_safety_hard_stop: false
        })
      }).then((r) => r.json());
      assert.equal(feeDeclined.urgency_tier, 'P2');
      assert.equal(feeDeclined.escalation_triggered, false);

      // 4. All techs time out -> Ops Manager critical fallback
      const allTimeout = await fetch(`${baseUrl}/webhook/triage/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          call_id: 'call_sim_008_ops_fallback',
          caller_name: 'Nora Vance',
          caller_phone: '+15553000008',
          service_address: '55 Perry St',
          service_zip: '10014',
          property_type: 'residential',
          trade_category: 'hvac',
          issue_summary: 'Furnace completely dead and indoor temp dropping below freezing.',
          severity_flags: { no_heat_freezing: true },
          is_after_hours: true,
          emergency_fee_approved: true,
          life_safety_hard_stop: false
        })
      }).then((r) => r.json());
      assert.equal(allTimeout.urgency_tier, 'P1');

      const opsSms = await waitForCondition(
        () => store.getOutboxSms(allTimeout.ticket_id).find((m) => m.type === 'ops_fallback_alert'),
        { timeoutMs: 3000 }
      );
      assert.ok(opsSms.body.includes('CRITICAL OPS FALLBACK'));
      const finalTicket = await store.getTicketById(allTimeout.ticket_id);
      assert.equal(finalTicket.status, 'ops_escalated');

      return '/upload & /dispatch 200; regex life-safety caught; fee-decline -> P2; all-tech timeout -> Ops Manager';
    });
  } finally {
    await escalationRunner.stopAll();
    if (PERSIST_MODE) {
      const targetPort = Number(process.env.PORT || 3080);
      const targetBase = `http://localhost:${targetPort}`;
      for (const photo of store.state.ticket_photos) {
        photo.public_url = photo.public_url.replace(baseUrl, targetBase);
      }
      for (const msg of store.state.sms_outbox) {
        msg.body = msg.body.replaceAll(baseUrl, targetBase);
        if (msg.metadata?.upload_url) msg.metadata.upload_url = msg.metadata.upload_url.replace(baseUrl, targetBase);
        if (msg.metadata?.ack_url) msg.metadata.ack_url = msg.metadata.ack_url.replace(baseUrl, targetBase);
        if (msg.metadata?.button_url) msg.metadata.button_url = msg.metadata.button_url.replace(baseUrl, targetBase);
      }
      store._saveLocalFile();
    }
    await new Promise((resolve) => server.close(resolve));
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;

  console.log('\n======================================================================');
  console.log(` SUMMARY: ${passedCount}/${results.length} checks passed | ${failedCount} failed`);
  console.log('======================================================================\n');

  if (failedCount > 0) {
    process.exitCode = 1;
  }
}

runSuite().catch((err) => {
  console.error('Fatal test suite error:', err);
  process.exitCode = 1;
});
