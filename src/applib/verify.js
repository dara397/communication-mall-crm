/**
 * Website verification for Lead Desk leads.
 *
 * A lead may only be labelled "no website" after this check has failed to find
 * one. It (1) confirms a listed website is real and belongs to the business, and
 * (2) when no website is listed, tries the domains the business would most
 * likely use and accepts one only if the page shows the business's phone number
 * or its distinctive name.
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

const GENERIC = new Set([
  'the', 'and', 'of', 'a', 'an', 'in', 'at', 'by', 'for', 'co', 'inc', 'llc', 'corp', 'company', 'ltd',
  'auto', 'automotive', 'repair', 'repairs', 'service', 'services', 'shop', 'center', 'centre', 'care',
  'studio', 'salon', 'spa', 'bar', 'grill', 'cafe', 'restaurant', 'kitchen', 'group', 'solutions',
  'plumbing', 'heating', 'air', 'conditioning', 'cleaning', 'barbershop', 'barber', 'barbers', 'body',
  'paint', 'tires', 'tire', 'express', 'and', 'oc', 'orange', 'county', 'ca', 'california', 'llp', 'pc',
]);

const PARKED = /(domain (is|may be) for sale|buy this domain|this domain is parked|parked free|domain parking|godaddy\.com\/domainsearch|sedoparking|hugedomains|dan\.com|afternic|is available for purchase|future home of something quite cool|website coming soon|under construction)/i;

/** Directories and social sites are listings, not the business's own website. */
const NOT_OWN_SITE = /(facebook\.com|instagram\.com|yelp\.com|google\.com|goo\.gl|business\.site|g\.page|mapquest|yellowpages|superpages|bbb\.org|manta\.com|nextdoor|linkedin\.com|tiktok\.com|x\.com|twitter\.com|angi\.com|homeadvisor|thumbtack|houzz|repairpal|birdeye|chamberofcommerce|styleseat|booksy|vagaro|fresha|opentable|doordash|ubereats|grubhub|linktr\.ee)/i;

const digits = (s) => String(s || '').replace(/\D/g, '');
const phone10 = (s) => { const d = digits(s); return d.length >= 10 ? d.slice(-10) : ''; };

function words(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** The words of the name that actually identify the business. */
export function distinctive(name) {
  return words(name).filter((w) => !GENERIC.has(w) && w.length > 1);
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&rsquo;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
}

async function fetchPage(url, ms = 6000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'follow', signal: ctrl.signal });
    const html = r.status < 400 ? (await r.text()).slice(0, 600000) : '';
    return { status: r.status, finalUrl: r.url || url, html };
  } catch (e) {
    const code = e?.cause?.code || e?.code || '';
    return { status: 0, finalUrl: url, html: '', error: e?.name || 'error', noDns: code === 'ENOTFOUND', badCert: /CERT|SSL|TLS/i.test(code) };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Does this page belong to the business? Returns the reason it matched, or ''.
 * Many businesses share a name, so a name match alone is never enough:
 *  - the lead's phone number appears on the page, or
 *  - every distinctive word of the name appears AND the page names the lead's
 *    city or street address.
 */
export function pageMatches(page, lead) {
  if (!page.html) return '';
  const text = htmlToText(page.html);
  if (PARKED.test(text) && text.length < 4000) return '';
  const low = text.toLowerCase().replace(/['’`]/g, '');
  const p = phone10(lead.phone);
  if (p && digits(text).includes(p)) return 'phone number matches';
  const lw = ' ' + low.replace(/[^a-z0-9]+/g, ' ') + ' ';
  const city = words(lead.city).join(' ');
  const street = (() => {
    const m = String(lead.address || '').toLowerCase().match(/^\s*(\d+)\s+([a-z0-9 ]+?)(\s+(st|street|ave|avenue|blvd|boulevard|rd|road|dr|drive|way|ln|lane|pkwy|parkway|ct|pl|hwy)\b|,|$)/);
    return m ? `${m[1]} ${m[2].trim()}` : '';
  })();
  const local = (city && lw.includes(' ' + city + ' ')) || (street && lw.includes(' ' + street.replace(/[^a-z0-9]+/g, ' ') + ' '));
  if (!local) return '';
  const host = (() => { try { return new URL(page.finalUrl).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  const dist = distinctive(lead.business);
  if (dist.length) {
    const all = dist.every((w) => lw.includes(' ' + w + ' ') || host.includes(w));
    return all ? (street && lw.includes(' ' + street + ' ') ? 'name and street address match' : 'name and city match') : '';
  }
  const full = words(lead.business).join(' ');
  return full && lw.includes(' ' + full + ' ') ? 'name and city match' : '';
}

/** Domains the business would most likely use. */
export function guessDomains(lead) {
  const w = words(lead.business);
  const noThe = w[0] === 'the' ? w.slice(1) : w;
  const trimmed = noThe.filter((x) => !['inc', 'llc', 'corp', 'co', 'ltd'].includes(x));
  const city = words(lead.city).join('');
  const bases = new Set();
  const join = (arr) => arr.join('');
  if (trimmed.length) {
    bases.add(join(trimmed));
    bases.add(trimmed.join('-'));
    bases.add(join(w));
    if (trimmed.length > 2) bases.add(join(trimmed.slice(0, 2)));
    if (trimmed.length > 1) bases.add(join(trimmed.filter((x) => x !== 'and')));
    if (city) bases.add(join(trimmed) + city);
    const d = distinctive(lead.business);
    if (d.length) bases.add(join(d));
  }
  const out = [];
  for (const b of bases) {
    if (!b || b.length < 3 || b.length > 63) continue;
    out.push(`https://${b}.com`, `https://www.${b}.com`);
  }
  for (const b of [...bases].slice(0, 3)) if (b && b.length >= 3 && b.length <= 63) out.push(`https://${b}.net`, `https://${b}.biz`);
  return [...new Set(out)].slice(0, 16);
}

/**
 * Check a lead's website. Returns
 *   { site: 'live' | 'down' | 'none' | 'unknown', website, reason, checked: [...] }
 * 'none' means no website was listed AND none of the likely domains belonged to
 * the business. It does not rule out a website on an unusual domain, which is
 * why the scanner must also search for one.
 */
export async function verifyWebsite(lead) {
  const listed = String(lead.website || '').trim();
  if (listed && !NOT_OWN_SITE.test(listed)) {
    const url = /^https?:\/\//i.test(listed) ? listed : 'https://' + listed;
    let page = await fetchPage(url);
    if (!page.status && !page.badCert && !page.noDns && url.startsWith('https://')) page = await fetchPage(url.replace('https://', 'http://'));
    if (page.status >= 200 && page.status < 400) {
      const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
      const a = host(url);
      const b = host(page.finalUrl || url);
      const sameSite = !b || a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
      if (!sameSite && !pageMatches(page, lead) && !distinctive(lead.business).some((w) => b.includes(w))) {
        return { site: 'down', website: url, reason: `listed website redirects to an unrelated site (${b})`, checked: [url] };
      }
      if (PARKED.test(htmlToText(page.html)) && htmlToText(page.html).length < 4000) {
        return { site: 'down', website: url, reason: 'listed website is a parked or placeholder page', checked: [url] };
      }
      return { site: 'live', website: page.finalUrl || url, reason: 'listed website loads', checked: [url] };
    }
    if (page.badCert) {
      return { site: 'down', website: url, reason: 'listed website shows a security (SSL certificate) error to visitors', checked: [url] };
    }
    if (page.noDns) {
      return { site: 'down', website: url, reason: 'listed website domain does not exist (no DNS record)', checked: [url] };
    }
    if ([401, 403, 429, 503].includes(page.status) || !page.status) {
      return { site: 'unknown', website: url, reason: page.status ? `site blocked our check (HTTP ${page.status})` : 'site did not respond', checked: [url] };
    }
    return { site: 'down', website: url, reason: `listed website returns HTTP ${page.status}`, checked: [url] };
  }
  const candidates = guessDomains(lead);
  const pages = await Promise.all(candidates.map(async (u) => ({ u, page: await fetchPage(u, 5000) })));
  for (const { u, page } of pages) {
    if (page.status < 200 || page.status >= 400) continue;
    if (NOT_OWN_SITE.test(page.finalUrl)) continue;
    const why = pageMatches(page, lead);
    if (why) {
      let final = page.finalUrl || u;
      try { const x = new URL(final); final = `${x.protocol}//${x.hostname}${x.pathname === '/' ? '' : x.pathname}`; } catch {}
      return { site: 'live', website: final, reason: `found ${final} (${why})`, checked: candidates };
    }
  }
  return { site: 'none', website: '', reason: 'no website listed and none of the likely domains belong to this business', checked: candidates };
}

const NO_SITE_SIGNAL = /(^|,\s*)(no website( found| listed)?( on (their|its) google profile)?[^,]*)(?=,|$)/gi;

/**
 * Apply a verification result to a lead (mutates and returns it). Only ever
 * upgrades "no website" to "live"; it never invents a "no website" label.
 */
export function applyWebsite(lead, v, today) {
  if (v.site !== 'live') return lead;
  const was = lead.site || (lead.website ? 'live' : 'none');
  if (was === 'live' && lead.website) return lead;
  lead.website = v.website;
  lead.site = 'live';
  lead.signals = String(lead.signals || '').replace(NO_SITE_SIGNAL, '').replace(/^,\s*/, '').trim();
  const note = `Website verified by desk check: ${v.website} (${v.reason.replace(/^found \S+ \(|\)$/g, '')}). Earlier "no website" label was wrong.`;
  lead.notes = lead.notes ? `${lead.notes}\n${note}` : note;
  lead.sources = { ...(lead.sources || {}), website: v.website };
  lead.log = [...(Array.isArray(lead.log) ? lead.log : []), { d: today, t: 'Website found: ' + v.website }];
  lead.updated = Date.now();
  return lead;
}
