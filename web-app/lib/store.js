/**
 * Dual-Mode Dispatch Data Store
 * - Production: Supabase REST API + claim_ticket RPC when SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY are set.
 * - Local / Credit-Free Simulation: Lightweight atomic JSON store persisted under web-app/data/dispatch-db.json.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_FILE = path.resolve(__dirname, '..', 'data', 'dispatch-db.json');

const SEED_TECHNICIANS = [
  {
    id: '11111111-1111-4111-8111-111111111101',
    name: 'Devon Brooks',
    phone: '+639171001001',
    email: 'devon.brooks@example.com',
    telegram_chat_id: '100000001',
    role: 'tech',
    trades: ['plumbing', 'hvac'],
    on_call_priority: 1,
    is_on_call: true,
    is_active: true
  },
  {
    id: '11111111-1111-4111-8111-111111111102',
    name: 'Elena Morales',
    phone: '+639171001002',
    email: 'elena.morales@example.com',
    telegram_chat_id: '100000002',
    role: 'tech',
    trades: ['plumbing', 'hvac'],
    on_call_priority: 2,
    is_on_call: true,
    is_active: true
  },
  {
    id: '11111111-1111-4111-8111-111111111199',
    name: 'Sarah Chen (Ops)',
    phone: '+639171009999',
    email: 'sarah.chen@example.com',
    telegram_chat_id: '100000099',
    role: 'ops_manager',
    trades: ['plumbing', 'hvac'],
    on_call_priority: 99,
    is_on_call: true,
    is_active: true
  }
];

function createEmptyState() {
  return {
    ticket_seq: 0,
    technicians: structuredClone(SEED_TECHNICIANS),
    tickets: [],
    ticket_photos: [],
    escalation_logs: [],
    sms_outbox: []
  };
}

export class DispatchStore {
  constructor(options = {}) {
    this.supabaseUrl = (options.supabaseUrl ?? process.env.SUPABASE_URL ?? '').replace(/\/$/, '');
    this.supabaseKey = options.supabaseKey ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
    this.useSupabase = Boolean(this.supabaseUrl && this.supabaseKey);
    this.dataFile = options.dataFile ?? DEFAULT_DATA_FILE;
    this.persistLocal = options.persistLocal ?? true;
    this.state = createEmptyState();

    if (!this.useSupabase && this.persistLocal) {
      this._loadLocalFile();
    }
  }

  getMode() {
    return this.useSupabase ? 'supabase' : 'local_json';
  }

  _loadLocalFile() {
    try {
      if (fs.existsSync(this.dataFile)) {
        const raw = fs.readFileSync(this.dataFile, 'utf8');
        const parsed = JSON.parse(raw);
        this.state = { ...createEmptyState(), ...parsed };
      }
    } catch {
      this.state = createEmptyState();
    }
  }

  _saveLocalFile() {
    if (this.useSupabase || !this.persistLocal) return;
    fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
    fs.writeFileSync(this.dataFile, JSON.stringify(this.state, null, 2), 'utf8');
  }

  resetLocal() {
    this.state = createEmptyState();
    this._saveLocalFile();
  }

  async _sbFetch(endpoint, { method = 'GET', body, prefer } = {}) {
    const headers = {
      apikey: this.supabaseKey,
      Authorization: `Bearer ${this.supabaseKey}`,
      'Content-Type': 'application/json'
    };
    if (prefer) headers.Prefer = prefer;

    const res = await fetch(`${this.supabaseUrl}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Supabase ${method} ${endpoint} failed (${res.status}): ${txt}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  _nextTicketNumber() {
    this.state.ticket_seq += 1;
    const year = new Date().getFullYear();
    return `EMG-${year}-${String(this.state.ticket_seq).padStart(4, '0')}`;
  }

  async listTechnicians({ onCallOnly = false, role = null } = {}) {
    if (this.useSupabase) {
      const params = ['is_active=eq.true', 'order=on_call_priority.asc'];
      if (onCallOnly) params.push('is_on_call=eq.true');
      if (role) params.push(`role=eq.${encodeURIComponent(role)}`);
      return (await this._sbFetch(`/rest/v1/technicians?${params.join('&')}`)) || [];
    }
    return this.state.technicians
      .filter((t) => t.is_active && (!onCallOnly || t.is_on_call) && (!role || t.role === role))
      .sort((a, b) => a.on_call_priority - b.on_call_priority);
  }

  async getTechnicianById(id) {
    if (!id) return null;
    if (this.useSupabase) {
      const rows = await this._sbFetch(`/rest/v1/technicians?id=eq.${encodeURIComponent(id)}&select=*`);
      return rows?.[0] || null;
    }
    return this.state.technicians.find((t) => t.id === id) || null;
  }

  async findTicketByCallId(callId) {
    if (this.useSupabase) {
      const rows = await this._sbFetch(
        `/rest/v1/tickets?call_id=eq.${encodeURIComponent(callId)}&select=*`
      );
      return rows?.[0] || null;
    }
    return this.state.tickets.find((t) => t.call_id === callId) || null;
  }

  async getTicketById(id) {
    if (this.useSupabase) {
      const rows = await this._sbFetch(`/rest/v1/tickets?id=eq.${encodeURIComponent(id)}&select=*`);
      return rows?.[0] || null;
    }
    return this.state.tickets.find((t) => t.id === id) || null;
  }

  async upsertPendingTicket({ call_id, caller_name, caller_phone, caller_email = '' }) {
    if (this.useSupabase) {
      const existing = await this.findTicketByCallId(call_id);
      if (existing) return existing;
      const rows = await this._sbFetch('/rest/v1/tickets?on_conflict=call_id', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=representation',
        body: {
          call_id,
          caller_name: caller_name || 'Customer',
          caller_phone: caller_phone || 'pending',
          caller_email,
          status: 'pending_intake',
          urgency_tier: 'P3',
          trade_category: 'unknown'
        }
      });
      return rows[0];
    }

    const existing = this.state.tickets.find((t) => t.call_id === call_id);
    if (existing) return existing;

    const now = new Date().toISOString();
    const ticket = {
      id: crypto.randomUUID(),
      ticket_number: this._nextTicketNumber(),
      call_id,
      status: 'pending_intake',
      urgency_tier: 'P3',
      priority_score: 0,
      classification_reasons: [],
      trade_category: 'unknown',
      caller_name: caller_name || 'Customer',
      caller_phone: caller_phone || 'pending',
      caller_email,
      service_address: '',
      service_zip: '',
      property_type: 'unknown',
      issue_summary: '',
      severity_flags: {},
      is_after_hours: false,
      emergency_fee_amount: 0,
      emergency_fee_approved: false,
      life_safety_hard_stop: false,
      recording_url: '',
      transcript: '',
      whisper_summary: '',
      assigned_tech_id: null,
      escalation_step: 0,
      claimed_at: null,
      created_at: now,
      updated_at: now
    };
    this.state.tickets.unshift(ticket);
    this._saveLocalFile();
    return ticket;
  }

  async upsertFinalizedTicket(record) {
    if (this.useSupabase) {
      const rows = await this._sbFetch('/rest/v1/tickets?on_conflict=call_id', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=representation',
        body: record
      });
      return rows[0];
    }

    const now = new Date().toISOString();
    const idx = this.state.tickets.findIndex((t) => t.call_id === record.call_id);
    if (idx >= 0) {
      const updated = {
        ...this.state.tickets[idx],
        ...record,
        updated_at: now
      };
      this.state.tickets[idx] = updated;
      this._saveLocalFile();
      return updated;
    }

    const ticket = {
      id: crypto.randomUUID(),
      ticket_number: this._nextTicketNumber(),
      assigned_tech_id: null,
      escalation_step: 0,
      claimed_at: null,
      created_at: now,
      updated_at: now,
      ...record
    };
    this.state.tickets.unshift(ticket);
    this._saveLocalFile();
    return ticket;
  }

  async updateTicket(id, patch) {
    if (this.useSupabase) {
      const rows = await this._sbFetch(`/rest/v1/tickets?id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        prefer: 'return=representation',
        body: patch
      });
      return rows?.[0] || null;
    }

    const idx = this.state.tickets.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    this.state.tickets[idx] = {
      ...this.state.tickets[idx],
      ...patch,
      updated_at: new Date().toISOString()
    };
    this._saveLocalFile();
    return this.state.tickets[idx];
  }

  async addPhoto({ ticket_id, call_id, storage_path, public_url, mime_type, file_size_bytes }) {
    if (this.useSupabase) {
      const rows = await this._sbFetch('/rest/v1/ticket_photos', {
        method: 'POST',
        prefer: 'return=representation',
        body: { ticket_id, call_id, storage_path, public_url, mime_type, file_size_bytes }
      });
      return rows[0];
    }

    const photo = {
      id: crypto.randomUUID(),
      ticket_id,
      call_id,
      storage_path,
      public_url,
      mime_type,
      file_size_bytes,
      uploaded_at: new Date().toISOString()
    };
    this.state.ticket_photos.push(photo);
    this._saveLocalFile();
    return photo;
  }

  async getPhotosByTicketId(ticketId) {
    if (this.useSupabase) {
      return (
        (await this._sbFetch(
          `/rest/v1/ticket_photos?ticket_id=eq.${encodeURIComponent(ticketId)}&order=uploaded_at.asc`
        )) || []
      );
    }
    return this.state.ticket_photos.filter((p) => p.ticket_id === ticketId);
  }

  async linkPhotosByCallId(callId, ticketId) {
    if (this.useSupabase) {
      return (
        (await this._sbFetch(`/rest/v1/ticket_photos?call_id=eq.${encodeURIComponent(callId)}`, {
          method: 'PATCH',
          prefer: 'return=representation',
          body: { ticket_id: ticketId }
        })) || []
      );
    }

    const linked = [];
    for (const p of this.state.ticket_photos) {
      if (p.call_id === callId || p.ticket_id === ticketId) {
        p.ticket_id = ticketId;
        linked.push(p);
      }
    }
    this._saveLocalFile();
    return linked;
  }

  async addEscalationLog({
    ticket_id,
    technician_id = null,
    step_number = 0,
    action,
    channel = 'sms',
    provider_message_id = null,
    notes = ''
  }) {
    if (this.useSupabase) {
      const rows = await this._sbFetch('/rest/v1/escalation_logs', {
        method: 'POST',
        prefer: 'return=representation',
        body: { ticket_id, technician_id, step_number, action, channel, provider_message_id, notes }
      });
      return rows[0];
    }

    const entry = {
      id: crypto.randomUUID(),
      ticket_id,
      technician_id,
      step_number,
      action,
      channel,
      provider_message_id,
      notes,
      created_at: new Date().toISOString()
    };
    this.state.escalation_logs.push(entry);
    this._saveLocalFile();
    return entry;
  }

  async getEscalationLogs(ticketId) {
    if (this.useSupabase) {
      return (
        (await this._sbFetch(
          `/rest/v1/escalation_logs?ticket_id=eq.${encodeURIComponent(ticketId)}&order=created_at.asc`
        )) || []
      );
    }
    return this.state.escalation_logs.filter((l) => l.ticket_id === ticketId);
  }

  /**
   * Atomic job claim — single-winner guarantee matching SQL claim_ticket().
   */
  async claimTicketAtomic(ticketId, techId) {
    if (this.useSupabase) {
      const rows = await this._sbFetch('/rest/v1/rpc/claim_ticket', {
        method: 'POST',
        body: { p_ticket_id: ticketId, p_tech_id: techId }
      });
      return rows?.[0] || { claimed: false, ticket_status: 'unknown', message: 'Claim failed' };
    }

    const ticket = this.state.tickets.find((t) => t.id === ticketId);
    if (!ticket) {
      return { claimed: false, ticket_status: 'not_found', assigned_tech_id: null, message: 'Ticket not found' };
    }
    if (ticket.life_safety_hard_stop) {
      return {
        claimed: false,
        ticket_status: ticket.status,
        assigned_tech_id: null,
        message: 'Life-safety aborted tickets cannot be dispatched or claimed'
      };
    }

    const claimableStatuses = ['new', 'escalating', 'ops_escalated', 'scheduled'];
    if (claimableStatuses.includes(ticket.status) && !ticket.assigned_tech_id) {
      ticket.status = 'claimed';
      ticket.assigned_tech_id = techId;
      ticket.claimed_at = new Date().toISOString();
      ticket.updated_at = ticket.claimed_at;
      const tech = await this.getTechnicianById(techId);
      await this.addEscalationLog({
        ticket_id: ticketId,
        technician_id: techId,
        step_number: ticket.escalation_step || 1,
        action: 'claimed',
        channel: 'web',
        notes: `Claimed by ${tech?.name || techId}`
      });
      this._saveLocalFile();
      return {
        claimed: true,
        ticket_status: 'claimed',
        assigned_tech_id: techId,
        message: `Ticket ${ticket.ticket_number} claimed successfully`
      };
    }

    await this.addEscalationLog({
      ticket_id: ticketId,
      technician_id: techId,
      step_number: ticket.escalation_step || 0,
      action: 'claim_rejected_already_taken',
      channel: 'web',
      notes: `Claim rejected; status=${ticket.status}`
    });
    return {
      claimed: false,
      ticket_status: ticket.status,
      assigned_tech_id: ticket.assigned_tech_id,
      message: `Ticket already ${ticket.status}`
    };
  }

  async getEnrichedTicket(ticketId) {
    const ticket = await this.getTicketById(ticketId);
    if (!ticket) return null;
    const [photos, logs, techs] = await Promise.all([
      this.getPhotosByTicketId(ticketId),
      this.getEscalationLogs(ticketId),
      this.listTechnicians()
    ]);
    const techMap = new Map(techs.map((t) => [t.id, t]));
    return {
      ...ticket,
      photos,
      assigned_technician: ticket.assigned_tech_id ? techMap.get(ticket.assigned_tech_id) || null : null,
      escalation_logs: logs.map((l) => ({
        ...l,
        technician_name: l.technician_id ? techMap.get(l.technician_id)?.name || null : null
      }))
    };
  }

  async listEnrichedTickets() {
    if (this.useSupabase) {
      const [tickets, photos, logs, techs] = await Promise.all([
        this._sbFetch('/rest/v1/tickets?order=created_at.desc&limit=100'),
        this._sbFetch('/rest/v1/ticket_photos?order=uploaded_at.asc'),
        this._sbFetch('/rest/v1/escalation_logs?order=created_at.asc'),
        this.listTechnicians()
      ]);
      const techMap = new Map(techs.map((t) => [t.id, t]));
      return (tickets || []).map((t) => ({
        ...t,
        photos: (photos || []).filter((p) => p.ticket_id === t.id),
        assigned_technician: t.assigned_tech_id ? techMap.get(t.assigned_tech_id) || null : null,
        escalation_logs: (logs || [])
          .filter((l) => l.ticket_id === t.id)
          .map((l) => ({
            ...l,
            technician_name: l.technician_id ? techMap.get(l.technician_id)?.name || null : null
          }))
      }));
    }

    const techMap = new Map(this.state.technicians.map((t) => [t.id, t]));
    const urgencyRank = { P1: 0, LIFE_SAFETY: 1, P2: 2, P3: 3, REJECTED: 4 };
    return [...this.state.tickets]
      .sort((a, b) => {
        const diff = (urgencyRank[a.urgency_tier] ?? 9) - (urgencyRank[b.urgency_tier] ?? 9);
        if (diff !== 0) return diff;
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      })
      .map((t) => ({
        ...t,
        photos: this.state.ticket_photos.filter((p) => p.ticket_id === t.id),
        assigned_technician: t.assigned_tech_id ? techMap.get(t.assigned_tech_id) || null : null,
        escalation_logs: this.state.escalation_logs
          .filter((l) => l.ticket_id === t.id)
          .map((l) => ({
            ...l,
            technician_name: l.technician_id ? techMap.get(l.technician_id)?.name || null : null
          }))
      }));
  }

  recordOutboxSms({ to, body, subject = '', channel = 'telegram', ticket_id = null, type = 'general', metadata = {} }) {
    const msg = {
      id: `MSG_sim_${crypto.randomBytes(6).toString('hex')}`,
      channel,
      to,
      subject,
      body,
      ticket_id,
      type,
      metadata,
      sent_at: new Date().toISOString()
    };
    this.state.sms_outbox.push(msg);
    this._saveLocalFile();
    return msg;
  }

  getOutboxSms(ticketId = null) {
    if (!ticketId) return [...this.state.sms_outbox];
    return this.state.sms_outbox.filter((m) => m.ticket_id === ticketId);
  }
}
