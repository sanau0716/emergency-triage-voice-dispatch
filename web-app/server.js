/**
 * Lightweight Express Web App & Local n8n/Twilio Simulation Server
 * Routes:
 *   GET  /upload?token=...             -> Mobile-first caller photo intake (1-3 photos, zero login)
 *   GET  /dispatch                     -> Live Dispatch Board (P1/P2/P3 color-coded, photos, transcript, 1-click Accept)
 *   GET  /api/ack?ticket_id=...        -> 1-click signed technician claim link (from SMS alert)
 *   POST /api/upload?token=...         -> Multipart image upload linked to ticket_id & call_id
 *   GET  /api/tickets                  -> Dispatch board feed
 *   POST /api/tickets/:id/claim        -> Dispatch board 1-click Accept Job
 *   POST /webhook/midcall/* & /triage/submit & /escalation/start -> Authenticated local mirror of WF01-WF03
 */
import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkServiceArea,
  classifyTicket,
  getEngineConfig,
  normalizeTriagePayload
} from './lib/triage-engine.js';
import {
  signUploadToken,
  verifyAckParams,
  verifyUploadToken,
  verifyWebhookSecret
} from './lib/tokens.js';
import { DispatchStore } from './lib/store.js';
import { EscalationRunner } from './lib/escalation-runner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_UPLOADS_DIR = path.join(__dirname, 'uploads');

const ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif'
]);

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif'
};

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function createApp(options = {}) {
  const app = express();
  const uploadsDir = options.uploadsDir ?? DEFAULT_UPLOADS_DIR;
  fs.mkdirSync(uploadsDir, { recursive: true });

  const store = options.store ?? new DispatchStore({
    persistLocal: options.persistLocal ?? true,
    dataFile: options.dataFile
  });

  let runtimePublicBaseUrl = options.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? 'http://localhost:3080';
  const getPublicBaseUrl = () => runtimePublicBaseUrl;
  const setPublicBaseUrl = (url) => { runtimePublicBaseUrl = url; };

  const getTimeoutSec = () => Number(options.escalationTimeoutSec ?? process.env.ESCALATION_TIMEOUT_SEC ?? 120);
  const isSimulationMode = () =>
    options.simulationMode !== undefined
      ? Boolean(options.simulationMode)
      : String(process.env.SIMULATION_MODE ?? 'true').toLowerCase() !== 'false';

  async function sendCallerEmail({ to, subject, html, textBody, ticket_id = null, type = 'general', metadata = {} }) {
    const relayUrl = process.env.SMTP_RELAY_WEBHOOK_URL || '';
    if (!isSimulationMode() && relayUrl && to) {
      const res = await fetch(relayUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to, subject, html, text: textBody })
      });
      if (!res.ok) {
        throw new Error(`Email relay error (${res.status}): ${await res.text()}`);
      }
      return { id: `email_live_${Date.now()}`, simulated: false };
    }

    const logged = store.recordOutboxSms({
      channel: 'email',
      to,
      subject,
      body: textBody || html,
      ticket_id,
      type,
      metadata
    });
    return { id: logged.id, simulated: true };
  }

  async function sendTelegram({ chatId, text, buttonText, buttonUrl, ticket_id = null, type = 'general', metadata = {} }) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN || '';
    const canSendLive =
      !isSimulationMode() &&
      botToken &&
      !botToken.includes('replace-with') &&
      chatId;

    if (canSendLive) {
      const payload = {
        chat_id: chatId,
        text,
        parse_mode: 'HTML'
      };
      if (buttonText && buttonUrl) {
        payload.reply_markup = {
          inline_keyboard: [[{ text: buttonText, url: buttonUrl }]]
        };
      }
      const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(`Telegram Bot error (${res.status}): ${json.description || JSON.stringify(json)}`);
      }
      return { id: String(json.result?.message_id || Date.now()), simulated: false };
    }

    const logged = store.recordOutboxSms({
      channel: 'telegram',
      to: String(chatId || ''),
      body: text,
      ticket_id,
      type,
      metadata: { ...metadata, button_text: buttonText, button_url: buttonUrl }
    });
    return { id: logged.id, simulated: true };
  }

  const escalationRunner = new EscalationRunner({
    store,
    sendTelegram,
    getPublicBaseUrl,
    getTimeoutSec
  });

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = MIME_EXT[file.mimetype] || '.jpg';
      cb(null, `photo_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`);
    }
  });

  const upload = multer({
    storage,
    limits: { files: 3, fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      if (ALLOWED_MIME.has(file.mimetype)) cb(null, true);
      else cb(new Error(`Unsupported image type: ${file.mimetype}`));
    }
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use('/uploads', express.static(uploadsDir));

  // --- Pages ---
  app.get('/', (_req, res) => res.redirect('/dispatch'));
  app.get('/upload', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'upload.html')));
  app.get('/dispatch', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'dispatch.html')));

  // --- Health & Metadata ---
  app.get('/api/health', (_req, res) => {
    const cfg = getEngineConfig();
    res.json({
      ok: true,
      store_mode: store.getMode(),
      simulation_mode: isSimulationMode(),
      company_name: cfg.companyName,
      allowed_zips: cfg.allowedZips,
      supported_trades: cfg.supportedTrades,
      after_hours_fee_usd: cfg.afterHoursFeeUsd,
      escalation_timeout_sec: getTimeoutSec()
    });
  });

  // --- Caller Photo Intake APIs ---
  app.get('/api/upload/validate', async (req, res) => {
    const verification = verifyUploadToken(req.query.token);
    if (!verification.valid) {
      return res.status(401).json({ ok: false, error: verification.error });
    }
    const ticket = await store.getTicketById(verification.ticket_id);
    if (!ticket) {
      return res.status(404).json({ ok: false, error: 'Ticket record not found' });
    }
    const photos = await store.getPhotosByTicketId(ticket.id);
    return res.json({
      ok: true,
      ticket_id: ticket.id,
      ticket_number: ticket.ticket_number,
      caller_name: ticket.caller_name,
      existing_photos: photos.length,
      remaining_slots: Math.max(0, 3 - photos.length),
      company_name: getEngineConfig().companyName
    });
  });

  app.post('/api/upload', (req, res, next) => {
    const verification = verifyUploadToken(req.query.token || req.body?.token);
    if (!verification.valid) {
      return res.status(401).json({ ok: false, error: verification.error });
    }
    req.uploadToken = verification;
    upload.array('photos', 3)(req, res, (err) => {
      if (err) return res.status(400).json({ ok: false, error: err.message });
      next();
    });
  }, async (req, res) => {
    try {
      const { ticket_id, call_id } = req.uploadToken;
      const ticket = await store.getTicketById(ticket_id);
      if (!ticket) {
        return res.status(404).json({ ok: false, error: 'Ticket not found' });
      }
      const existingPhotos = await store.getPhotosByTicketId(ticket_id);
      const files = req.files || [];
      if (files.length === 0) {
        return res.status(400).json({ ok: false, error: 'Please select at least 1 photo to upload.' });
      }
      if (existingPhotos.length + files.length > 3) {
        for (const f of files) {
          fs.unlink(f.path, () => {});
        }
        return res.status(400).json({
          ok: false,
          error: `Maximum 3 photos allowed per ticket (${existingPhotos.length} already uploaded).`
        });
      }

      const baseUrl = getPublicBaseUrl().replace(/\/$/, '');
      const saved = [];
      for (const file of files) {
        const publicUrl = `${baseUrl}/uploads/${encodeURIComponent(file.filename)}`;
        const photo = await store.addPhoto({
          ticket_id,
          call_id,
          storage_path: file.filename,
          public_url: publicUrl,
          mime_type: file.mimetype,
          file_size_bytes: file.size
        });
        saved.push(photo);
      }

      return res.status(201).json({
        ok: true,
        ticket_id,
        ticket_number: ticket.ticket_number,
        uploaded_count: saved.length,
        total_photos: existingPhotos.length + saved.length,
        photos: saved
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // --- 1-Click Technician Ack (From Escalation SMS) ---
  async function handleAck(req, res) {
    const src = req.method === 'GET' ? req.query : { ...req.query, ...req.body };
    const { ticket_id, tech_id, exp, sig } = src;

    const check = verifyAckParams({ ticket_id, tech_id, exp, sig });
    if (!check.valid) {
      if (req.accepts('html') && !req.accepts('json') && req.method === 'GET') {
        return res.status(401).send(`<h2>Invalid or Expired Link</h2><p>${escapeHtml(check.error)}</p>`);
      }
      return res.status(401).json({ ok: false, claimed: false, error: check.error });
    }

    const result = await store.claimTicketAtomic(ticket_id, tech_id);
    if (result.claimed) {
      escalationRunner.notifyTicketClaimed(ticket_id);
    }
    const ticket = await store.getEnrichedTicket(ticket_id);

    const wantsHtml =
      req.method === 'GET' &&
      String(req.get('accept') || '').includes('text/html') &&
      !String(req.get('accept') || '').startsWith('application/json');

    if (wantsHtml) {
      const statusColor = result.claimed ? '#16a34a' : '#dc2626';
      const title = result.claimed ? 'Job Accepted — You Are Dispatched' : 'Job Already Claimed';
      return res.status(result.claimed ? 200 : 409).send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;padding:24px;max-width:520px;margin:0 auto;">
  <div style="background:#1e293b;border-radius:16px;padding:24px;border-top:6px solid ${statusColor};">
    <h1 style="margin:0 0 8px;font-size:22px;">${title}</h1>
    <p style="color:#cbd5e1;margin:0 0 16px;">${escapeHtml(result.message)}</p>
    ${ticket ? `<div style="background:#0f172a;border-radius:10px;padding:14px;font-size:14px;line-height:1.6;">
      <div><strong>Ticket:</strong> ${escapeHtml(ticket.ticket_number)} (${escapeHtml(ticket.urgency_tier)})</div>
      <div><strong>Caller:</strong> ${escapeHtml(ticket.caller_name)} &middot; ${escapeHtml(ticket.caller_phone)}</div>
      <div><strong>Address:</strong> ${escapeHtml(ticket.service_address)} ${escapeHtml(ticket.service_zip)}</div>
      <div><strong>Issue:</strong> ${escapeHtml(ticket.issue_summary)}</div>
    </div>` : ''}
    <p style="margin-top:18px;"><a href="/dispatch" style="color:#38bdf8;font-weight:600;">Open Live Dispatch Board &rarr;</a></p>
  </div>
</body></html>`);
    }

    return res.status(result.claimed ? 200 : 409).json({
      ok: result.claimed,
      ...result,
      ticket
    });
  }
  app.get('/api/ack', handleAck);
  app.post('/api/ack', handleAck);

  // --- Dispatch Board APIs ---
  app.get('/api/tickets', async (_req, res) => {
    const [tickets, technicians] = await Promise.all([
      store.listEnrichedTickets(),
      store.listTechnicians()
    ]);
    res.json({
      ok: true,
      mode: store.getMode(),
      simulation_mode: isSimulationMode(),
      tickets,
      technicians,
      sms_outbox: isSimulationMode() ? store.getOutboxSms() : []
    });
  });

  app.get('/api/tickets/:id', async (req, res) => {
    const ticket = await store.getEnrichedTicket(req.params.id);
    if (!ticket) return res.status(404).json({ ok: false, error: 'Ticket not found' });
    res.json({ ok: true, ticket });
  });

  app.post('/api/tickets/:id/claim', async (req, res) => {
    const techId = req.body?.tech_id;
    if (!techId) return res.status(400).json({ ok: false, error: 'tech_id is required' });
    const result = await store.claimTicketAtomic(req.params.id, techId);
    if (result.claimed) {
      escalationRunner.notifyTicketClaimed(req.params.id);
    }
    const ticket = await store.getEnrichedTicket(req.params.id);
    return res.status(result.claimed ? 200 : 409).json({ ok: result.claimed, ...result, ticket });
  });

  app.get('/api/outbox', (req, res) => {
    if (!isSimulationMode()) return res.status(403).json({ ok: false, error: 'Outbox only exposed in simulation mode' });
    res.json({ ok: true, messages: store.getOutboxSms(req.query.ticket_id || null) });
  });

  // =========================================================================
  // AUTHENTICATED WEBHOOK ENDPOINTS (Mirror of n8n WF01, WF02, WF03 for Local Testing)
  // =========================================================================
  function requireWebhookAuth(req, res, next) {
    if (!verifyWebhookSecret(req)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized webhook secret' });
    }
    next();
  }

  // WF01 Branch A: <300ms Service Area & Trade Check
  app.post('/webhook/midcall/check-service-area', requireWebhookAuth, (req, res) => {
    const started = performance.now();
    const result = checkServiceArea(req.body || {});
    const elapsedMs = Number((performance.now() - started).toFixed(2));
    res.json({ ...result, latency_ms: elapsedMs });
  });

  // WF01 Branch B: Mid-Call Photo Upload Link via Gmail / Email
  app.post('/webhook/midcall/send-photo-link', requireWebhookAuth, async (req, res) => {
    try {
      const callId = String(req.body?.call_id || `call_${Date.now()}`).trim();
      const email = String(req.body?.email || req.body?.caller_email || '').trim();
      const phone = String(req.body?.phone || req.body?.caller_phone || '').trim();
      const callerName = String(req.body?.caller_name || 'Customer').trim();
      if (!email && !phone) {
        return res.status(400).json({ sent: false, error: 'Missing required caller email (or phone)' });
      }

      const ticket = await store.upsertPendingTicket({
        call_id: callId,
        caller_name: callerName,
        caller_phone: phone || 'pending',
        caller_email: email
      });
      const token = signUploadToken({ ticket_id: ticket.id, call_id: callId });
      const uploadUrl = `${getPublicBaseUrl().replace(/\/$/, '')}/upload?token=${encodeURIComponent(token)}`;
      const company = getEngineConfig().companyName;

      const emailMsg = await sendCallerEmail({
        to: email || phone,
        subject: `[${company}] Upload Issue Photos — Ticket ${ticket.ticket_number}`,
        textBody: `${company}: Hi ${callerName}, tap here to upload 1-3 photos for ticket ${ticket.ticket_number} (no login needed): ${uploadUrl}`,
        html: `<p>Hi <strong>${escapeHtml(callerName)}</strong>, tap to upload 1-3 photos: <a href="${uploadUrl}">${uploadUrl}</a></p>`,
        ticket_id: ticket.id,
        type: 'photo_upload_link',
        metadata: { upload_url: uploadUrl, token }
      });

      return res.json({
        sent: true,
        channel: 'email',
        ticket_id: ticket.id,
        ticket_number: ticket.ticket_number,
        upload_url: uploadUrl,
        token,
        email_message_id: emailMsg.id,
        spoken_confirmation:
          'I just emailed a secure photo upload button to your inbox. You can tap it and snap up to three quick photos right now while we stay on the line.'
      });
    } catch (err) {
      return res.status(500).json({ sent: false, error: err.message });
    }
  });

  // WF01 Branch C: Warm Transfer Eligibility Guard
  app.post('/webhook/midcall/warm-transfer', requireWebhookAuth, async (req, res) => {
    const { ticket_id, whisper_summary = '' } = req.body || {};
    const ticket = await store.getTicketById(ticket_id);
    if (!ticket || ticket.life_safety_hard_stop || ticket.urgency_tier !== 'P1') {
      return res.json({
        transfer_allowed: false,
        reason: ticket?.life_safety_hard_stop ? 'blocked_life_safety' : 'not_p1_emergency',
        whisper_summary: ''
      });
    }
    const techs = await store.listTechnicians({ onCallOnly: true, role: 'tech' });
    const primary = techs[0];
    return res.json({
      transfer_allowed: true,
      target_number: primary?.phone || process.env.RETELL_WARM_TRANSFER_NUMBER || '',
      technician_name: primary?.name || 'On-Call Technician',
      whisper_summary: String(whisper_summary).slice(0, 240),
      reason: 'ok'
    });
  });

  // WF02: Idempotent Deterministic Triage & Ticket Sync
  app.post('/webhook/triage/submit', requireWebhookAuth, async (req, res) => {
    try {
      const normalized = normalizeTriagePayload(req.body || {});
      if (!normalized.call_id) {
        return res.status(400).json({ ok: false, error: 'Missing required call_id for idempotency' });
      }

      // Idempotency check: allow finalizing pending_intake, block duplicate finalized replays
      const existing = await store.findTicketByCallId(normalized.call_id);
      if (existing && existing.status !== 'pending_intake') {
        const photos = await store.getPhotosByTicketId(existing.id);
        return res.json({
          ok: true,
          idempotent_replay: true,
          ticket_id: existing.id,
          ticket_number: existing.ticket_number,
          urgency_tier: existing.urgency_tier,
          priority_score: existing.priority_score,
          status: existing.status,
          dispatch_on_call: existing.urgency_tier === 'P1' && !existing.life_safety_hard_stop,
          classification_reasons: existing.classification_reasons,
          photos_linked: photos.length,
          escalation_triggered: false
        });
      }

      const decision = classifyTicket(normalized);
      const savedTicket = await store.upsertFinalizedTicket({
        call_id: decision.call_id,
        status: decision.status,
        urgency_tier: decision.urgency_tier,
        priority_score: decision.priority_score,
        classification_reasons: decision.classification_reasons,
        trade_category: decision.trade_category,
        caller_name: decision.caller_name,
        caller_phone: decision.caller_phone,
        caller_email: decision.caller_email,
        service_address: decision.service_address,
        service_zip: decision.service_zip,
        property_type: decision.property_type,
        issue_summary: decision.issue_summary,
        severity_flags: decision.severity_flags,
        is_after_hours: decision.is_after_hours,
        emergency_fee_amount: decision.emergency_fee_amount,
        emergency_fee_approved: decision.emergency_fee_approved,
        life_safety_hard_stop: decision.life_safety_hard_stop,
        recording_url: decision.recording_url,
        transcript: decision.transcript,
        whisper_summary: decision.whisper_summary
      });

      const linkedPhotos = await store.linkPhotosByCallId(decision.call_id, savedTicket.id);
      const company = getEngineConfig().companyName;
      let escalationTriggered = false;

      if (decision.urgency_tier === 'LIFE_SAFETY') {
        await store.addEscalationLog({
          ticket_id: savedTicket.id,
          step_number: 0,
          action: 'suppressed_life_safety',
          channel: 'system',
          notes: 'Life-safety hard-stop triggered; zero technicians dispatched.'
        });
      } else if (decision.urgency_tier === 'REJECTED') {
        // Out of service area — no dispatch or escalation
      } else if (decision.dispatch_on_call) {
        const recipient = decision.caller_email || decision.caller_phone;
        if (recipient) {
          await sendCallerEmail({
            to: recipient,
            subject: `[${company}] P1 Emergency Confirmed — ${savedTicket.ticket_number}`,
            textBody: `${company}: Emergency Ticket ${savedTicket.ticket_number} confirmed (P1). Our on-call technician is being alerted on Telegram now and will contact you shortly.`,
            html: `<p>Emergency Ticket <strong>${escapeHtml(savedTicket.ticket_number)}</strong> confirmed (P1).</p>`,
            ticket_id: savedTicket.id,
            type: 'caller_confirmation_p1'
          });
        }
        escalationRunner.startEscalation(savedTicket.id);
        escalationTriggered = true;
      } else {
        await store.addEscalationLog({
          ticket_id: savedTicket.id,
          step_number: 0,
          action: 'suppressed_non_p1',
          channel: 'system',
          notes: `Classified as ${decision.urgency_tier}; on-call ladder suppressed.`
        });
        const recipient = decision.caller_email || decision.caller_phone;
        if (recipient) {
          const nextStep =
            decision.urgency_tier === 'P2'
              ? 'You are queued for urgent same-day/first-morning dispatch.'
              : 'You are booked for our next business day schedule.';
          await sendCallerEmail({
            to: recipient,
            subject: `[${company}] Ticket ${savedTicket.ticket_number} Confirmed (${decision.urgency_tier})`,
            textBody: `${company}: Ticket ${savedTicket.ticket_number} confirmed (${decision.urgency_tier}). ${nextStep}`,
            html: `<p>Ticket <strong>${escapeHtml(savedTicket.ticket_number)}</strong> confirmed (${escapeHtml(decision.urgency_tier)}). ${nextStep}</p>`,
            ticket_id: savedTicket.id,
            type: `caller_confirmation_${decision.urgency_tier.toLowerCase()}`
          });
        }
      }

      return res.json({
        ok: true,
        idempotent_replay: false,
        ticket_id: savedTicket.id,
        ticket_number: savedTicket.ticket_number,
        urgency_tier: decision.urgency_tier,
        priority_score: decision.priority_score,
        status: decision.status,
        dispatch_on_call: decision.dispatch_on_call,
        life_safety_hard_stop: decision.life_safety_hard_stop,
        classification_reasons: decision.classification_reasons,
        photos_linked: linkedPhotos.length,
        escalation_triggered: escalationTriggered
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // WF03: Standalone Escalation Trigger Endpoint
  app.post('/webhook/escalation/start', requireWebhookAuth, (req, res) => {
    const ticketId = req.body?.ticket_id;
    if (!ticketId) return res.status(400).json({ ok: false, error: 'Missing ticket_id' });
    const result = escalationRunner.startEscalation(ticketId);
    return res.status(202).json({
      ok: true,
      accepted: result.started,
      reason: result.reason || 'started',
      ticket_id: ticketId,
      timeout_sec: getTimeoutSec()
    });
  });

  return { app, store, escalationRunner, setPublicBaseUrl };
}

// Start standalone HTTP server when executed directly
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const port = Number(process.env.PORT || 3080);
  const { app, store, setPublicBaseUrl } = createApp();
  app.listen(port, () => {
    if (!process.env.PUBLIC_BASE_URL) {
      setPublicBaseUrl(`http://localhost:${port}`);
    }
    console.log(`[Dispatch Server] Running on http://localhost:${port}`);
    console.log(`[Dispatch Server] Store: ${store.getMode()} | Simulation: ${process.env.SIMULATION_MODE ?? 'true'}`);
    console.log(`[Dispatch Server] Live Dispatch Board: http://localhost:${port}/dispatch`);
  });
}
