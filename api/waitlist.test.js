import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import handler, { MIN_FILL_MS, credentials, format, hasLink, phoneRegion, resetHits, resolveRoute, sourceAllowed, tooFast, validate } from './waitlist.js';

const ENV_KEYS = ['GLOW_TG_BOT_TOKEN', 'GLOW_TG_CHAT_ID', 'GLOW_VIKA_TG_BOT_TOKEN', 'GLOW_VIKA_TG_CHAT_ID'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const OLA = { token: 'test-ola-token', chat: 'test-ola-chat' };
const VIKA = { token: 'test-vika-token', chat: 'test-vika-chat' };

let calls;
let fetchImpl;

function installFetch(impl) {
  fetchImpl = impl;
  globalThis.fetch = async (url, opts) => impl(url, opts);
}

before(() => {
  process.env.GLOW_TG_BOT_TOKEN = OLA.token;
  process.env.GLOW_TG_CHAT_ID = OLA.chat;
  process.env.GLOW_VIKA_TG_BOT_TOKEN = VIKA.token;
  process.env.GLOW_VIKA_TG_CHAT_ID = VIKA.chat;
});

after(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(() => {
  resetHits();
  calls = [];
  installFetch(async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ ok: true }) };
  });
});

let seq = 0;
function res() {
  const out = { statusCode: 0, headers: {}, body: null };
  out.setHeader = (k, v) => { out.headers[k] = v; };
  out.status = (c) => { out.statusCode = c; return out; };
  out.json = (b) => { out.body = b; return out; };
  return out;
}
function req(method, body, ip, headers = {}) {
  seq += 1;
  return { method, body, headers: { 'x-forwarded-for': ip || `203.0.113.${seq}`, ...headers }, socket: {} };
}
const person = { name: 'Anna Kowalska', phone: '+48 600 100 200', instagram: '@anna.glow', comment: 'proszę o termin', consent: true, lang: 'pl', page: '/kursy', shown: Date.now() - 10_000 };

function sent() {
  assert.equal(calls.length, 1);
  return calls[0];
}

test('legacy Ola submission without course fields uses the Ola bot and the original title', async () => {
  const out = res();
  await handler(req('POST', { ...person, level: 'working' }), out);
  assert.equal(out.statusCode, 200);
  assert.deepEqual(out.body, { ok: true });
  const hit = sent();
  assert.equal(hit.url, `https://api.telegram.org/bot${OLA.token}/sendMessage`);
  assert.equal(hit.body.chat_id, OLA.chat);
  assert.match(hit.body.text, /курс каре \/ боб-каре/);
  assert.match(hit.body.text, /Працюючий перукар/);
  assert.doesNotMatch(hit.body.text, /Вікторія|PRO MAKEUP/);
  assert.doesNotMatch(hit.body.text, /zagraniczny/);
});

test('each Viktoria course routes only to her bot with teacher and course title', async () => {
  const expect = {
    own: 'Makijaż na użytek własny',
    pro: 'PRO MAKEUP od podstaw',
    up: 'Podwyższenie kwalifikacji',
    ws: 'Warsztat na modelce',
  };
  for (const [course, title] of Object.entries(expect)) {
    calls = [];
    const out = res();
    await handler(req('POST', { ...person, teacher: 'vika', course, level: 'experienced', lang: 'pl' }), out);
    assert.equal(out.statusCode, 200, course);
    const hit = sent();
    assert.equal(hit.url, `https://api.telegram.org/bot${VIKA.token}/sendMessage`);
    assert.equal(hit.body.chat_id, VIKA.chat);
    assert.match(hit.body.text, new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(hit.body.text, /Викладачка:.*Вікторія/);
    assert.doesNotMatch(hit.body.text, /Досвід|каре \/ боб-каре/);
    assert.equal(hit.url.includes(OLA.token), false);
  }
});

test('Ukrainian Viktoria signup uses the Ukrainian course name', async () => {
  const out = res();
  await handler(req('POST', { ...person, teacher: 'vika', course: 'own', lang: 'ua', page: '/ua/kursy' }), out);
  assert.match(sent().body.text, /Макіяж для себе/);
  assert.match(sent().body.text, /українська/);
});

test('a course id alone, without a teacher field, still routes to Viktoria', async () => {
  const out = res();
  await handler(req('POST', { ...person, course: 'ws' }), out);
  assert.equal(sent().body.chat_id, VIKA.chat);
  assert.match(sent().body.text, /Warsztat na modelce/);
});

test('client token and chat id are ignored', async () => {
  const out = res();
  await handler(req('POST', {
    ...person, teacher: 'vika', course: 'pro',
    token: 'client-token', chat_id: 'client-chat',
    GLOW_VIKA_TG_BOT_TOKEN: 'client-vika-token', GLOW_TG_BOT_TOKEN: 'client-ola-token',
  }), out);
  const hit = sent();
  assert.equal(hit.url, `https://api.telegram.org/bot${VIKA.token}/sendMessage`);
  assert.equal(hit.body.chat_id, VIKA.chat);
  assert.equal(JSON.stringify(hit).includes('client-'), false);
});

test('unknown course, unknown teacher, and crossed routes are rejected and send nothing', async () => {
  for (const body of [
    { ...person, course: 'hair' },
    { ...person, course: 'own', teacher: 'ola' },
    { ...person, teacher: 'vika' },
    { ...person, teacher: 'someone', course: 'own' },
    { ...person, course: '<b>x</b>' },
  ]) {
    calls = [];
    const out = res();
    await handler(req('POST', body), out);
    assert.equal(out.statusCode, 400);
    assert.equal(out.body.ok, false);
    assert.equal(calls.length, 0);
  }
});

test('missing consent, bad phone, and invalid Ola level are rejected', async () => {
  for (const body of [
    { ...person, consent: false },
    { ...person, phone: '12' },
    { ...person, level: 'master' },
    { ...person, consent: 'no' },
  ]) {
    calls = [];
    const out = res();
    await handler(req('POST', body), out);
    assert.equal(out.statusCode, 400);
    assert.equal(out.body.error, 'invalid');
    assert.equal(calls.length, 0);
  }
  const noConsent = validate({ ...person, consent: false });
  assert.ok(noConsent.errors.includes('consent'));
});

test('hairdresser level is not required for makeup and an invalid level is dropped', async () => {
  const out = res();
  await handler(req('POST', { ...person, course: 'up', level: 'not-a-level' }), out);
  assert.equal(out.statusCode, 200);
  assert.doesNotMatch(sent().body.text, /Досвід|not-a-level/);
});

test('honeypot, GET, and OPTIONS never send', async () => {
  for (const [method, body] of [['POST', { ...person, website: 'http://spam' }], ['GET', person], ['OPTIONS', person]]) {
    calls = [];
    const out = res();
    await handler(req(method, body), out);
    assert.equal(calls.length, 0);
    if (method === 'POST') assert.deepEqual(out.body, { ok: true });
    else assert.equal(out.statusCode, 405);
  }
});

test('rate limit stops the sixth post and does not send it', async () => {
  const ip = '198.51.100.20';
  for (let i = 0; i < 5; i++) {
    const out = res();
    await handler(req('POST', person, ip), out);
    assert.equal(out.statusCode, 200);
  }
  calls = [];
  const blocked = res();
  await handler(req('POST', person, ip), blocked);
  assert.equal(blocked.statusCode, 429);
  assert.equal(calls.length, 0);
});

test('a missing Viktoria secret fails closed and does not use the Ola bot', async () => {
  delete process.env.GLOW_VIKA_TG_BOT_TOKEN;
  try {
    const out = res();
    await handler(req('POST', { ...person, course: 'pro' }), out);
    assert.equal(out.statusCode, 503);
    assert.equal(out.body.error, 'not_configured');
    assert.equal(calls.length, 0);
  } finally {
    process.env.GLOW_VIKA_TG_BOT_TOKEN = VIKA.token;
  }
});

test('telegram failure is reported as failure', async () => {
  installFetch(async () => ({ ok: false, json: async () => ({ ok: false }) }));
  const out = res();
  await handler(req('POST', person), out);
  assert.equal(out.statusCode, 502);
  assert.equal(out.body.ok, false);
});

test('resolveRoute and credentials stay on the server whitelist', () => {
  assert.deepEqual(resolveRoute({}), { teacher: 'ola', course: '' });
  assert.deepEqual(resolveRoute({ course: 'pro' }), { teacher: 'vika', course: 'pro' });
  assert.equal(resolveRoute({ course: 'nope' }).error, 'course');
  assert.equal(credentials('vika').token, VIKA.token);
  assert.equal(credentials('ola').chat, OLA.chat);
  const text = format({ name: 'A', phone: '+48 600 100 200', instagram: '', level: '', comment: '', lang: 'pl', page: '', teacher: 'ola', course: '' }, new Date('2026-11-07T10:00:00Z'));
  assert.match(text, /каре \/ боб-каре/);
  assert.doesNotMatch(text, /zagraniczny/);
  const foreign = format({ name: 'A', phone: '(518) 907-4849', instagram: '', level: '', comment: '', lang: 'pl', page: '', teacher: 'ola', course: '' }, new Date('2026-11-07T10:00:00Z'));
  assert.match(foreign, /⚠️ numer zagraniczny/);
  assert.match(foreign, /518\) 907-4849/);
});

const HIBER_COMMENT = [
  'Introducing HiberChat – an AI-powered All-in-One Business Growth Platform!',
  '',
  'Create stunning websites in minutes, automate customer support 24/7, generate AI-powered blogs and social media content, publish posts directly to your social accounts, capture leads, and grow your business online — all from one powerful AI-powered platform.',
  'With HiberChat, you can:',
  '',
  'Create professional websites using AI.',
  'Add intelligent AI agents to engage website visitors.',
  'Automate customer support 24/7.',
  'Generate social media posts with AI.',
  'Capture leads and convert visitors into customers.',
  'Answer customer questions automatically.',
  '',
  'SPECIAL OFFER:',
  'Enjoy FREE access to up to 10 websites and 10 AI agents. No credit card required!',
  '',
  'Start building your website today!',
  '',
  'Explore: https://hiberchat.com',
  '',
  'Best regards,',
  'Suraj Kumar',
  'HiberChat Pages & Chat',
].join('\n');

const hiber = {
  name: 'HiberChat', phone: '(518) 907-4849', comment: HIBER_COMMENT,
  consent: true, lang: 'pl', page: '/kursy', shown: Date.now() - 10_000,
};

async function posted(body, headers) {
  calls = [];
  const out = res();
  await handler(req('POST', body, undefined, headers), out);
  return out;
}

test('the 14 Dec HiberChat signup is dropped for Ola and for Viktoria', async () => {
  assert.match(HIBER_COMMENT, /https:\/\/hiberchat\.com/);
  for (const body of [hiber, { ...hiber, teacher: 'vika', course: 'pro', lang: 'pl', page: '/kursy' }]) {
    const out = await posted(body);
    assert.equal(out.statusCode, 200);
    assert.deepEqual(out.body, { ok: true });
    assert.equal(calls.length, 0);
  }
  const polishPhone = await posted({ ...hiber, phone: '+48 600 100 200' });
  assert.equal(polishPhone.statusCode, 200);
  assert.equal(calls.length, 0);
});

test('a link in the name or the comment is dropped, including hidden characters', async () => {
  const samples = [
    { ...person, name: 'https://spam.example' },
    { ...person, name: 'www.spam.example' },
    { ...person, comment: 'see www.hiberchat.com' },
    { ...person, comment: 't.me/hiberchat' },
    { ...person, comment: '<a href="https://hiberchat.com">book</a>' },
    { ...person, comment: 'HTTPS://HIBERCHAT.COM/offer' },
    { ...person, comment: 'visit hiberchat.net today' },
    { ...person, comment: 'or hiberchat.io' },
    { ...person, comment: 'bit.ly/abc' },
    { ...person, comment: `https://hiber\u200bchat.com` },
    { ...person, comment: ['not a link', 'https://hiberchat.com'] },
  ];
  for (const body of samples) {
    const out = await posted(body);
    assert.equal(out.statusCode, 200, JSON.stringify(body.comment ?? body.name));
    assert.deepEqual(out.body, { ok: true });
    assert.equal(calls.length, 0);
  }
});

test('ordinary sentences with dots, and an email address, are not treated as links', () => {
  const safe = [
    'Dzień dobry. Proszę o termin, np. w sobotę, godz. 15.',
    'ul. Głogowska 12, m.in. koloryzacja. dr. Anna.',
    'pl. Wolności. ok. dziękuję, itp.',
    'sp. z o.o.',
    'Anna K. Nowak',
    '3.5 roku. 100.00 zł',
    'Хочу на курс. Є досвід.',
    'Добрий день. Мене звати Олена.',
    'Proszę o kontakt: anna.kowalska@gmail.com.',
    'napisz na ola@glow.pl',
    'using AI. Create websites.',
    '<about me>',
    'HiberChat',
    'in the U.S. tomorrow',
    'P.S. dziękuję',
  ];
  for (const text of safe) {
    assert.equal(hasLink(text), false, text);
    assert.equal(hasLink(text), false, text);
  }
  assert.equal(hasLink('https://hiberchat.com'), true);
  assert.equal(hasLink('hiberchat.com'), true);
});

test('a normal Polish signup is delivered to Ola without a foreign-number warning', async () => {
  const out = await posted({
    ...person,
    name: 'Anna Kowalska',
    phone: '600 100 200',
    comment: 'Dzień dobry. Proszę o termin, np. w sobotę, godz. 15, ul. Głogowska. m.in. koloryzacja.',
    level: 'beginner',
    lang: 'pl',
    page: '/kursy',
  });
  assert.equal(out.statusCode, 200);
  const hit = sent();
  assert.equal(hit.url, `https://api.telegram.org/bot${OLA.token}/sendMessage`);
  assert.equal(hit.body.chat_id, OLA.chat);
  assert.match(hit.body.text, /курс каре \/ боб-каре/);
  assert.match(hit.body.text, /Anna Kowalska/);
  assert.match(hit.body.text, /Dzień dobry/);
  assert.match(hit.body.text, /польська/);
  assert.doesNotMatch(hit.body.text, /zagraniczny/);
});

test('a normal Ukrainian signup is delivered, including a national 0XX number', async () => {
  const out = await posted({
    ...person,
    name: 'Олена Коваль',
    phone: '+380 67 123 45 67',
    comment: 'Добрий день. Хочу на курс каре. Є досвід.',
    level: 'working',
    lang: 'ua',
    page: '/ua/kursy',
  });
  assert.equal(out.statusCode, 200);
  const hit = sent();
  assert.equal(hit.body.chat_id, OLA.chat);
  assert.match(hit.body.text, /Олена Коваль/);
  assert.match(hit.body.text, /Хочу на курс каре/);
  assert.match(hit.body.text, /українська/);
  assert.match(hit.body.text, /\+380 67 123 45 67/);
  assert.doesNotMatch(hit.body.text, /zagraniczny/);

  const national = await posted({ ...person, name: 'Ірина', phone: '067 123 45 67', comment: 'Хочу на боб-каре.', lang: 'ua', page: '/ua/kursy' });
  assert.equal(national.statusCode, 200);
  assert.doesNotMatch(sent().body.text, /zagraniczny/);
  assert.match(sent().body.text, /067 123 45 67/);
});

test('a foreign number is delivered with a warning, and still routed to the right teacher', async () => {
  const clean = { ...person, name: 'Jane Doe', phone: '(518) 907-4849', comment: 'I will be in Poznań next week. Please call.' };
  const ola = await posted(clean);
  assert.equal(ola.statusCode, 200);
  const olaHit = sent();
  assert.equal(olaHit.body.chat_id, OLA.chat);
  assert.match(olaHit.body.text, /⚠️ numer zagraniczny/);
  assert.match(olaHit.body.text, /Jane Doe/);
  assert.match(olaHit.body.text, /518\) 907-4849/);
  assert.match(olaHit.body.text, /курс каре \/ боб-каре/);

  const vika = await posted({ ...clean, teacher: 'vika', course: 'own', lang: 'ua', page: '/ua/kursy' });
  assert.equal(vika.statusCode, 200);
  const vikaHit = sent();
  assert.equal(vikaHit.body.chat_id, VIKA.chat);
  assert.match(vikaHit.body.text, /⚠️ numer zagraniczny/);
  assert.match(vikaHit.body.text, /Макіяж для себе/);
  assert.doesNotMatch(vikaHit.body.text, /каре \/ боб-каре/);
});

test('phone regions follow Polish +48 / 9 digits and Ukrainian +380 / 0XX', () => {
  const pl = ['+48 600 100 200', '600100200', '48 600 100 200', '0048 600 100 200', '+48 789 822 636'];
  const ua = ['+380 67 123 45 67', '380671234567', '067 123 45 67', '0501234567', '00380 67 123 45 67', '+380 (67) 123-45-67'];
  const other = ['(518) 907-4849', '+1 518 907 4849', '+44 7700 900123', '+48 600 100 20'];
  for (const phone of pl) assert.equal(phoneRegion(phone), 'pl', phone);
  for (const phone of ua) assert.equal(phoneRegion(phone), 'ua', phone);
  for (const phone of other) assert.equal(phoneRegion(phone), 'other', phone);
});

test('a fill faster than 3 seconds, or with no stamp, is dropped', async () => {
  const now = 1_800_000_000_000;
  assert.equal(tooFast(now - (MIN_FILL_MS - 1), now), true);
  assert.equal(tooFast(now - MIN_FILL_MS, now), false);
  assert.equal(tooFast(undefined, now), true);
  assert.equal(tooFast('', now), true);
  assert.equal(tooFast('nope', now), true);
  assert.equal(tooFast(1_700_000_000, now), true);
  assert.equal(tooFast(String(now - 10_000), now), false);
  assert.equal(tooFast(now + 60_000, now), true);

  for (const shown of [Date.now(), Date.now() - 500, undefined, '', 'soon', 1_700_000_000]) {
    const body = { ...person };
    if (shown === undefined) delete body.shown;
    else body.shown = shown;
    const out = await posted(body);
    assert.equal(out.statusCode, 200, String(shown));
    assert.deepEqual(out.body, { ok: true });
    assert.equal(calls.length, 0);
  }
  const ok = await posted({ ...person, shown: String(Date.now() - 10_000) });
  assert.equal(ok.statusCode, 200);
  assert.equal(calls.length, 1);
});

test('Origin and Referer must be this site or a Vercel preview when they are present', async () => {
  assert.equal(sourceAllowed({}), true);
  assert.equal(sourceAllowed(undefined), true);
  const allowed = [
    { origin: 'https://glowpoznan.com' },
    { origin: 'https://www.glowpoznan.com' },
    { Origin: 'HTTPS://GlowPoznan.com' },
    { referer: 'https://glowpoznan.com/ua/kursy' },
    { referer: 'https://www.glowpoznan.com/kursy?kurs=pro#zapis' },
    { origin: 'https://glowpoznan.com.' },
    { origin: 'https://glow-hair-git-cursor-waitlist-team.vercel.app' },
    { origin: 'http://localhost:3000' },
    { origin: 'http://127.0.0.1:5173' },
    { referer: 'http://[::1]:3000/kursy' },
    { origin: 'https://glowpoznan.com', referer: 'https://www.glowpoznan.com/kursy' },
  ];
  for (const headers of allowed) {
    assert.equal(sourceAllowed(headers), true, JSON.stringify(headers));
    const out = await posted(person, headers);
    assert.equal(out.statusCode, 200, JSON.stringify(headers));
    assert.equal(calls.length, 1);
  }
  const blocked = [
    { origin: 'https://hiberchat.com' },
    { origin: 'https://glowpoznan.com.evil.com' },
    { origin: 'https://notglowpoznan.com' },
    { origin: 'https://preview.glowpoznan.com' },
    { origin: 'https://vercel.app' },
    { origin: 'https://evilvercel.app' },
    { origin: 'null' },
    { referer: 'https://spam.example/form' },
    { origin: 'https://glowpoznan.com', referer: 'https://hiberchat.com/ua/kursy' },
    { origin: 'https://evil.example', referer: 'https://glowpoznan.com/' },
  ];
  for (const headers of blocked) {
    assert.equal(sourceAllowed(headers), false, JSON.stringify(headers));
    const out = await posted(person, headers);
    assert.equal(out.statusCode, 403, JSON.stringify(headers));
    assert.equal(out.body.error, 'origin');
    assert.equal(calls.length, 0);
  }
});

test('a missing Origin and Referer is still delivered', async () => {
  const out = await posted(person);
  assert.equal(out.statusCode, 200);
  assert.equal(sent().body.chat_id, OLA.chat);
});

test('honeypot still swallows the post before the origin check', async () => {
  const out = await posted({ ...person, website: 'http://spam.example' }, { origin: 'https://hiberchat.com' });
  assert.deepEqual(out.body, { ok: true });
  assert.equal(calls.length, 0);
});

test('link drops count toward the rate limit and then stop', async () => {
  const ip = '198.51.100.77';
  for (let i = 0; i < 5; i++) {
    calls = [];
    const out = res();
    await handler(req('POST', { ...person, comment: 'https://hiberchat.com' }, ip), out);
    assert.equal(out.statusCode, 200);
    assert.equal(calls.length, 0);
  }
  calls = [];
  const blocked = res();
  await handler(req('POST', person, ip), blocked);
  assert.equal(blocked.statusCode, 429);
  assert.equal(calls.length, 0);
});

test('a rejected origin does not use up the rate limit', async () => {
  const ip = '198.51.100.78';
  for (let i = 0; i < 6; i++) {
    const out = res();
    await handler(req('POST', person, ip, { origin: 'https://hiberchat.com' }), out);
    assert.equal(out.statusCode, 403);
  }
  const out = res();
  await handler(req('POST', person, ip, { origin: 'https://glowpoznan.com' }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(calls.length, 1);
});
