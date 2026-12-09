import { NextResponse } from 'next/server';
import { auth } from '@/auth';
import { prisma } from '@/applib/prisma';
import { cleanLead, validId } from '@/applib/desk';
import { verifyWebsite, applyWebsite } from '@/applib/verify';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Re-check one lead's website from the desk. Saves a correction if one is found. */
export async function POST(request) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'signed out' }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!body || !validId(body.id)) return NextResponse.json({ error: 'bad id' }, { status: 400 });
  const row = await prisma.prospect.findUnique({ where: { id: body.id } });
  if (!row) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const lead = { ...(row.data || {}), id: row.id };
  const v = await verifyWebsite(lead);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  let changed = false;
  if (v.site === 'live' && (!lead.website || lead.site === 'none')) {
    applyWebsite(lead, v, today);
    changed = true;
  } else if (v.site === 'down' && lead.site !== 'down') {
    lead.site = 'down';
    lead.log = [...(Array.isArray(lead.log) ? lead.log : []), { d: today, t: 'Website check: ' + v.reason }];
    changed = true;
  }
  lead.webCheck = { d: today, result: v.site, reason: v.reason };
  const { id, ...rest } = lead;
  await prisma.prospect.update({ where: { id: row.id }, data: { data: cleanLead(rest) } });
  return NextResponse.json({ ok: true, changed, result: v, lead });
}
