/**
 * Local On-Call Escalation Ladder Runner (1:1 mirror of n8n Workflow 03 — Telegram Bot)
 * Executes Tech 1 -> wait ESCALATION_TIMEOUT_SEC -> Tech 2 -> ... -> Ops Manager fallback.
 * Sends Telegram HTML alerts with an inline "✅ 1-Click Accept Job" URL button.
 */
import { signAckParams } from './tokens.js';

function escHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export class EscalationRunner {
  constructor({ store, sendTelegram, getPublicBaseUrl, getTimeoutSec }) {
    this.store = store;
    this.sendTelegram = sendTelegram;
    this.getPublicBaseUrl = getPublicBaseUrl;
    this.getTimeoutSec = getTimeoutSec;
    this.activeLoops = new Map();
  }

  notifyTicketClaimed(ticketId) {
    const entry = this.activeLoops.get(ticketId);
    if (entry && typeof entry.cancelWait === 'function') {
      entry.cancelWait();
    }
  }

  async stopAll() {
    for (const [, entry] of this.activeLoops) {
      entry.aborted = true;
      if (typeof entry.cancelWait === 'function') entry.cancelWait();
    }
    const promises = [...this.activeLoops.values()].map((e) => e.promise.catch(() => {}));
    await Promise.all(promises);
    this.activeLoops.clear();
  }

  startEscalation(ticketId) {
    if (this.activeLoops.has(ticketId)) {
      return { started: false, reason: 'already_running' };
    }
    const control = { aborted: false, cancelWait: null, promise: null };
    control.promise = this._runLadder(ticketId, control).finally(() => {
      this.activeLoops.delete(ticketId);
    });
    this.activeLoops.set(ticketId, control);
    return { started: true, promise: control.promise };
  }

  _waitInterruptible(ms, control) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        control.cancelWait = null;
        resolve();
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
      control.cancelWait = () => {
        clearTimeout(timer);
        control.cancelWait = null;
        resolve();
      };
    });
  }

  async _runLadder(ticketId, control) {
    const ticket = await this.store.getTicketById(ticketId);
    if (
      !ticket ||
      ticket.urgency_tier !== 'P1' ||
      ticket.life_safety_hard_stop ||
      ticket.assigned_tech_id ||
      !['new', 'escalating'].includes(ticket.status)
    ) {
      return { status: 'skipped' };
    }

    const techs = await this.store.listTechnicians({ onCallOnly: true, role: 'tech' });
    const timeoutSec = Math.max(0.05, Number(this.getTimeoutSec()));
    const baseUrl = this.getPublicBaseUrl().replace(/\/$/, '');

    for (let i = 0; i < techs.length; i += 1) {
      if (control.aborted) return { status: 'aborted' };

      const current = await this.store.getTicketById(ticketId);
      if (!current || current.status === 'claimed' || current.assigned_tech_id) {
        return { status: 'claimed_before_step', step: i + 1 };
      }

      const tech = techs[i];
      const stepNumber = i + 1;
      const photos = await this.store.getPhotosByTicketId(ticketId);
      const { exp, sig } = signAckParams({ ticket_id: ticketId, tech_id: tech.id });
      const ackUrl = `${baseUrl}/api/ack?ticket_id=${encodeURIComponent(ticketId)}&tech_id=${encodeURIComponent(tech.id)}&exp=${exp}&sig=${encodeURIComponent(sig)}`;

      const photoLine =
        photos.length > 0
          ? `Photos (${photos.length}): ${photos.map((p) => p.public_url).join(' ')}`
          : 'Photos: none attached';

      const telegramText =
        `🚨 <b>P1 EMERGENCY — ${escHtml(current.ticket_number)}</b> (Step ${stepNumber})\n` +
        `<b>Tech:</b> ${escHtml(tech.name)}\n` +
        `<b>Caller:</b> ${escHtml(current.caller_name)} (${escHtml(current.caller_phone)})\n` +
        `<b>Address:</b> ${escHtml(current.service_address || 'Address pending')} ${escHtml(current.service_zip || '')}\n` +
        `<b>Issue:</b> ${escHtml(current.issue_summary)}\n` +
        `${photoLine}`;

      await this.store.updateTicket(ticketId, {
        status: 'escalating',
        escalation_step: stepNumber
      });

      const chatId = tech.telegram_chat_id || process.env.TELEGRAM_DEFAULT_TECH_CHAT_ID || tech.id;
      const tgRes = await this.sendTelegram({
        chatId,
        text: telegramText,
        buttonText: '✅ 1-Click Accept Job',
        buttonUrl: ackUrl,
        ticket_id: ticketId,
        type: 'tech_escalation_alert',
        metadata: { tech_id: tech.id, tech_name: tech.name, step_number: stepNumber, ack_url: ackUrl }
      });

      await this.store.addEscalationLog({
        ticket_id: ticketId,
        technician_id: tech.id,
        step_number: stepNumber,
        action: 'alert_sent',
        channel: 'telegram',
        provider_message_id: tgRes.id,
        notes: `Telegram alert sent to ${tech.name} (Priority ${tech.on_call_priority})`
      });

      await this._waitInterruptible(Math.round(timeoutSec * 1000), control);
      if (control.aborted) return { status: 'aborted' };

      const postWait = await this.store.getTicketById(ticketId);
      if (!postWait || postWait.status === 'claimed' || postWait.assigned_tech_id) {
        return { status: 'claimed', claimed_by: postWait?.assigned_tech_id, step: stepNumber };
      }

      await this.store.addEscalationLog({
        ticket_id: ticketId,
        technician_id: tech.id,
        step_number: stepNumber,
        action: 'timeout',
        channel: 'telegram',
        notes: `No response from ${tech.name} within ${timeoutSec}s; cascading to next technician.`
      });
    }

    // All on-call techs timed out -> escalate to Ops Manager on Telegram
    const finalCheck = await this.store.getTicketById(ticketId);
    if (finalCheck && finalCheck.status !== 'claimed' && !finalCheck.assigned_tech_id) {
      await this.store.updateTicket(ticketId, {
        status: 'ops_escalated',
        escalation_step: 99
      });
      const opsManagers = await this.store.listTechnicians({ onCallOnly: true, role: 'ops_manager' });
      const ops = opsManagers[0];
      const opsChatId =
        ops?.telegram_chat_id ||
        process.env.OPS_MANAGER_TELEGRAM_CHAT_ID ||
        process.env.TELEGRAM_DEFAULT_TECH_CHAT_ID ||
        'ops_chat';

      const tgRes = await this.sendTelegram({
        chatId: opsChatId,
        text: `[CRITICAL OPS FALLBACK] All on-call technicians timed out on P1 Ticket ${finalCheck.ticket_number}. Open Dispatch Board: ${baseUrl}/dispatch`,
        buttonText: '🚨 Open Live Dispatch Board',
        buttonUrl: `${baseUrl}/dispatch`,
        ticket_id: ticketId,
        type: 'ops_fallback_alert',
        metadata: { ops_id: ops?.id || null }
      });

      await this.store.addEscalationLog({
        ticket_id: ticketId,
        technician_id: ops?.id || null,
        step_number: 99,
        action: 'ops_fallback_sent',
        channel: 'telegram',
        provider_message_id: tgRes.id,
        notes: 'All on-call technicians timed out; Ops Manager alerted on Telegram.'
      });
      return { status: 'ops_escalated' };
    }

    return { status: 'claimed' };
  }
}
