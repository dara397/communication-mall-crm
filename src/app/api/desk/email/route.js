import { NextResponse } from 'next/server';
import { auth } from '@/auth';
import { prisma } from '@/applib/prisma';
import { cleanLead, validId } from '@/applib/desk';
import { enrichEmail, usableEmail } from '@/applib/emailfind';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * "Find email" button on the desk: checks the lead's email can receive mail, and
 * if there is no usable email, searches the business's own website for one.
 * Always searches again when pressed (ignores the once-a-day limit).
 */
export async function POST(request) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'signed out' }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!body || !validId(body.id)) return NextResponse.json({ error: 'bad id' }, { status: 400 });
  const row = await prisma.prospect.findUnique({ where: { id: body.id } });
  if (!row) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const lead = { ...(row.data || {}), id: row.id };
  delete lead.emailFind; // a manual press always searches again
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const { changed, note } = await enrichEmail(lead, today);
  if (!lead.website && !usableEmail(lead)) {
    return NextResponse.json({ ok: true, changed: false, usable: false, note: 'No website on this lead to search. Add or check the website first.', lead });
  }
  if (changed) {
    const { id, ...rest } = lead;
    await prisma.prospect.update({ where: { id: row.id }, data: { data: cleanLead(rest) } });
  }
  return NextResponse.json({ ok: true, changed, usable: usableEmail(lead), note, lead });
}
