import { NextResponse } from 'next/server';
import { prisma } from '@/applib/prisma';
import { getConfig, setConfig, listProspects, cleanLead, validId, scannerAuthorized } from '@/applib/desk';
import { verifyWebsite, applyWebsite } from '@/applib/verify';
import { enrichEmail } from '@/applib/emailfind';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const RUN_FIELDS = ['cursor', 'checked', 'lastRun', 'runs'];
const PATCHABLE = ['business', 'contact', 'phone', 'email', 'website', 'city', 'niche', 'signals', 'notes', 'site', 'ada', 'adaDate', 'intent', 'url', 'address', 'sources', 'inquiry', 'verified', 'webCheck', 'emailCheck', 'emailFind'];

const todayLA = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const noSite = (l) => !String(l.website || '').trim() || l.site === 'none';

/**
 * Check a new lead's email can receive mail and, when it has none that works,
 * look for one on the business's own website. Runs on a copy with a time limit
 * so a slow site can't stall the save; on timeout the lead is saved unchanged.
 */
async function emailPass(lead, today, ms = 20000) {
  const copy = JSON.parse(JSON.stringify(lead));
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  try {
    const r = await Promise.race([enrichEmail(copy, today).catch(() => null), timeout]);
    return r && r.changed ? { lead: copy, note: r.note } : null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Scanner endpoint (bearer key, no user session).
 * GET  -> scanner settings plus a compact list of existing leads for de-duplication.
 *         GET ?full=1 -> every lead with all its fields (for accuracy audits).
 * POST -> { leads: [...], config: {...} }. New leads are added; leads that already
 *         exist are left alone so nobody's edits are overwritten. config may only
 *         update the run log fields. With "import": true (one-time moves), existing
 *         leads and every config key are replaced.
 *         Before saving, every lead that arrives without a website is checked
 *         against the domains it would most likely use; if one belongs to the
 *         business the lead is corrected (returned in "corrected").
 *         Each new lead's email is then checked for deliverability; a lead with no
 *         working email has its own website searched for one. Emails found, and
 *         emails that will bounce, are returned in "emails".
 * POST { auditWebsites: true, offset, limit, dryRun } -> re-checks stored leads
 *         labelled "no website" and corrects the wrong ones.
 * POST { patch: [{ id, set: {...}, note }] } -> corrects fields on stored leads.
 */
export async function GET(request) {
  if (!scannerAuthorized(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const [scanner, leads] = await Promise.all([getConfig('scanner'), listProspects()]);
  if (new URL(request.url).searchParams.get('full') === '1') return NextResponse.json({ leads });
  return NextResponse.json({
    scanner: scanner || {},
    existing: leads.map((l) => ({
      id: l.id,
      business: l.business || '',
      city: l.city || '',
      phone: l.phone || '',
      email: l.email || '',
      website: l.website || '',
      site: l.site || '',
    })),
  });
}

async function saveData(id, lead) {
  const data = cleanLead(lead);
  await prisma.prospect.update({ where: { id }, data: { data } });
}

async function auditWebsites(body) {
  const all = (await listProspects()).filter(noSite);
  const offset = Math.max(0, parseInt(body.offset) || 0);
  const limit = Math.min(15, Math.max(1, parseInt(body.limit) || 10));
  const batch = all.slice(offset, offset + limit);
  const today = todayLA();
  const results = await Promise.all(batch.map(async (l) => ({ l, v: await verifyWebsite(l) })));
  const corrected = [];
  for (const { l, v } of results) {
    if (v.site !== 'live') continue;
    corrected.push({ id: l.id, business: l.business, website: v.website, reason: v.reason });
    if (body.dryRun !== true) await saveData(l.id, applyWebsite({ ...l }, v, today));
  }
  return {
    ok: true,
    dryRun: body.dryRun === true,
    total: all.length,
    checked: batch.length,
    nextOffset: offset + batch.length < all.length ? offset + batch.length : null,
    corrected,
    stillNoWebsite: results.filter(({ v }) => v.site !== 'live').map(({ l }) => ({ id: l.id, business: l.business, city: l.city || '', phone: l.phone || '' })),
  };
}

async function patchLeads(patches) {
  const today = todayLA();
  const done = [];
  const missing = [];
  for (const p of patches.slice(0, 100)) {
    if (!p || !validId(p.id) || !p.set || typeof p.set !== 'object') { missing.push(p?.id || '(no id)'); continue; }
    const row = await prisma.prospect.findUnique({ where: { id: p.id } });
    if (!row) { missing.push(p.id); continue; }
    const lead = { ...(row.data || {}) };
    const changed = [];
    for (const k of PATCHABLE) {
      if (k in p.set && JSON.stringify(lead[k]) !== JSON.stringify(p.set[k])) { lead[k] = p.set[k]; changed.push(k); }
    }
    if (!changed.length) continue;
    lead.log = [...(Array.isArray(lead.log) ? lead.log : []), { d: today, t: 'Corrected: ' + (p.note ? String(p.note).slice(0, 300) : changed.join(', ')) }];
    lead.updated = Date.now();
    await saveData(p.id, lead);
    done.push({ id: p.id, changed });
  }
  return { ok: true, patched: done, missing };
}

export async function POST(request) {
  if (!scannerAuthorized(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'bad request' }, { status: 400 });
  if (body.auditWebsites === true) return NextResponse.json(await auditWebsites(body));
  if (Array.isArray(body.patch)) return NextResponse.json(await patchLeads(body.patch));

  const replace = body.import === true;
  const leads = Array.isArray(body.leads) ? body.leads.slice(0, 200) : [];
  const added = [];
  const skipped = [];
  const corrected = [];
  const today = todayLA();

  const fresh = [];
  for (const lead of leads) {
    if (!lead || !validId(lead.id)) { skipped.push(lead?.id || '(no id)'); continue; }
    const exists = await prisma.prospect.findUnique({ where: { id: lead.id }, select: { id: true } });
    if (exists && !replace) { skipped.push(lead.id); continue; }
    fresh.push(lead);
  }
  // Backstop: never store a "no website" label without checking the likely domains.
  const checks = await Promise.all(fresh.map(async (l) => (noSite(l) && !replace ? verifyWebsite(l) : null)));
  for (let i = 0; i < fresh.length; i++) {
    const lead = fresh[i];
    const v = checks[i];
    if (v && v.site === 'live') {
      applyWebsite(lead, v, today);
      corrected.push({ id: lead.id, website: v.website, reason: v.reason });
    } else if (v && v.site === 'down' && lead.site !== 'down') {
      lead.site = 'down';
      lead.notes = [lead.notes, `Desk check: ${v.reason} (${v.website}).`].filter(Boolean).join('\n');
      corrected.push({ id: lead.id, website: v.website, reason: v.reason });
    }
    if (v) lead.webCheck = { d: today, result: v.site, reason: v.reason };
  }
  // Email check / find, all leads in parallel (after the website check, so a lead
  // whose site was just found or marked down is searched correctly).
  const mails = await Promise.all(fresh.map((l) => (replace ? null : emailPass(l, today))));
  const emails = [];
  for (let i = 0; i < fresh.length; i++) {
    let lead = fresh[i];
    const m = mails[i];
    if (m) {
      const before = String(lead.email || '').trim().toLowerCase();
      lead = m.lead;
      if (lead.email && String(lead.email).toLowerCase() !== before) emails.push({ id: lead.id, email: lead.email, note: m.note });
      else if (lead.emailCheck && lead.emailCheck.status === 'bad') emails.push({ id: lead.id, email: lead.email, note: 'will bounce: ' + lead.emailCheck.reason });
    }
    const data = cleanLead(lead);
    await prisma.prospect.upsert({ where: { id: lead.id }, create: { id: lead.id, data }, update: { data } });
    added.push(lead.id);
  }

  let config = null;
  if (body.config && typeof body.config === 'object') {
    if (replace) {
      for (const [key, value] of Object.entries(body.config)) {
        if (['scripts', 'settings', 'scanner'].includes(key) && value && typeof value === 'object') await setConfig(key, value);
      }
    } else {
      const patch = Object.fromEntries(RUN_FIELDS.filter((k) => k in body.config).map((k) => [k, body.config[k]]));
      if (Array.isArray(patch.checked)) patch.checked = patch.checked.slice(-1500);
      if (Array.isArray(patch.runs)) patch.runs = patch.runs.slice(-30);
      config = await setConfig('scanner', patch, true);
    }
  }
  return NextResponse.json({ ok: true, added, skipped, corrected, emails, cursor: config?.cursor });
}
