import { NextResponse } from 'next/server';
import { auth } from '@/auth';
import { listProspects, getConfig } from '@/applib/desk';

export const dynamic = 'force-dynamic';

/** Everything the desk needs in one call. */
export async function GET() {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'signed out' }, { status: 401 });
  const [leads, scripts, settings, scanner] = await Promise.all([
    listProspects(),
    getConfig('scripts'),
    getConfig('settings'),
    getConfig('scanner'),
  ]);
  return NextResponse.json({
    leads,
    scripts,
    settings,
    scanner,
    user: { name: session.user.name, role: session.user.role },
  });
}
