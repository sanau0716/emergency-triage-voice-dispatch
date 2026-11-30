/**
 * Deterministic Triage & Geofencing Rules Engine
 * 1:1 logical parity with n8n Workflow 01 (Geofence) and Workflow 02 (Triage Code Node).
 * The LLM NEVER assigns urgency tiers, eligibility, or dispatch actions.
 */

const LIFE_SAFETY_PATTERNS = [
  {
    key: 'gas_leak_keyword',
    regex: /\b(gas\s+leak|smell\s+(of\s+)?gas|rotten\s+egg|sulfur\s+smell|hissing\s+gas|natural\s+gas\s+odor)\b/i
  },
  {
    key: 'fire_smoke_keyword',
    regex: /\b(on\s+fire|active\s+flames?|smoke\s+coming|electrical\s+fire|flames?\s+coming)\b/i
  },
  {
    key: 'electrical_arc_keyword',
    regex: /\b(arcing|sparking\s+(panel|wires?|outlet|breaker)|downed\s+power\s+line|live\s+wires?\s+in\s+water)\b/i
  },
  {
    key: 'co_alarm_keyword',
    regex: /\b(carbon\s+monoxide\s+alarm|co\s+(alarm|detector)\s+(going\s+off|beeping|sounding))\b/i
  }
];

const SEVERITY_WEIGHTS = [
  ['active_flooding', 100],
  ['shutoff_inaccessible', 95],
  ['sewage_backup', 95],
  ['no_heat_freezing', 90],
  ['no_ac_extreme_heat', 85],
  ['commercial_shutdown', 85],
  ['total_water_loss', 80],
  ['contained_leak', 60],
  ['no_hot_water', 55],
  ['single_fixture_clog', 50],
  ['partial_hvac_issue', 45]
];

export function getEngineConfig(overrides = {}) {
  const allowedZipsRaw =
    overrides.allowedZips ??
    process.env.ALLOWED_ZIPS ??
    '1200,1630,1634,1550,1100,10001,10002,10003,10011,10014';
  const supportedTradesRaw = overrides.supportedTrades ?? process.env.SUPPORTED_TRADES ?? 'plumbing,hvac';

  return {
    companyName: overrides.companyName ?? process.env.COMPANY_NAME ?? 'Apex Emergency Plumbing & HVAC',
    allowedZips: Array.isArray(allowedZipsRaw)
      ? allowedZipsRaw.map((z) => String(z).trim()).filter(Boolean)
      : String(allowedZipsRaw).split(',').map((z) => z.trim()).filter(Boolean),
    supportedTrades: Array.isArray(supportedTradesRaw)
      ? supportedTradesRaw.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
      : String(supportedTradesRaw).split(',').map((t) => t.trim().toLowerCase()).filter(Boolean),
    afterHoursFeeUsd: Number(overrides.afterHoursFeeUsd ?? process.env.AFTER_HOURS_FEE_USD ?? 149),
    businessHoursStart: overrides.businessHoursStart ?? process.env.BUSINESS_HOURS_START ?? '08:00',
    businessHoursEnd: overrides.businessHoursEnd ?? process.env.BUSINESS_HOURS_END ?? '18:00',
    businessTimezone: overrides.businessTimezone ?? process.env.BUSINESS_TIMEZONE ?? 'Asia/Manila'
  };
}

export function normalizeZip(rawZip) {
  const match = String(rawZip ?? '').trim().match(/\b\d{4,5}\b/);
  return match ? match[0] : '';
}

export function computeIsAfterHours(timestampIso, config) {
  const now = timestampIso ? new Date(timestampIso) : new Date();
  if (Number.isNaN(now.getTime())) return false;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: config.businessTimezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);

  const weekday = parts.find((p) => p.type === 'weekday')?.value || 'Mon';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 12) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  const currentMins = hour * 60 + minute;

  const [startH, startM] = config.businessHoursStart.split(':').map(Number);
  const [endH, endM] = config.businessHoursEnd.split(':').map(Number);
  const isWeekend = weekday === 'Sat' || weekday === 'Sun';

  return isWeekend || currentMins < startH * 60 + startM || currentMins >= endH * 60 + endM;
}

/**
 * Workflow 01: <300ms pure-JS service area and trade validator.
 */
export function checkServiceArea({ zip_code, service_zip, job_type, trade_category, timestamp_iso }, overrides = {}) {
  const config = getEngineConfig(overrides);
  const rawZip = String(zip_code ?? service_zip ?? '').trim();
  const normalizedZip = normalizeZip(rawZip);
  const normalizedTrade = String(job_type ?? trade_category ?? '').trim().toLowerCase();
  const isAfterHours = computeIsAfterHours(timestamp_iso, config);

  if (!normalizedZip || !config.allowedZips.includes(normalizedZip)) {
    return {
      eligible: false,
      normalized_zip: normalizedZip || rawZip,
      normalized_trade: normalizedTrade,
      reason: 'zip_out_of_service_area',
      is_after_hours: isAfterHours,
      emergency_fee_usd: config.afterHoursFeeUsd,
      spoken_guidance: `I'm sorry, ZIP code ${normalizedZip || rawZip} is outside our current service area. Please contact a local licensed ${normalizedTrade || 'plumbing or HVAC'} contractor near you.`
    };
  }

  if (!config.supportedTrades.includes(normalizedTrade)) {
    return {
      eligible: false,
      normalized_zip: normalizedZip,
      normalized_trade: normalizedTrade,
      reason: 'unsupported_trade',
      is_after_hours: isAfterHours,
      emergency_fee_usd: config.afterHoursFeeUsd,
      spoken_guidance: `We specialize in ${config.supportedTrades.join(' and ')} only, so we aren't able to service ${normalizedTrade || 'that trade'}.`
    };
  }

  const feeNote = isAfterHours
    ? `Because it is after hours, a $${config.afterHoursFeeUsd} emergency dispatch fee applies for immediate P1 dispatch—confirm explicit verbal approval before dispatching.`
    : 'We are currently within standard business hours.';

  return {
    eligible: true,
    normalized_zip: normalizedZip,
    normalized_trade: normalizedTrade,
    reason: 'ok',
    is_after_hours: isAfterHours,
    emergency_fee_usd: config.afterHoursFeeUsd,
    spoken_guidance: `Great news, ZIP code ${normalizedZip} is in our ${normalizedTrade} coverage area. ${feeNote}`
  };
}

/**
 * Normalize either a direct tool call payload or a Retell post-call webhook envelope.
 */
export function normalizeTriagePayload(raw = {}) {
  const callObj = raw.call || {};
  const customData = callObj.call_analysis?.custom_analysis_data || {};
  const src = Object.keys(customData).length > 0 ? { ...raw, ...customData } : raw;

  const validPropertyTypes = ['residential', 'commercial', 'multi_family'];
  return {
    call_id: String(src.call_id || callObj.call_id || '').trim(),
    caller_name: String(src.caller_name || 'Unknown Caller').trim(),
    caller_phone: String(src.caller_phone || callObj.from_number || '').trim(),
    caller_email: String(src.caller_email || src.email || '').trim(),
    service_address: String(src.service_address || '').trim(),
    service_zip: String(src.service_zip || src.zip_code || '').trim(),
    property_type: validPropertyTypes.includes(src.property_type) ? src.property_type : 'unknown',
    trade_category: String(src.trade_category || src.job_type || 'unknown').trim().toLowerCase(),
    issue_summary: String(src.issue_summary || '').trim(),
    severity_flags: typeof src.severity_flags === 'object' && src.severity_flags !== null ? src.severity_flags : {},
    is_after_hours: typeof src.is_after_hours === 'boolean' ? src.is_after_hours : null,
    emergency_fee_approved: Boolean(src.emergency_fee_approved),
    life_safety_hard_stop: Boolean(src.life_safety_hard_stop),
    whisper_summary: String(src.whisper_summary || '').trim(),
    recording_url: String(src.recording_url || callObj.recording_url || '').trim(),
    transcript: String(src.transcript || callObj.transcript || '').trim(),
    timestamp_iso: src.timestamp_iso || null
  };
}

/**
 * Workflow 02: Deterministic Gate 0..4 triage classifier.
 */
export function classifyTicket(rawPayload, overrides = {}) {
  const config = getEngineConfig(overrides);
  const p = normalizeTriagePayload(rawPayload);
  const flags = p.severity_flags || {};
  const isAfterHours = p.is_after_hours !== null
    ? p.is_after_hours
    : computeIsAfterHours(p.timestamp_iso, config);

  const reasons = [];
  let lifeSafetyHardStop = Boolean(p.life_safety_hard_stop);
  const combinedText = `${p.issue_summary} ${p.transcript}`;

  // GATE 0: LIFE-SAFETY HARD-STOP (Structured flags + defense-in-depth regex scan)
  if (flags.gas_smell) { lifeSafetyHardStop = true; reasons.push('flag:gas_smell'); }
  if (flags.fire_or_smoke) { lifeSafetyHardStop = true; reasons.push('flag:fire_or_smoke'); }
  if (flags.electrical_arcing) { lifeSafetyHardStop = true; reasons.push('flag:electrical_arcing'); }
  if (flags.co_alarm) { lifeSafetyHardStop = true; reasons.push('flag:co_alarm'); }

  for (const rule of LIFE_SAFETY_PATTERNS) {
    if (rule.regex.test(combinedText)) {
      lifeSafetyHardStop = true;
      reasons.push(`regex:${rule.key}`);
    }
  }

  const normalizedZip = normalizeZip(p.service_zip);
  let urgencyTier = 'P3';
  let status = 'scheduled';
  let priorityScore = 10;
  let dispatchOnCall = false;

  if (lifeSafetyHardStop) {
    urgencyTier = 'LIFE_SAFETY';
    status = 'life_safety_aborted';
    priorityScore = 999;
    dispatchOnCall = false;
    reasons.push('hard_stop_evacuate_call_911');
  } else if (
    !normalizedZip ||
    !config.allowedZips.includes(normalizedZip) ||
    !config.supportedTrades.includes(p.trade_category)
  ) {
    // GATE 1: GEOFENCE & TRADE VALIDATION
    urgencyTier = 'REJECTED';
    status = 'out_of_area';
    priorityScore = 0;
    dispatchOnCall = false;
    if (!normalizedZip || !config.allowedZips.includes(normalizedZip)) {
      reasons.push(`zip_out_of_area:${normalizedZip || 'missing'}`);
    }
    if (!config.supportedTrades.includes(p.trade_category)) {
      reasons.push(`unsupported_trade:${p.trade_category}`);
    }
  } else {
    // GATES 2-4: DETERMINISTIC WEIGHTED SCORING
    priorityScore = 0;
    for (const [flagKey, weight] of SEVERITY_WEIGHTS) {
      if (flags[flagKey]) {
        priorityScore += weight;
        reasons.push(`${flagKey} (+${weight})`);
      }
    }

    if (priorityScore >= 80) {
      if (isAfterHours && !p.emergency_fee_approved) {
        urgencyTier = 'P2';
        status = 'scheduled';
        dispatchOnCall = false;
        reasons.push('after_hours_fee_declined_downgraded_to_P2');
      } else {
        urgencyTier = 'P1';
        status = 'new';
        dispatchOnCall = true;
        reasons.push(isAfterHours ? 'after_hours_fee_approved' : 'business_hours_p1_dispatch');
      }
    } else if (priorityScore >= 40) {
      urgencyTier = 'P2';
      status = 'scheduled';
      dispatchOnCall = false;
      reasons.push('same_day_urgent_queue');
    } else {
      urgencyTier = 'P3';
      status = 'scheduled';
      priorityScore = Math.max(priorityScore, 10);
      dispatchOnCall = false;
      reasons.push('standard_next_business_day');
    }
  }

  return {
    ...p,
    service_zip: normalizedZip || p.service_zip,
    is_after_hours: isAfterHours,
    urgency_tier: urgencyTier,
    priority_score: priorityScore,
    status,
    dispatch_on_call: dispatchOnCall,
    life_safety_hard_stop: lifeSafetyHardStop,
    emergency_fee_amount: isAfterHours && urgencyTier === 'P1' ? config.afterHoursFeeUsd : 0,
    classification_reasons: reasons
  };
}
