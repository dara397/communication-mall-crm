import { NextResponse } from 'next/server';
import { prisma } from '@/applib/prisma';
import { getConfig, setConfig, listProspects, cleanLead, validId, scannerAuthorized, hasEmail } from '@/applib/desk';

export const dynamic = 'force-dynamic';

const RUN_FIELDS = ['cursor', 'checked', 'lastRun', 'runs'];

/**
 * Scanner endpoint (bearer key, no user session).
 * GET  -> scanner settings plus a compact list of existing leads for de-duplication.
 * Every lead must have an email address; leads without one are rejected.
 * POST -> { leads: [...], config: {...} }. New leads are added; leads that already
 *         exist are left alone so nobody's edits are overwritten. config may only
 *         update the run log fields. With "import": true (one-time moves), existing
 *         leads and every config key are replaced.
 */
export async function GET(request) {
  if (!scannerAuthorized(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const [scanner, leads] = await Promise.all([getConfig('scanner'), listProspects({ all: true })]);
  return NextResponse.json({
    scanner: { ...(scanner || {}), emailFirst: true, requireEmail: true },
    rules: 'Every lead MUST include a valid email address. Leads without an email are rejected; do not send them.',
    existing: leads.map((l) => ({
      id: l.id,
      business: l.business || '',
      city: l.city || '',
      phone: l.phone || '',
      email: l.email || '',
      website: l.website || '',
    })),
  });
}

export async function POST(request) {
  if (!scannerAuthorized(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'bad request' }, { status: 400 });
  // One-time cleanup: permanently delete stored leads that have no valid email.
  // { "purgeNoEmail": true, "dryRun": true } only lists what would be deleted; "keep": [ids] spares leads.
  if (body.purgeNoEmail === true) {
    const all = await listProspects({ all: true });
    const keep = new Set(Array.isArray(body.keep) ? body.keep : []);
    const targets = all.filter((l) => !hasEmail(l) && !keep.has(l.id)).map((l) => ({ id: l.id, business: l.business || '' }));
    if (body.dryRun !== true && targets.length) {
      await prisma.prospect.deleteMany({ where: { id: { in: targets.map((t) => t.id) } } });
    }
    return NextResponse.json({ ok: true, dryRun: body.dryRun === true, deleted: targets.length, leads: targets });
  }
  const replace = body.import === true;
  const leads = Array.isArray(body.leads) ? body.leads.slice(0, 200) : [];
  const added = [];
  const skipped = [];
  const noEmail = [];
  for (const lead of leads) {
    if (!lead || !validId(lead.id)) { skipped.push(lead?.id || '(no id)'); continue; }
    if (!hasEmail(lead)) { noEmail.push(lead.id); continue; }
    lead.email = String(lead.email).trim();
    const data = cleanLead(lead);
    const exists = await prisma.prospect.findUnique({ where: { id: lead.id }, select: { id: true } });
    if (exists && !replace) { skipped.push(lead.id); continue; }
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
  return NextResponse.json({ ok: true, added, skipped, noEmail, cursor: config?.cursor });
}
