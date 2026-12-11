/**
 * Email finder + deliverability check for Lead Desk leads.
 *
 * findEmail(lead)    Reads the business's OWN website (homepage plus its contact,
 *                    about, privacy, terms and booking pages) and pulls every email
 *                    address it can find: mailto links, plain text, disguised
 *                    addresses ("name [at] domain [dot] com"), HTML entities,
 *                    Cloudflare-protected addresses, structured data / meta tags and
 *                    booking-widget data (Vagaro, Square, etc. embed the business
 *                    email in the page). Returns the best candidate and the rest.
 *
 * checkEmail(email)  Confirms the address's domain can receive mail (MX record,
 *                    falling back to an A record as mail servers do). A domain whose
 *                    DNS is broken or missing gets status 'bad': mail to it bounces.
 *
 * Only addresses found on the business's own site are ever returned. Nothing is
 * guessed (no "info@" made up from the domain).
 */
import { promises as dns } from 'dns';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

/** Free mailbox providers: real small businesses use them, and they always have MX. */
export const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'aol.com', 'outlook.com', 'hotmail.com', 'live.com',
  'msn.com', 'icloud.com', 'me.com', 'mac.com', 'att.net', 'sbcglobal.net', 'comcast.net', 'verizon.net',
  'cox.net', 'charter.net', 'earthlink.net', 'protonmail.com', 'proton.me', 'gmx.com', 'mail.com', 'zoho.com',
]);

/** Domains whose addresses are never the business's own (platforms, examples, trackers). */
const JUNK_DOMAIN = /(^|\.)(example\.(com|org|net)|domain\.com|yourdomain\.com|mydomain\.com|email\.com|test\.com|sentry\.io|sentry-next\.wixpress\.com|wixpress\.com|wix\.com|squarespace\.com|godaddy\.com|secureserver\.net|weebly\.com|shopify\.com|wordpress\.(com|org)|schema\.org|w3\.org|google\.com|facebook\.com|vagaro\.com|square\.site|squareup\.com|booksy\.com|fresha\.com|styleseat\.com|mindbodyonline\.com|yelp\.com|sentry\.wixpress\.com|cloudflare\.com|jquery\.com|getbootstrap\.com|fontawesome\.com|latofonts\.com|typekit\.net|png|jpg|jpeg|gif|webp|svg|css|js)$/i;

/** Local parts that are placeholders or never answered. */
const JUNK_LOCAL = /^(you|your|yourname|your\.name|name|user|username|email|example|test|someone|john\.?doe|jane\.?doe|first\.?last|firstname|noreply|no-reply|donotreply|do-not-reply|mailer-daemon|postmaster|abuse|privacy-policy|wix|sentry|hostmaster|webmaster)$/i;

/** Words that mean an address belongs to the web designer, not the business. */
const CREDIT = /(designed|developed|built|powered|website|site|web design|hosted|maintained)\s+(by|with)\b/i;

const PREFERRED_LOCAL = /^(info|office|contact|hello|service|services|sales|appointments?|booking|bookings|admin|support|team|frontdesk|front\.desk|dispatch|owner|manager|help|inquiries|inquiry|enquiries|mail|customerservice)$/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g;

const PAGE_HINT = /(contact|about|privacy|terms|legal|book|booking|appointment|schedule|location|visit|team|staff|reach|get-in-touch|request|quote|estimate)/i;
const FIXED_PATHS = ['/contact', '/contact-us', '/about', '/about-us', '/privacy-policy', '/privacy'];

export const hostOf = (u) => { try { return new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
const domainOf = (email) => String(email || '').split('@')[1]?.toLowerCase() || '';

/** Undo the common ways sites disguise addresses, then decode entities. */
export function deobfuscate(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&(commat|#64);/gi, '@')
    .replace(/&period;/gi, '.')
    .replace(/%40/g, '@')
    .replace(/\\u0040/gi, '@')
    .replace(/\s*[\[\(\{<]\s*at\s*[\]\)\}>]\s*/gi, '@')
    .replace(/\s*[\[\(\{<]\s*dot\s*[\]\)\}>]\s*/gi, '.')
    .replace(/([A-Za-z0-9._%+-]+)\s+at\s+([A-Za-z0-9-]+)\s+dot\s+([A-Za-z]{2,24})\b/gi, '$1@$2.$3');
}

/** Cloudflare "email protection" stores the address XOR-encoded in data-cfemail. */
export function decodeCfEmail(hex) {
  try {
    const key = parseInt(hex.slice(0, 2), 16);
    let out = '';
    for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
    return out;
  } catch { return ''; }
}

const clean = (e) => String(e || '').trim().replace(/^mailto:/i, '').split('?')[0].replace(/[.,;:]+$/, '').toLowerCase();

export function isJunk(email) {
  const e = clean(email);
  const [local, dom] = e.split('@');
  if (!local || !dom) return true;
  if (JUNK_LOCAL.test(local) || JUNK_DOMAIN.test(dom)) return true;
  if (/\d+x\d*$/.test(local) || /^[0-9a-f]{16,}$/i.test(local)) return true; // image@2x, hashes
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(local)) return true;
  return false;
}

/**
 * Pull candidate addresses out of one page's HTML.
 * Each candidate: { email, how: 'mailto'|'data'|'text'|'cloudflare'|'raw', credit: bool }
 */
export function extractEmails(html) {
  const raw = String(html || '');
  const found = [];
  const push = (email, how, ctx) => {
    const e = clean(email);
    if (!e.includes('@') || isJunk(e)) return;
    found.push({ email: e, how, credit: CREDIT.test(String(ctx || '')) });
  };
  // 1) mailto links (with the link text around them for the designer-credit check)
  for (const m of raw.matchAll(/<a\b[^>]*href\s*=\s*["']\s*mailto:([^"'?\s>]+)[^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
    const before = raw.slice(Math.max(0, m.index - 120), m.index).replace(/<[^>]+>/g, ' ');
    push(deobfuscate(safeDecode(m[1])), 'mailto', before + ' ' + m[2]);
  }
  for (const m of raw.matchAll(/mailto:([^"'?\s<>]+)/gi)) push(deobfuscate(safeDecode(m[1])), 'mailto', '');
  // 2) Cloudflare-protected addresses
  for (const m of raw.matchAll(/data-cfemail\s*=\s*["']([0-9a-f]+)["']/gi)) push(decodeCfEmail(m[1]), 'cloudflare', '');
  for (const m of raw.matchAll(/\/cdn-cgi\/l\/email-protection#([0-9a-f]+)/gi)) push(decodeCfEmail(m[1]), 'cloudflare', '');
  // 3) structured data, meta tags and embedded widget JSON ("email":"x@y.com")
  for (const m of raw.matchAll(/\\?["']email\\?["']\s*:\s*\\?["']([^"'\\]+)\\?["']/gi)) push(deobfuscate(m[1]), 'data', '');
  for (const m of raw.matchAll(/<meta\b[^>]*content\s*=\s*["']([^"']*@[^"']*)["'][^>]*>/gi)) {
    for (const e of deobfuscate(m[1]).match(EMAIL_RE) || []) push(e, 'data', '');
  }
  // 4) visible text, after removing scripts/styles and undoing disguises
  const text = deobfuscate(raw.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' '));
  for (const m of text.matchAll(EMAIL_RE)) push(m[0], 'text', text.slice(Math.max(0, m.index - 80), m.index));
  // 5) anything else in the raw source (inline scripts, widget config); weakest signal
  for (const m of deobfuscate(raw).matchAll(EMAIL_RE)) push(m[0], 'raw', '');
  return found;
}
function safeDecode(s) { try { return decodeURIComponent(s); } catch { return s; } }

/** Same-site links on a page that are likely to carry contact details. */
export function contactLinks(html, baseUrl) {
  const base = hostOf(baseUrl);
  const out = [];
  for (const m of String(html || '').matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]{0,120}?)<\/a>/gi)) {
    const href = m[1].trim();
    if (/^(mailto|tel|sms|javascript):/i.test(href)) continue;
    let url;
    try { url = new URL(href, baseUrl); } catch { continue; }
    if (!/^https?:$/.test(url.protocol) || hostOf(url.href) !== base) continue;
    const label = m[2].replace(/<[^>]+>/g, ' ');
    if (!PAGE_HINT.test(url.pathname) && !PAGE_HINT.test(label)) continue;
    if (/\.(pdf|jpe?g|png|gif|webp|zip|docx?)$/i.test(url.pathname)) continue;
    url.hash = '';
    out.push(url.href);
  }
  return [...new Set(out)];
}

async function fetchPage(url, ms = 6000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'follow', signal: ctrl.signal });
    const type = r.headers.get('content-type') || '';
    const html = r.status < 400 && /html|text/i.test(type || 'text/html') ? (await r.text()).slice(0, 800000) : '';
    return { status: r.status, finalUrl: r.url || url, html };
  } catch (e) {
    return { status: 0, finalUrl: url, html: '', error: e?.name || 'error' };
  } finally {
    clearTimeout(t);
  }
}

/** Same-site script files (single-page apps keep their text, including emails, in these). */
export function scriptSrcs(html, baseUrl) {
  const base = hostOf(baseUrl);
  const out = [];
  for (const m of String(html || '').matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
    let u;
    try { u = new URL(m[1], baseUrl); } catch { continue; }
    if (hostOf(u.href) !== base || !/^https?:$/.test(u.protocol)) continue;
    if (/(jquery|bootstrap|analytics|gtag|recaptcha|polyfill)/i.test(u.pathname)) continue;
    out.push(u.href);
  }
  return [...new Set(out)];
}

async function fetchScript(url, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: '*/*' }, redirect: 'follow', signal: ctrl.signal });
    return r.status < 400 ? (await r.text()).slice(0, 3000000) : '';
  } catch { return ''; } finally { clearTimeout(t); }
}

/** Score candidates: own domain and mailto links win; designer credits lose. */
export function rankCandidates(cands, siteHost) {
  const by = new Map();
  for (const c of cands) {
    const cur = by.get(c.email) || { email: c.email, score: 0, how: new Set(), pages: new Set(), credit: false };
    cur.how.add(c.how);
    if (c.page) cur.pages.add(c.page);
    cur.credit = cur.credit || c.credit;
    by.set(c.email, cur);
  }
  const site = String(siteHost || '').replace(/^www\./, '');
  const out = [];
  for (const c of by.values()) {
    const dom = domainOf(c.email);
    const local = c.email.split('@')[0];
    let s = 0;
    if (site && (dom === site || dom.endsWith('.' + site) || site.endsWith('.' + dom))) s += 5;
    else if (FREE_MAIL.has(dom)) s += 2;
    if (c.how.has('mailto')) s += 3;
    if (c.how.has('cloudflare')) s += 3;
    if (c.how.has('data')) s += 2;
    if (c.how.has('text')) s += 1;
    if (PREFERRED_LOCAL.test(local)) s += 1;
    s += Math.min(2, c.pages.size - 1);
    if (c.credit) s -= 8;
    out.push({ email: c.email, score: s, how: [...c.how], pages: [...c.pages].slice(0, 3) });
  }
  return out.sort((a, b) => b.score - a.score || a.email.localeCompare(b.email));
}

/**
 * Find the business's email on its own website.
 * Returns { email, candidates, checked, reason }.
 * email is '' when nothing usable was found (or only a designer's/other company's address).
 */
export async function findEmail(lead, { maxPages = 8, timeoutMs = 6000 } = {}) {
  const listed = String(lead.website || '').trim();
  if (!listed) return { email: '', candidates: [], checked: [], reason: 'no website to search' };
  const start = /^https?:\/\//i.test(listed) ? listed : 'https://' + listed;
  const home = await fetchPage(start, timeoutMs);
  if (!home.html) return { email: '', candidates: [], checked: [start], reason: home.status ? `website returned HTTP ${home.status}` : 'website did not load' };
  const root = (() => { try { const u = new URL(home.finalUrl || start); return `${u.protocol}//${u.host}`; } catch { return start.replace(/\/+$/, ''); } })();
  const siteHost = hostOf(root);
  const cands = extractEmails(home.html).map((c) => ({ ...c, page: home.finalUrl || start }));
  const linked = contactLinks(home.html, root);
  const extra = [...new Set([...linked, ...FIXED_PATHS.map((p) => root + p)])].filter((u) => u !== home.finalUrl).slice(0, maxPages - 1);
  const pages = await Promise.all(extra.map((u) => fetchPage(u, timeoutMs)));
  const checked = [home.finalUrl || start];
  pages.forEach((p, i) => {
    if (!p.html) return;
    if (hostOf(p.finalUrl) !== siteHost) return; // redirected off-site
    checked.push(p.finalUrl || extra[i]);
    for (const c of extractEmails(p.html)) cands.push({ ...c, page: p.finalUrl || extra[i] });
  });
  let ranked = rankCandidates(cands, siteHost);
  // Sites built as single-page apps render their text with JavaScript, so a plain
  // fetch sees no email. Look in the site's own script bundle, accepting only
  // addresses on the business's own domain (bundles also contain library emails).
  if (!ranked.some((c) => c.score > 0)) {
    const srcs = scriptSrcs(home.html, root).slice(0, 2);
    const bodies = await Promise.all(srcs.map((u) => fetchScript(u)));
    bodies.forEach((js, i) => {
      if (!js) return;
      checked.push(srcs[i]);
      for (const m of deobfuscate(js).matchAll(EMAIL_RE)) {
        const e = clean(m[0]);
        const dom = domainOf(e);
        if (!isJunk(e) && siteHost && (dom === siteHost || dom.endsWith('.' + siteHost))) cands.push({ email: e, how: 'script', credit: false, page: srcs[i] });
      }
    });
    ranked = rankCandidates(cands, siteHost);
  }
  const best = ranked.find((c) => c.score > 0);
  if (!best) {
    return { email: '', candidates: ranked, checked, reason: ranked.length ? 'only found addresses that belong to someone else (e.g. the web designer)' : `no email on ${checked.length} page${checked.length === 1 ? '' : 's'} of the website` };
  }
  return { email: best.email, candidates: ranked, checked, reason: `found on ${best.pages[0] || 'the website'} (${best.how.join(', ')})` };
}

/**
 * Can this address receive mail? Never sends anything.
 * Returns { status: 'ok' | 'bad' | 'unknown', reason, email }.
 */
export async function checkEmail(email, { resolver = dns } = {}) {
  const e = clean(email);
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,24}$/i.test(e)) return { status: 'bad', reason: 'not a valid email address', email: e };
  if (isJunk(e)) return { status: 'bad', reason: 'placeholder or no-reply address', email: e };
  const dom = domainOf(e);
  if (FREE_MAIL.has(dom)) return { status: 'ok', reason: `${dom} mailbox`, email: e };
  try {
    const mx = await resolver.resolveMx(dom);
    const hosts = (mx || []).filter((r) => r && r.exchange && r.exchange !== '.');
    if (hosts.length) return { status: 'ok', reason: `${dom} accepts mail (${hosts.sort((a, b) => a.priority - b.priority)[0].exchange})`, email: e };
    if ((mx || []).some((r) => r && r.exchange === '.')) return { status: 'bad', reason: `${dom} says it does not accept email`, email: e };
  } catch (err) {
    const code = err?.code || '';
    if (code === 'ENOTFOUND' || code === 'ENODOMAIN') return { status: 'bad', reason: `${dom} does not exist (no DNS record), so mail to it bounces`, email: e };
    if (code === 'ESERVFAIL' || code === 'EREFUSED') return { status: 'bad', reason: `${dom}'s DNS is broken (its name servers refuse to answer), so mail to it bounces`, email: e };
    if (code !== 'ENODATA') return { status: 'unknown', reason: `could not check ${dom} (${code || 'DNS error'})`, email: e };
  }
  // No MX record: mail servers fall back to the domain's A record.
  try {
    const a = await resolver.resolve4(dom);
    if (a && a.length) return { status: 'unknown', reason: `${dom} has no mail (MX) record; mail may not be delivered`, email: e };
  } catch {}
  return { status: 'bad', reason: `${dom} has no mail server`, email: e };
}

/** A lead's email is usable unless a check said it will bounce. */
export const usableEmail = (l) => /@/.test(String(l.email || '')) && !(l.emailCheck && l.emailCheck.status === 'bad' && l.emailCheck.email === clean(l.email));

/**
 * Find and/or check the email on one lead (mutates and returns { lead, changed, note }).
 * - Lead has an email with no current check: check it.
 * - Lead has no usable email and a website that isn't known to be dead: search the site.
 */
export async function enrichEmail(lead, today, opts = {}) {
  const log = (t) => { lead.log = [...(Array.isArray(lead.log) ? lead.log : []), { d: today, t }]; };
  let changed = false;
  let note = '';
  const email = clean(lead.email);
  if (email && !(lead.emailCheck && lead.emailCheck.email === email)) {
    const c = await checkEmail(email, opts);
    lead.emailCheck = { d: today, email, status: c.status, reason: c.reason };
    changed = true;
    note = c.reason;
    if (c.status === 'bad') log(`Email check: ${email} will bounce (${c.reason})`);
  }
  const siteDead = lead.site === 'none' || (lead.webCheck && lead.webCheck.result === 'down' && /DNS|does not exist|parked|placeholder/i.test(lead.webCheck.reason || ''));
  if (!usableEmail(lead) && lead.website && !siteDead && !(lead.emailFind && lead.emailFind.d === today)) {
    const f = await findEmail(lead, opts);
    lead.emailFind = { d: today, found: f.email, reason: f.reason, pages: f.checked.length };
    changed = true;
    if (f.email && f.email !== email) {
      const c = await checkEmail(f.email, opts);
      if (c.status !== 'bad') {
        const prev = email;
        lead.email = f.email;
        lead.emailCheck = { d: today, email: f.email, status: c.status, reason: c.reason };
        lead.sources = { ...(lead.sources || {}), email: f.candidates[0]?.pages?.[0] || lead.website };
        log(prev ? `Email replaced: ${prev} bounces, found ${f.email} on the website` : `Email found on the website: ${f.email}`);
        note = `found ${f.email}`;
      } else {
        note = `found ${f.email} but it would bounce (${c.reason})`;
      }
    } else if (!note) {
      note = f.reason;
    }
  }
  if (changed) lead.updated = Date.now();
  return { lead, changed, note };
}
