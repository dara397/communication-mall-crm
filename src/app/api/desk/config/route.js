import { NextResponse } from 'next/server';
import { auth } from '@/auth';
import { setConfig } from '@/applib/desk';

export const dynamic = 'force-dynamic';

const KEYS = new Set(['scripts', 'settings', 'scanner']);
// The desk may only change the scanner's own settings, never its run log.
const SCANNER_FIELDS = ['niches', 'areas', 'keywords', 'minAda', 'maxNew', 'noweb', 'ada', 'intent', 'emailFirst', 'pairsPerRun'];

export async function PUT(request) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'signed out' }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!body || !KEYS.has(body.key) || typeof body.value !== 'object' || body.value === null) {
    return NextResponse.json({ error: 'bad request' }, { status: 400 });
  }
  let value = body.value;
  if (body.key === 'scanner') {
    value = Object.fromEntries(SCANNER_FIELDS.filter((k) => k in body.value).map((k) => [k, body.value[k]]));
  }
  if (JSON.stringify(value).length > 200000) return NextResponse.json({ error: 'too large' }, { status: 413 });
  const saved = await setConfig(body.key, value, body.key === 'scanner');
  return NextResponse.json({ ok: true, value: saved });
}
