import { NextResponse } from 'next/server';
import { auth } from '@/auth';
import { prisma } from '@/applib/prisma';
import { cleanLead, validId, hasEmail } from '@/applib/desk';

export const dynamic = 'force-dynamic';

async function guard() {
  const session = await auth();
  return session?.user ? null : NextResponse.json({ error: 'signed out' }, { status: 401 });
}

/** Create or replace one lead. */
export async function POST(request) {
  const denied = await guard();
  if (denied) return denied;
  const lead = await request.json().catch(() => null);
  if (!lead || !validId(lead.id)) return NextResponse.json({ error: 'bad lead' }, { status: 400 });
  if (!hasEmail(lead)) return NextResponse.json({ error: 'email required' }, { status: 400 });
  lead.email = String(lead.email).trim();
  const data = cleanLead(lead);
  await prisma.prospect.upsert({
    where: { id: lead.id },
    create: { id: lead.id, data },
    update: { data },
  });
  return NextResponse.json({ ok: true });
}

export async function DELETE(request) {
  const denied = await guard();
  if (denied) return denied;
  const id = new URL(request.url).searchParams.get('id');
  if (!validId(id)) return NextResponse.json({ error: 'bad id' }, { status: 400 });
  await prisma.prospect.deleteMany({ where: { id } });
  return NextResponse.json({ ok: true });
}
