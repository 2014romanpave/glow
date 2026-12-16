// Vercel Node function: course waitlist -> Telegram.
// Route is chosen only from a server-side course whitelist and server env.
// Client-supplied tokens, chat ids, or course titles are never used.
const hits = new Map(); // ip -> [timestamps]
const LIMIT = 5, WINDOW = 10 * 60 * 1000;
export const MIN_FILL_MS = 3000;
const LEVELS = { beginner: 'Початківець', working: 'Працюючий перукар', experienced: 'Досвідчений майстер' };
export const VIKA_COURSES = {
  own: { pl: 'Makijaż na użytek własny', ua: 'Макіяж для себе' },
  pro: { pl: 'PRO MAKEUP od podstaw', ua: 'PRO MAKEUP з нуля' },
  up: { pl: 'Podwyższenie kwalifikacji', ua: 'Підвищення кваліфікації' },
  ws: { pl: 'Warsztat na modelce', ua: 'Майстер-клас на моделі' },
};
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

// "in" is omitted on purpose: Polish "m.in." (między innymi) would look like a domain.
const LINK_TLDS = [
  'com', 'net', 'org', 'io', 'pl', 'ua', 'ru', 'eu', 'info', 'biz', 'co', 'me', 'app', 'dev', 'xyz',
  'online', 'site', 'shop', 'link', 'pro', 'top', 'club', 'live', 'store', 'tech', 'ai', 'cc', 'tv',
  'gg', 'ly', 'gl', 'to', 'page', 'click', 'buzz', 'icu', 'vip', 'pw', 'tk', 'ml', 'ga', 'cf', 'gq',
  'su', 'xxx', 'zip', 'mov', 'de', 'uk', 'fr', 'it', 'es', 'nl', 'cz', 'sk', 'by', 'us', 'be', 'ch',
  'at', 'se', 'no', 'pt', 'ro', 'hu', 'lt', 'lv', 'ee', 'md', 'website', 'space', 'world', 'today',
  'email', 'blog', 'news', 'cloud', 'host', 'web', 'work', 'life', 'fun', 'rest', 'monster', 'quest',
  'sbs', 'cfd', 'lol', 'cyou', 'cam', 'bid', 'win',
];
const LINK_RE = new RegExp(
  [
    'https?:\\/\\/',
    'www\\.',
    't\\.me\\/',
    '<a\\b',
    `(?<!@)\\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${LINK_TLDS.join('|')})\\b`,
  ].join('|'),
  'i',
);
const SITE_HOSTS = new Set(['glowpoznan.com', 'www.glowpoznan.com', 'localhost', '127.0.0.1', '[::1]']);

export function resetHits() { hits.clear(); }

function asText(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(asText).join('\n');
  return '';
}

/** URL, HTML link, or bare domain in a name or comment. An email (name@domain) is not a link. */
export function hasLink(value) {
  const s = asText(value).replace(/[\u200B-\u200D\uFEFF\u2060]/g, '');
  if (!s) return false;
  return LINK_RE.test(s.slice(0, 20000));
}

/** pl = +48 or 9 national digits, ua = +380 or 0XX (10 digits). Anything else is foreign. */
export function phoneRegion(phone) {
  let d = String(phone ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 || (d.startsWith('48') && d.length === 11)) return 'pl';
  if ((d.startsWith('380') && d.length === 12) || (d.startsWith('0') && d.length === 10)) return 'ua';
  return 'other';
}

/** Missing stamp, or the post arrived less than ~3s after the form was shown. */
export function tooFast(shown, now = Date.now()) {
  const raw = Array.isArray(shown) ? shown[0] : shown;
  const t = typeof raw === 'string' ? Number(raw.trim()) : raw;
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 1e12) return true;
  return now - t < MIN_FILL_MS;
}

function headerValue(headers, name) {
  if (!headers) return '';
  const want = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== want) continue;
    const v = headers[key];
    const raw = Array.isArray(v) ? v[0] : v;
    return typeof raw === 'string' ? raw.trim() : '';
  }
  return '';
}

function hostAllowed(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (SITE_HOSTS.has(host)) return true;
  return host.endsWith('.vercel.app') && host.split('.').length >= 3;
}

/**
 * Reject a present Origin or Referer whose host is not this site or a Vercel preview.
 * If both headers are missing, allow the post: browser fetches always send Origin, so an
 * absent pair is a non-browser client. Those still have to pass the honeypot, link, and timing checks.
 * Localhost is allowed so a local preview can post; forging it is no stronger than omitting the header.
 */
export function sourceAllowed(headers) {
  const origin = headerValue(headers, 'origin');
  const referer = headerValue(headers, 'referer');
  if (origin && !hostAllowed(origin)) return false;
  if (referer && !hostAllowed(referer)) return false;
  return true;
}

/** Whitelist the course. Unknown course or teacher is an error, never a fallback route. */
export function resolveRoute(b) {
  const course = clip(b?.course, 40);
  const teacher = clip(b?.teacher, 20);
  if (teacher && teacher !== 'ola' && teacher !== 'vika') return { error: 'teacher' };
  if (course && !VIKA_COURSES[course]) return { error: 'course' };
  if (teacher === 'ola' && course) return { error: 'course' };
  if (teacher === 'vika' && !VIKA_COURSES[course]) return { error: 'course' };
  if (VIKA_COURSES[course]) return { teacher: 'vika', course };
  return { teacher: 'ola', course: '' };
}

export function credentials(teacher, env = process.env) {
  if (teacher === 'vika') return { token: env.GLOW_VIKA_TG_BOT_TOKEN || '', chat: env.GLOW_VIKA_TG_CHAT_ID || '' };
  return { token: env.GLOW_TG_BOT_TOKEN || '', chat: env.GLOW_TG_CHAT_ID || '' };
}

export function validate(b) {
  const route = resolveRoute(b);
  const vika = route.teacher === 'vika';
  const d = {
    name: clip(b.name, 80), phone: clip(b.phone, 32), instagram: clip(b.instagram, 60).replace(/^@/, ''),
    level: vika ? '' : clip(b.level, 20), comment: clip(b.comment, 1000), lang: b.lang === 'ua' ? 'ua' : 'pl', page: clip(b.page, 100),
    consent: b.consent === true || b.consent === 'on' || b.consent === 'true',
    teacher: route.teacher || '', course: route.course || '',
  };
  const errors = [];
  if (route.error) errors.push(route.error);
  if (d.name.length < 2) errors.push('name');
  if (!/^\+?[\d\s()-]{7,20}$/.test(d.phone) || d.phone.replace(/\D/g, '').length < 7) errors.push('phone');
  if (d.instagram && !/^[A-Za-z0-9._]{1,30}$/.test(d.instagram)) errors.push('instagram');
  if (!vika && d.level && !LEVELS[d.level]) errors.push('level');
  if (!d.consent) errors.push('consent');
  return { d, errors };
}

export function format(d, now = new Date()) {
  const when = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Warsaw', dateStyle: 'medium', timeStyle: 'short' }).format(now);
  const tel = d.phone.replace(/[^\d+]/g, '');
  const who = [`👤 <b>Імʼя:</b> ${esc(d.name)}`, `📞 <b>Телефон:</b> <a href="tel:${esc(tel)}">${esc(d.phone)}</a>`];
  if (phoneRegion(d.phone) === 'other') who.push('⚠️ numer zagraniczny');
  if (d.instagram) who.push(`📸 <b>Instagram:</b> <a href="https://instagram.com/${esc(d.instagram)}">@${esc(d.instagram)}</a>`);
  const tail = ['', `🌐 Мова сайту: ${d.lang === 'ua' ? 'українська' : 'польська'}${d.page ? ` · ${esc(d.page)}` : ''}`, `🕒 ${esc(when)} (Варшава)`];
  if (d.teacher === 'vika') {
    const course = VIKA_COURSES[d.course];
    const name = course[d.lang] || course.pl;
    const L = [`🎓 <b>Нова заявка — ${esc(name)}</b>`, '', `👩‍🏫 <b>Викладачка:</b> Вікторія`, `📚 <b>Курс:</b> ${esc(name)}`, ...who];
    if (d.comment) L.push(`💬 <b>Коментар:</b> ${esc(d.comment)}`);
    L.push(...tail);
    return L.join('\n');
  }
  const L = ['🎓 <b>Нова заявка в лист очікування — курс каре / боб-каре</b>', '', ...who];
  if (d.level) L.push(`✂️ <b>Досвід:</b> ${LEVELS[d.level]}`);
  if (d.comment) L.push(`💬 <b>Коментар:</b> ${esc(d.comment)}`);
  L.push(...tail);
  return L.join('\n');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ ok: false, error: 'method' }); }
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  b = b || {};
  if (b.website) return res.status(200).json({ ok: true }); // honeypot: pretend success, send nothing
  if (!sourceAllowed(req.headers)) return res.status(403).json({ ok: false, error: 'origin' });
  const ip = String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
  const now = Date.now(), arr = (hits.get(ip) || []).filter((t) => now - t < WINDOW);
  if (arr.length >= LIMIT) return res.status(429).json({ ok: false, error: 'rate' });
  // A link is never a real signup. Reply ok and send nothing, even if other fields are wrong.
  if (hasLink(b.name) || hasLink(b.comment)) { arr.push(now); hits.set(ip, arr); return res.status(200).json({ ok: true }); }
  const { d, errors } = validate(b);
  if (errors.length) return res.status(400).json({ ok: false, error: 'invalid', fields: errors });
  arr.push(now); hits.set(ip, arr);
  if (tooFast(b.shown, now)) return res.status(200).json({ ok: true });
  const { token, chat } = credentials(d.teacher);
  if (!token || !chat) return res.status(503).json({ ok: false, error: 'not_configured' });
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: format(d), parse_mode: 'HTML', disable_web_page_preview: true }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) return res.status(502).json({ ok: false, error: 'telegram' });
    return res.status(200).json({ ok: true });
  } catch { return res.status(502).json({ ok: false, error: 'telegram' }); }
}
