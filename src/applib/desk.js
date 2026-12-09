import crypto from 'crypto';
import { prisma } from '@/applib/prisma';

/** All prospects as plain objects with their id. */
export async function listProspects() {
  const rows = await prisma.prospect.findMany({ orderBy: { createdAt: 'desc' } });
  return rows.map((r) => ({ ...(r.data || {}), id: r.id }));
}

export async function getConfig(key) {
  const row = await prisma.deskConfig.findUnique({ where: { key } });
  return row ? row.value : null;
}

export async function setConfig(key, value, merge = false) {
  let next = value;
  if (merge) {
    const cur = (await getConfig(key)) || {};
    next = { ...cur, ...value };
  }
  await prisma.deskConfig.upsert({
    where: { key },
    create: { key, value: next },
    update: { value: next },
  });
  return next;
}

const ID_RE = /^[A-Za-z0-9_.:@+~-]{1,200}$/;
export const validId = (id) => typeof id === 'string' && ID_RE.test(id);

/** Strip the id out of the stored body and cap its size. */
export function cleanLead(lead) {
  const { id, ...rest } = lead || {};
  const json = JSON.stringify(rest);
  if (json.length > 200000) throw new Error('Lead is too large');
  return JSON.parse(json);
}

/**
 * The scanner authenticates with a bearer key. Only the SHA-256 of the key is
 * kept in the code; set SCANNER_TOKEN in the host's environment to rotate it.
 */
const SCANNER_KEY_SHA256 = '789f141d41d1cf7ea9120e6115479fcdf77cae08027cf1c01d5c867900530f85';

export function scannerAuthorized(request) {
  const header = request.headers.get('authorization') || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) return false;
  const expected = process.env.SCANNER_TOKEN
    ? crypto.createHash('sha256').update(process.env.SCANNER_TOKEN).digest()
    : Buffer.from(SCANNER_KEY_SHA256, 'hex');
  const got = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(expected, got);
}
