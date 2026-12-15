// Sucka Free Collective site backend.
//
// Everything in ./public is served as-is by Cloudflare. This Worker only
// handles two kinds of requests:
//
//   POST /api/signup         email list sign-ups from the site's forms
//   POST /api/join           Starter, member and work trade sign-ups (Membership and Support pages)
//   GET  /api/founding       Starter gifts so far (for the goal bar)
//   GET  /api/spots          caps and spots taken for every capped offering
//   /admin ...               password-protected lists of members and sign-ups
//
// Sign-ups are stored in a Cloudflare D1 database (binding DB) and, when the
// SHEET_WEBHOOK_URL and SHEET_SECRET secrets are set, copied to the
// collective's Google Sheet through a small Apps Script (google-sheet/Code.gs).
//
// Secrets (Cloudflare dashboard > the Worker > Settings > Variables and Secrets):
//   ADMIN_PASSWORD     password for /admin (any username works)
//   SHEET_WEBHOOK_URL  the Apps Script web app URL
//   SHEET_SECRET       shared secret, same value as SECRET in Code.gs
// Optional variables:
//   FOUNDING_GOAL_MONTHLY   dollars a month, defaults to 3000
//   FOUNDING_OFFSET         Starters who joined offline, added to the count
//   FOUNDING_OFFSET_MONTHLY their monthly dollars, added to the total
//   Spot caps (blank or unset = the site shows no count):
//     OPEN_STUDIO_SPOTS, KEY_SPOTS, WORKTRADE_SPOTS
//     STUDIO_SHARED_SPOTS, STUDIO_PRIVATE_SPOTS, MUSIC_ROOM_SPOTS
//   People who joined offline, added to the spots taken:
//     OPEN_STUDIO_TAKEN_OFFSET, KEY_TAKEN_OFFSET, WORKTRADE_TAKEN_OFFSET
//   Studios and the music room are not in /admin, so set how many are taken:
//     STUDIO_SHARED_TAKEN, STUDIO_PRIVATE_TAKEN, MUSIC_ROOM_TAKEN

const SCHEMA = `CREATE TABLE IF NOT EXISTS signups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT,
  skills TEXT,
  member TEXT,
  source TEXT,
  page TEXT,
  created_at TEXT NOT NULL,
  sheet_status TEXT
)`;

const MEMBERS_SCHEMA = `CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  first TEXT, last TEXT, phone TEXT, org TEXT,
  tier TEXT NOT NULL, amount INTEGER NOT NULL,
  wall TEXT, skills TEXT, notes TEXT,
  status TEXT NOT NULL DEFAULT 'signed up',
  created_at TEXT NOT NULL,
  sheet_status TEXT
)`;

// Levels. 'supporter' is Starter: giving monthly without a membership (it counts toward the goal bar).
// Prices live in MEMBERSHIP near the top of the script in public/index.html; the page sends the
// amount, and this file only checks that it is sensible. Work trade is always $0.
const SUPPORTER_TIERS = ['supporter', 'rider', 'pwyc'];
const TIERS = {
  supporter: { name: 'Starter', min: 5 },
  openstudio: { name: 'Open Studio' },
  keyholder: { name: 'Keyholder' },
  worktrade: { name: 'Work trade', amount: 0 },
  partner: { name: 'Partner Org' },
};
// Values saved before the Dec 2026 rename keep working and show under the new names.
const OLD_TIERS = { daytripper: 'openstudio', nightowl: 'keyholder', rider: 'supporter', pwyc: 'supporter' };
const tierKey = (t) => OLD_TIERS[t] || t;
const tierName = (t) => (TIERS[tierKey(t)] || {}).name || t;
// 'waitlist' = signed up after that level was full. They don't take a spot until moved to 'signed up'.
const STATUSES = ['waitlist', 'signed up', 'paying', 'cancelled'];
const HOLDS_SPOT = "status IN ('signed up', 'paying')";

// Capped offerings. Members' spots are counted from /admin; studios and the music room from variables.
const SPOTS = {
  openstudio: { cap: 'OPEN_STUDIO_SPOTS', offset: 'OPEN_STUDIO_TAKEN_OFFSET', tiers: ['openstudio', 'daytripper'] },
  keyholder: { cap: 'KEY_SPOTS', offset: 'KEY_TAKEN_OFFSET', tiers: ['keyholder', 'nightowl'] },
  worktrade: { cap: 'WORKTRADE_SPOTS', offset: 'WORKTRADE_TAKEN_OFFSET', tiers: ['worktrade'] },
  studio_shared: { cap: 'STUDIO_SHARED_SPOTS', taken: 'STUDIO_SHARED_TAKEN' },
  studio_private: { cap: 'STUDIO_PRIVATE_SPOTS', taken: 'STUDIO_PRIVATE_TAKEN' },
  music_room: { cap: 'MUSIC_ROOM_SPOTS', taken: 'MUSIC_ROOM_TAKEN' },
};

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;
const TZ = 'America/Los_Angeles';

// Columns added after the first version; older databases get them on the fly.
const LATER_COLUMNS = ['skills', 'member'];
const LATER_MEMBER_COLUMNS = ['community'];

// One row per one-time gift to the campaign. The crew adds them in /admin
// (from SOMArts reports, checks, cash); a payment processor can add them later.
// listed_as is the name shown on the site, exactly as the giver asked; name and
// email stay private. hidden = 'yes' keeps a gift off the wall but in the total.
const GIFTS_SCHEMA = `CREATE TABLE IF NOT EXISTS gifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  given_on TEXT NOT NULL,
  name TEXT,
  email TEXT,
  amount INTEGER NOT NULL,
  listed_as TEXT NOT NULL,
  show_amount TEXT,
  message TEXT,
  how TEXT,
  notes TEXT,
  hidden TEXT,
  created_at TEXT NOT NULL
)`;
const GIFT_HOW = ['SOMArts online', 'Online form', 'Payment processor', 'Check', 'Cash', 'Other'];
const LATER_GIFT_COLUMNS = ['status', 'ref'];
// status: 'pending' = someone filled in the give form but the money hasn't
// arrived; anything else (blank or 'received') counts and can go on the wall.
const COUNTS = "COALESCE(status, '') != 'pending'";

// The name that goes on the wall, from how the giver asked to be listed.
function listedAs(name, list, custom) {
  const parts = String(name || '').split(/\s+/).filter(Boolean);
  if (list === 'anon') return 'Anonymous';
  if (list === 'initial') return parts.length > 1 ? parts[0] + ' ' + parts[parts.length - 1][0].toUpperCase() + '.' : parts[0] || '';
  if (list === 'custom') return clean(custom, 80);
  return clean(name, 80);
}

function todayPacific() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await env.DB.prepare(SCHEMA).run();
      await env.DB.prepare(MEMBERS_SCHEMA).run();
      await env.DB.prepare(GIFTS_SCHEMA).run();
      const gcols = new Set((await env.DB.prepare('PRAGMA table_info(gifts)').all()).results.map((c) => c.name));
      for (const col of LATER_GIFT_COLUMNS) {
        if (!gcols.has(col)) await env.DB.prepare(`ALTER TABLE gifts ADD COLUMN ${col} TEXT`).run();
      }
      const { results } = await env.DB.prepare('PRAGMA table_info(signups)').all();
      const have = new Set(results.map((c) => c.name));
      for (const col of LATER_COLUMNS) {
        if (!have.has(col)) await env.DB.prepare(`ALTER TABLE signups ADD COLUMN ${col} TEXT`).run();
      }
      const mcols = new Set((await env.DB.prepare('PRAGMA table_info(members)').all()).results.map((c) => c.name));
      for (const col of LATER_MEMBER_COLUMNS) {
        if (!mcols.has(col)) await env.DB.prepare(`ALTER TABLE members ADD COLUMN ${col} TEXT`).run();
      }
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (path === '/api/signup') {
        if (request.method !== 'POST') return json({ ok: false, error: 'use POST' }, 405, { Allow: 'POST' });
        return await handleSignup(request, env, ctx);
      }
      if (path === '/api/join') {
        if (request.method !== 'POST') return json({ ok: false, error: 'use POST' }, 405, { Allow: 'POST' });
        return await handleJoin(request, env, ctx);
      }
      if (path === '/api/founding') {
        await ensureSchema(env);
        return json(await foundingStats(env), 200, { 'Cache-Control': 'public, max-age=30' });
      }
      if (path === '/api/give') {
        if (request.method !== 'POST') return json({ ok: false, error: 'use POST' }, 405, { Allow: 'POST' });
        await ensureSchema(env);
        return await handleGive(request, env);
      }
      if (path === '/api/gift-received') {
        if (request.method !== 'POST') return json({ ok: false, error: 'use POST' }, 405, { Allow: 'POST' });
        await ensureSchema(env);
        return await handleGiftReceived(request, env);
      }
      if (path === '/api/campaign') {
        await ensureSchema(env);
        return json(await campaignStats(env), 200, { 'Cache-Control': 'public, max-age=30' });
      }
      if (path === '/api/spots') {
        await ensureSchema(env);
        return json({ ok: true, spots: await spotStats(env) }, 200, { 'Cache-Control': 'public, max-age=30' });
      }
      if (path === '/admin' || path.startsWith('/admin/')) {
        return await handleAdmin(request, env, ctx, url, path);
      }
    } catch (err) {
      console.error('request failed', path, err && err.stack || err);
      if (path.startsWith('/api/')) return json({ ok: false, error: 'server error' }, 500);
      return new Response('Something went wrong. Check the Worker logs in Cloudflare.', { status: 500 });
    }

    // Anything else is a regular page or file.
    return env.ASSETS.fetch(request);
  },
};

// ---------------------------------------------------------------- sign-ups

async function handleSignup(request, env, ctx) {
  if (!sameOrigin(request)) return json({ ok: false, error: 'bad origin' }, 403);

  let data;
  const type = request.headers.get('Content-Type') || '';
  try {
    if (type.includes('application/json')) data = await request.json();
    else data = Object.fromEntries(await request.formData());
  } catch {
    return json({ ok: false, error: 'bad request' }, 400);
  }

  // Bots fill in the hidden "website" field. Pretend it worked.
  if (clean(data.website, 200)) return json({ ok: true, already: false });

  const email = clean(data.email, 254).toLowerCase();
  if (!EMAIL_RE.test(email)) return json({ ok: false, error: 'invalid email' }, 400);

  const row = {
    email,
    name: clean(data.name, 80),
    skills: clean(data.skills, 300),
    member: data.member === true || data.member === 'yes' || data.member === 'on' ? 'yes' : '',
    source: clean(data.source, 40),
    page: clean(data.page, 40),
    created_at: new Date().toISOString(),
  };

  await ensureSchema(env);
  const result = await env.DB.prepare(
    `INSERT INTO signups (email, name, skills, member, source, page, created_at, sheet_status)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending')
     ON CONFLICT(email) DO NOTHING`
  ).bind(row.email, row.name, row.skills, row.member, row.source, row.page, row.created_at).run();

  const isNew = result.meta && result.meta.changes > 0;
  if (isNew) { ctx.waitUntil(sendToSheet(env, row)); return json({ ok: true, already: false }); }

  // Already on the list. If they signed up from a new interest list (co-working, say),
  // add that to their record and send the sheet a row for it.
  const prev = await env.DB.prepare('SELECT name, skills, source FROM signups WHERE email = ?1').bind(email).first();
  const had = String((prev && prev.source) || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (row.source && !had.includes(row.source)) {
    await env.DB.prepare(
      `UPDATE signups SET source = ?2,
         name = CASE WHEN name IS NULL OR name = '' THEN ?3 ELSE name END,
         skills = CASE WHEN skills IS NULL OR skills = '' THEN ?4 WHEN ?4 = '' THEN skills ELSE substr(skills || ' | ' || ?4, 1, 300) END
       WHERE email = ?1`
    ).bind(email, had.concat(row.source).join(', ').slice(0, 200), row.name, row.skills).run();
    ctx.waitUntil(sendToSheet(env, row));
    return json({ ok: true, already: true, added: true });
  }
  return json({ ok: true, already: true });
}

// ------------------------------------------------- Starters and members

function foundingGoal(env) { return Number(env.FOUNDING_GOAL_MONTHLY) > 0 ? Number(env.FOUNDING_GOAL_MONTHLY) : 3000; }

async function foundingStats(env) {
  const inList = SUPPORTER_TIERS.map((x) => `'${x}'`).join(',');
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM members WHERE status != 'cancelled' AND tier IN (${inList})`).first();
  const extraN = Number(env.FOUNDING_OFFSET) > 0 ? Math.floor(Number(env.FOUNDING_OFFSET)) : 0;
  const extra$ = Number(env.FOUNDING_OFFSET_MONTHLY) > 0 ? Math.floor(Number(env.FOUNDING_OFFSET_MONTHLY)) : 0;
  return { ok: true, count: r.n + extraN, monthly: r.total + extra$, goal_monthly: foundingGoal(env) };
}

async function foundingCount(env) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM members WHERE status != 'cancelled'").first();
  return r.n + (Number(env.FOUNDING_OFFSET) > 0 ? Math.floor(Number(env.FOUNDING_OFFSET)) : 0);
}

// ---------------------------------------------- the campaign to open the art gym
// People count themselves in with the "Count me in" form (source "art-gym" on
// the email list); CAMPAIGN_INTEREST_OFFSET adds paper sign-ups. One-time gifts
// are added by the crew in /admin (the gifts table); they make the total and the
// public wall. CAMPAIGN_RAISED and CAMPAIGN_GIVERS_OFFSET add gifts kept off the
// list entirely. CAMPAIGN_GOAL (whole dollars) turns on the progress bar. CAMPAIGN_END (YYYY-MM-DD) adds a days-left
// count. CAMPAIGN_GIVE_URL is the SOMArts giving page, once there is one.

// The give form. Saves the gift as pending, with how the giver wants to be
// listed; it counts once the money arrives (the crew marks it received in
// /admin, or a payment processor calls /api/gift-received).
async function handleGive(request, env) {
  if (!sameOrigin(request)) return json({ ok: false, error: 'bad origin' }, 403);
  let d;
  try { d = await request.json(); } catch { return json({ ok: false, error: 'bad request' }, 400); }
  if (clean(d.website, 200)) return json({ ok: true, listed_as: '' });
  const email = clean(d.email, 254).toLowerCase();
  const name = clean(d.name, 80);
  const amount = Math.round(Number(d.amount));
  const list = ['name', 'initial', 'anon', 'custom'].includes(d.list) ? d.list : 'name';
  const listed = listedAs(name, list, d.custom);
  if (!EMAIL_RE.test(email)) return json({ ok: false, error: 'invalid email' }, 400);
  if (!name) return json({ ok: false, error: 'name needed' }, 400);
  if (!(amount >= 1 && amount <= 100000)) return json({ ok: false, error: 'invalid amount' }, 400);
  if (!listed) return json({ ok: false, error: 'listing needed' }, 400);
  const waiting = await env.DB.prepare("SELECT COUNT(*) AS n FROM gifts WHERE status = 'pending' AND email = ?1").bind(email).first();
  if (waiting.n >= 5) return json({ ok: false, error: 'too many' }, 429);
  await env.DB.prepare(
    `INSERT INTO gifts (given_on, name, email, amount, listed_as, show_amount, message, how, notes, hidden, created_at, status)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'Online form', '', '', ?8, 'pending')`
  ).bind(todayPacific(), name, email, amount, listed, d.show_amount === false ? 'no' : 'yes', clean(d.message, 200), new Date().toISOString()).run();
  return json({ ok: true, listed_as: listed });
}

// Mock hook for a payment processor: it tells us a payment went through.
// Turned off unless GIFT_WEBHOOK_SECRET is set; the caller sends it as
// "Authorization: Bearer <secret>". Body: {"amount": 50, "email": "...",
// "name": "...", "ref": "processor id"}. Matches the newest pending gift with
// that email and amount; otherwise adds the gift as Anonymous.
async function handleGiftReceived(request, env) {
  const secret = String(env.GIFT_WEBHOOK_SECRET || '');
  if (!secret) return json({ ok: false, error: 'not set up' }, 404);
  const given = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(given)), crypto.subtle.digest('SHA-256', enc.encode(secret))]);
  if (!crypto.subtle.timingSafeEqual(a, b)) return json({ ok: false, error: 'unauthorized' }, 401);
  let d;
  try { d = await request.json(); } catch { return json({ ok: false, error: 'bad request' }, 400); }
  const amount = Math.round(Number(d.amount));
  const email = clean(d.email, 254).toLowerCase();
  const ref = clean(d.ref, 120);
  if (!(amount >= 1 && amount <= 10000000)) return json({ ok: false, error: 'invalid amount' }, 400);
  if (ref) {
    const dup = await env.DB.prepare('SELECT id FROM gifts WHERE ref = ?1').bind(ref).first();
    if (dup) return json({ ok: true, matched: true, duplicate: true, id: dup.id });
  }
  const pending = email ? await env.DB.prepare("SELECT id FROM gifts WHERE status = 'pending' AND email = ?1 AND amount = ?2 ORDER BY id DESC LIMIT 1").bind(email, amount).first() : null;
  if (pending) {
    await env.DB.prepare("UPDATE gifts SET status = 'received', ref = ?2, how = 'Payment processor', given_on = ?3 WHERE id = ?1").bind(pending.id, ref, todayPacific()).run();
    return json({ ok: true, matched: true, id: pending.id });
  }
  const r = await env.DB.prepare(
    `INSERT INTO gifts (given_on, name, email, amount, listed_as, show_amount, message, how, notes, hidden, created_at, status, ref)
     VALUES (?1, ?2, ?3, ?4, 'Anonymous', 'yes', '', 'Payment processor', 'No give form found, so listed as Anonymous', '', ?5, 'received', ?6)`
  ).bind(todayPacific(), clean(d.name, 80), email, amount, new Date().toISOString(), ref).run();
  return json({ ok: true, matched: false, id: r.meta && r.meta.last_row_id });
}

async function campaignStats(env) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM signups WHERE source LIKE '%art-gym%'").first();
  const g = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM gifts WHERE ${COUNTS}`).first();
  const shown = (row) => ({
    name: row.listed_as,
    amount: row.show_amount === 'no' ? null : row.amount,
    message: row.message || '',
    date: row.given_on,
  });
  const recent = (await env.DB.prepare(`SELECT * FROM gifts WHERE ${COUNTS} AND (hidden IS NULL OR hidden != 'yes') ORDER BY given_on DESC, id DESC LIMIT 24`).all()).results.map(shown);
  const top = (await env.DB.prepare(`SELECT * FROM gifts WHERE ${COUNTS} AND (hidden IS NULL OR hidden != 'yes') AND (show_amount IS NULL OR show_amount != 'no') ORDER BY amount DESC, given_on LIMIT 3`).all()).results.map(shown);
  const goal = whole(env.CAMPAIGN_GOAL) || null;
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(env.CAMPAIGN_END || '').trim()) ? String(env.CAMPAIGN_END).trim() : null;
  const give = String(env.CAMPAIGN_GIVE_URL || '').trim();
  return {
    ok: true,
    interested: r.n + (whole(env.CAMPAIGN_INTEREST_OFFSET) || 0),
    goal,
    raised: g.total + (whole(env.CAMPAIGN_RAISED) || 0),
    givers: g.n + (whole(env.CAMPAIGN_GIVERS_OFFSET) || 0),
    recent,
    top,
    end,
    give_url: /^https:\/\//.test(give) ? give : '',
  };
}

// A whole number from a variable, or null when it's blank or not a number.
function whole(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

async function spotStats(env) {
  const out = {};
  for (const [key, s] of Object.entries(SPOTS)) {
    const cap = whole(env[s.cap]);
    let taken;
    if (s.tiers) {
      const list = s.tiers.map((x) => `'${x}'`).join(',');
      const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM members WHERE ${HOLDS_SPOT} AND tier IN (${list})`).first();
      taken = r.n + (whole(env[s.offset]) || 0);
    } else {
      taken = whole(env[s.taken]) || 0;
    }
    const waiting = s.tiers
      ? (await env.DB.prepare(`SELECT COUNT(*) AS n FROM members WHERE status = 'waitlist' AND tier IN (${s.tiers.map((x) => `'${x}'`).join(',')})`).first()).n
      : 0;
    out[key] = { cap, taken, open: cap == null ? null : Math.max(0, cap - taken), full: cap != null && taken >= cap, waitlist: waiting };
  }
  return out;
}

async function handleJoin(request, env, ctx) {
  if (!sameOrigin(request)) return json({ ok: false, error: 'bad origin' }, 403);
  let data;
  try { data = await request.json(); } catch { return json({ ok: false, error: 'bad request' }, 400); }
  if (clean(data.website, 200)) return json({ ok: true });

  const email = clean(data.email, 254).toLowerCase();
  if (!EMAIL_RE.test(email)) return json({ ok: false, error: 'invalid email' }, 400);
  const level = tierKey(clean(data.tier, 20));
  const tier = TIERS[level];
  if (!tier) return json({ ok: false, error: 'invalid level' }, 400);
  let amount = tier.amount;
  if (amount == null) {
    amount = Math.round(Number(data.amount));
    if (!(amount >= (tier.min || 0) && amount <= 10000)) return json({ ok: false, error: 'invalid amount' }, 400);
  }
  const first = clean(data.first, 80), last = clean(data.last, 80);
  if (!first || !last) return json({ ok: false, error: 'missing name' }, 400);

  const row = {
    email, first, last,
    phone: clean(data.phone, 40), org: clean(data.org, 120),
    tier: level, tier_name: tier.name, amount,
    community: data.community === true || data.community === 'yes' ? 'yes' : '',
    wall: clean(data.wall, 80), skills: clean(data.skills, 300), notes: clean(data.notes, 2000),
    created_at: new Date().toISOString(),
  };

  await ensureSchema(env);
  const existing = await env.DB.prepare('SELECT id, tier, status FROM members WHERE email = ?1').bind(email).first();
  // Someone already holding a spot at this level keeps it. Otherwise a full level puts them on the waitlist.
  const keeps = existing && tierKey(existing.tier) === level && ['signed up', 'paying'].includes(existing.status);
  let status = keeps ? existing.status : 'signed up';
  if (!keeps && SPOTS[level]) {
    const spot = (await spotStats(env))[level];
    if (spot.full) status = 'waitlist';
  }
  if (existing) {
    // Same person signing up again: keep their original date, update their choices.
    await env.DB.prepare(
      `UPDATE members SET first=?2, last=?3, phone=?4, org=?5, tier=?6, amount=?7, wall=?8, skills=?9, notes=?10,
         community=?11, status=?12, sheet_status='pending'
       WHERE email = ?1`
    ).bind(email, row.first, row.last, row.phone, row.org, row.tier, row.amount, row.wall, row.skills, row.notes, row.community, status).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO members (email, first, last, phone, org, tier, amount, wall, skills, notes, community, status, created_at, sheet_status)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'pending')`
    ).bind(email, row.first, row.last, row.phone, row.org, row.tier, row.amount, row.wall, row.skills, row.notes, row.community, status, row.created_at).run();
  }

  // Founding members also go on the email list.
  const listRow = { email, name: first, skills: row.skills, member: 'yes', source: 'membership', page: 'membership', created_at: row.created_at };
  const listed = await env.DB.prepare(
    `INSERT INTO signups (email, name, skills, member, source, page, created_at, sheet_status)
     VALUES (?1, ?2, ?3, 'yes', 'membership', 'membership', ?4, 'pending') ON CONFLICT(email) DO NOTHING`
  ).bind(email, first, row.skills, row.created_at).run();

  ctx.waitUntil((async () => {
    await sendMemberToSheet(env, { ...row, status, updated: Boolean(existing) });
    if (listed.meta && listed.meta.changes > 0) await sendToSheet(env, listRow);
  })());

  return json({ ...(await foundingStats(env)), updated: Boolean(existing), waitlist: status === 'waitlist', tier: level });
}

async function postToSheet(env, payload) {
  if (!env.SHEET_WEBHOOK_URL || !env.SHEET_SECRET) return 'not set up';
  try {
    const res = await fetch(env.SHEET_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: env.SHEET_SECRET, ...payload }),
      redirect: 'follow',
    });
    const text = await res.text();
    let reply = null;
    try { reply = JSON.parse(text); } catch { /* Apps Script error pages are HTML */ }
    return res.ok && reply && reply.ok ? 'sent' : 'error: ' + (reply && reply.error || 'HTTP ' + res.status);
  } catch (err) {
    return 'error: ' + String(err && err.message || err).slice(0, 120);
  }
}

async function sendMemberToSheet(env, row) {
  const status = await postToSheet(env, { kind: 'member', ...row, tier_name: tierName(row.tier), waitlist: row.status === 'waitlist' ? 'yes' : '' });
  await env.DB.prepare('UPDATE members SET sheet_status = ?1 WHERE email = ?2').bind(status, row.email).run();
  return status;
}

async function sendToSheet(env, row) {
  const status = await postToSheet(env, { ...row, status: row.member ? 'Interested' : 'Lead' });
  await env.DB.prepare('UPDATE signups SET sheet_status = ?1 WHERE email = ?2').bind(status, row.email).run();
  return status;
}

// ------------------------------------------------------------------- admin

async function handleAdmin(request, env, ctx, url, path) {
  if (!env.ADMIN_PASSWORD) {
    return page('Admin is not set up yet',
      '<p>Add a secret named <b>ADMIN_PASSWORD</b> to this Worker in the Cloudflare dashboard, then reload.</p>', 503);
  }
  if (!(await checkPassword(request, env.ADMIN_PASSWORD))) {
    return new Response('Password needed.', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="Sucka Free admin", charset="UTF-8"', 'Cache-Control': 'no-store' },
    });
  }
  await ensureSchema(env);

  if (request.method === 'POST') {
    if (!sameOrigin(request)) return new Response('Bad origin', { status: 403 });
    const form = await request.formData();
    if (path === '/admin/delete') {
      const id = Number(form.get('id'));
      if (Number.isInteger(id)) await env.DB.prepare('DELETE FROM signups WHERE id = ?1').bind(id).run();
      return redirect('/admin?msg=deleted');
    }
    if (path === '/admin/member-status') {
      const id = Number(form.get('id')), st = String(form.get('status') || '');
      if (Number.isInteger(id) && STATUSES.includes(st)) await env.DB.prepare('UPDATE members SET status = ?1 WHERE id = ?2').bind(st, id).run();
      return redirect('/admin?msg=updated#members');
    }
    if (path === '/admin/member-add') {
      // For people who joined offline. Same rules as the site, but the crew picks the status.
      const email = clean(form.get('email'), 254).toLowerCase();
      const level = tierKey(clean(form.get('tier'), 20));
      const st = String(form.get('status') || 'signed up');
      const amount = Math.round(Number(form.get('amount')));
      const first = clean(form.get('first'), 80), last = clean(form.get('last'), 80);
      if (!EMAIL_RE.test(email) || !TIERS[level] || !STATUSES.includes(st) || !(amount >= 0 && amount <= 10000) || !first) {
        return redirect('/admin?msg=add-failed#members');
      }
      const r = await env.DB.prepare(
        `INSERT INTO members (email, first, last, phone, org, tier, amount, notes, community, status, created_at, sheet_status)
         VALUES (?1, ?2, ?3, ?4, '', ?5, ?6, 'Added by hand', ?7, ?8, ?9, 'pending') ON CONFLICT(email) DO NOTHING`
      ).bind(email, first, last, clean(form.get('phone'), 40), level, amount, form.get('community') ? 'yes' : '', st, new Date().toISOString()).run();
      if (!(r.meta && r.meta.changes > 0)) return redirect('/admin?msg=add-exists#members');
      const added = await env.DB.prepare('SELECT * FROM members WHERE email = ?1').bind(email).first();
      ctx.waitUntil(sendMemberToSheet(env, added));
      return redirect('/admin?msg=added#members');
    }
    if (path === '/admin/member-delete') {
      const id = Number(form.get('id'));
      if (Number.isInteger(id)) await env.DB.prepare('DELETE FROM members WHERE id = ?1').bind(id).run();
      return redirect('/admin?msg=deleted#members');
    }
    if (path === '/admin/gift-add') {
      const amount = Math.round(Number(form.get('amount')));
      const name = clean(form.get('name'), 80);
      const given = /^\d{4}-\d{2}-\d{2}$/.test(String(form.get('given_on') || '')) ? String(form.get('given_on')) : new Date().toISOString().slice(0, 10);
      const list = String(form.get('list') || 'name');
      const listed = listedAs(name, list, form.get('custom'));
      const how = GIFT_HOW.includes(String(form.get('how'))) ? String(form.get('how')) : 'Other';
      if (!(amount >= 1 && amount <= 10000000) || !listed) return redirect('/admin?msg=gift-failed#gifts');
      await env.DB.prepare(
        `INSERT INTO gifts (given_on, name, email, amount, listed_as, show_amount, message, how, notes, hidden, created_at, status)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '', ?10, 'received')`
      ).bind(given, name, clean(form.get('email'), 254).toLowerCase(), amount, listed, form.get('show_amount') ? 'yes' : 'no',
        clean(form.get('message'), 200), how, clean(form.get('notes'), 300), new Date().toISOString()).run();
      return redirect('/admin?msg=gift-added#gifts');
    }
    if (path === '/admin/gift-received') {
      const id = Number(form.get('id'));
      if (Number.isInteger(id)) await env.DB.prepare("UPDATE gifts SET status = 'received' WHERE id = ?1").bind(id).run();
      return redirect('/admin?msg=gift-received#gifts');
    }
    if (path === '/admin/gift-hide') {
      const id = Number(form.get('id'));
      if (Number.isInteger(id)) await env.DB.prepare("UPDATE gifts SET hidden = CASE WHEN hidden = 'yes' THEN '' ELSE 'yes' END WHERE id = ?1").bind(id).run();
      return redirect('/admin?msg=updated#gifts');
    }
    if (path === '/admin/gift-delete') {
      const id = Number(form.get('id'));
      if (Number.isInteger(id)) await env.DB.prepare('DELETE FROM gifts WHERE id = ?1').bind(id).run();
      return redirect('/admin?msg=deleted#gifts');
    }
    if (path === '/admin/resend') {
      const { results } = await env.DB.prepare(
        "SELECT email, name, skills, member, source, page, created_at FROM signups WHERE sheet_status IS NULL OR sheet_status != 'sent' ORDER BY id LIMIT 40"
      ).all();
      let sent = 0;
      for (const row of results) if ((await sendToSheet(env, row)) === 'sent') sent++;
      const mem = await env.DB.prepare(
        "SELECT * FROM members WHERE sheet_status IS NULL OR sheet_status != 'sent' ORDER BY id LIMIT 40"
      ).all();
      for (const m of mem.results) {
        if ((await sendMemberToSheet(env, m)) === 'sent') sent++;
      }
      results.push(...mem.results);
      return redirect('/admin?msg=resent-' + sent + '-of-' + results.length);
    }
    return new Response('Not found', { status: 404 });
  }

  if (path === '/admin/members.csv') {
    const { results } = await env.DB.prepare('SELECT * FROM members ORDER BY id').all();
    const header = ['signed_up', 'first', 'last', 'email', 'phone', 'level', 'monthly', 'status', 'waitlist', 'community_rate', 'founders_wall', 'organization', 'skills', 'notes'];
    const lines = [header.join(',')].concat(results.map((r) =>
      [r.created_at, r.first, r.last, r.email, r.phone, tierName(r.tier), r.amount, r.status, r.status === 'waitlist' ? 'yes' : '', r.community, r.wall, r.org, r.skills, r.notes].map(csvCell).join(',')));
    return new Response(lines.join('\r\n') + '\r\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="suckafree-members.csv"', 'Cache-Control': 'no-store' },
    });
  }

  if (path === '/admin/gifts.csv') {
    const { results } = await env.DB.prepare('SELECT * FROM gifts ORDER BY given_on, id').all();
    const header = ['given_on', 'name', 'email', 'amount', 'status', 'listed_as', 'amount_shown', 'message', 'how', 'on_wall', 'ref', 'notes'];
    const lines = [header.join(',')].concat(results.map((r) =>
      [r.given_on, r.name, r.email, r.amount, r.status === 'pending' ? 'waiting for payment' : 'received', r.listed_as, r.show_amount === 'no' ? 'no' : 'yes', r.message, r.how, r.hidden === 'yes' ? 'no' : 'yes', r.ref, r.notes].map(csvCell).join(',')));
    return new Response(lines.join('\r\n') + '\r\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="suckafree-gifts.csv"', 'Cache-Control': 'no-store' },
    });
  }

  if (path === '/admin/signups.csv') {
    const { results } = await env.DB.prepare('SELECT * FROM signups ORDER BY id').all();
    const header = ['signed_up', 'name', 'email', 'wants_membership', 'skills', 'source', 'page', 'sheet_status'];
    const lines = [header.join(',')].concat(results.map((r) =>
      [r.created_at, r.name, r.email, r.member, r.skills, r.source, r.page, r.sheet_status].map(csvCell).join(',')));
    return new Response(lines.join('\r\n') + '\r\n', {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="suckafree-signups.csv"',
        'Cache-Control': 'no-store',
      },
    });
  }

  if (path !== '/admin') return new Response('Not found', { status: 404 });

  const { results } = await env.DB.prepare('SELECT * FROM signups ORDER BY id DESC LIMIT 1000').all();
  const total = (await env.DB.prepare('SELECT COUNT(*) AS n FROM signups').first()).n;
  const members = (await env.DB.prepare("SELECT COUNT(*) AS n FROM signups WHERE member = 'yes'").first()).n;
  const waiting = results.filter((r) => r.sheet_status !== 'sent').length;
  const sheetReady = Boolean(env.SHEET_WEBHOOK_URL && env.SHEET_SECRET);
  const mem = (await env.DB.prepare('SELECT * FROM members ORDER BY id DESC').all()).results;
  const live = mem.filter((m) => m.status !== 'cancelled' && m.status !== 'waitlist');
  const pledged = live.reduce((t, m) => t + (m.amount || 0), 0);
  const paying = live.filter((m) => m.status === 'paying');
  const payingSum = paying.reduce((t, m) => t + (m.amount || 0), 0);
  const stats = await foundingStats(env);
  const artists = live.filter((m) => !SUPPORTER_TIERS.includes(m.tier));
  const artistSum = artists.reduce((t, m) => t + (m.amount || 0), 0);
  const memWaiting = mem.filter((m) => m.sheet_status !== 'sent').length;
  const msg = url.searchParams.get('msg') || '';
  const spots = await spotStats(env);
  const allGifts = (await env.DB.prepare('SELECT * FROM gifts ORDER BY given_on DESC, id DESC').all()).results;
  const pendingGifts = allGifts.filter((g) => g.status === 'pending');
  const gifts = allGifts.filter((g) => g.status !== 'pending');
  const pendingRows = pendingGifts.map((g) => `<tr>
      <td>${esc(g.given_on)}</td>
      <td>${esc(g.name || '')}${g.email ? '<br><small><a href="mailto:${esc(g.email)}">' + esc(g.email) + '</a></small>' : ''}</td>
      <td class="num">$${Number(g.amount).toLocaleString('en-US')}</td>
      <td><b>${esc(g.listed_as)}</b>${g.show_amount === 'no' ? '<br><small>amount hidden</small>' : ''}${g.message ? '<br><small>“' + esc(g.message) + '”</small>' : ''}</td>
      <td><form method="post" action="/admin/gift-received"><input type="hidden" name="id" value="${g.id}"><button class="x" type="submit">Mark received</button></form></td>
      <td><form method="post" action="/admin/gift-delete" onsubmit="return confirm('Delete this gift?')"><input type="hidden" name="id" value="${g.id}"><button class="x" type="submit">Delete</button></form></td>
    </tr>`).join('');
  const camp = await campaignStats(env);
  const today = new Date().toISOString().slice(0, 10);
  const giftRows = gifts.map((g) => `<tr class="${g.hidden === 'yes' ? 'off' : ''}">
      <td>${esc(g.given_on)}</td>
      <td>${esc(g.name || '')}${g.email ? '<br><small>' + esc(g.email) + '</small>' : ''}</td>
      <td class="num">$${Number(g.amount).toLocaleString('en-US')}</td>
      <td><b>${esc(g.listed_as)}</b>${g.show_amount === 'no' ? '<br><small>amount hidden</small>' : ''}${g.message ? '<br><small>“' + esc(g.message) + '”</small>' : ''}</td>
      <td>${esc(g.how || '')}${g.notes ? '<br><small>' + esc(g.notes) + '</small>' : ''}</td>
      <td><form method="post" action="/admin/gift-hide"><input type="hidden" name="id" value="${g.id}"><button class="x" type="submit">${g.hidden === 'yes' ? 'Put back on the wall' : 'Take off the wall'}</button></form></td>
      <td><form method="post" action="/admin/gift-delete" onsubmit="return confirm('Delete this gift? It comes off the total too.')"><input type="hidden" name="id" value="${g.id}"><button class="x" type="submit">Delete</button></form></td>
    </tr>`).join('');
  const SPOT_NAMES = { openstudio: 'Open Studio', keyholder: 'Keyholder', worktrade: 'Work trade', studio_shared: 'Shared studios', studio_private: 'Private studios', music_room: 'Music room shares' };
  const spotRows = Object.entries(spots).map(([k, v]) => `<tr><td>${SPOT_NAMES[k]}</td><td class="num">${v.taken}</td><td class="num">${v.cap == null ? '–' : v.cap}</td><td class="num">${v.open == null ? 'no cap set' : v.open}</td><td class="num">${SPOTS[k].tiers ? v.waitlist : '–'}</td></tr>`).join('');
  const levelOpts = Object.entries(TIERS).map(([k, t]) => `<option value="${k}">${t.name}</option>`).join('');
  const note = msg === 'updated' ? 'Updated.' : msg === 'deleted' ? 'Removed.' : msg === 'added' ? 'Added.'
    : msg === 'gift-received' ? 'Marked received. It now counts and shows on the wall.' : msg === 'gift-added' ? 'Gift added.' : msg === 'gift-failed' ? 'Could not add the gift: check the amount and how they want to be listed.'
    : msg === 'add-failed' ? 'Could not add: check the email, level and monthly amount.' : msg === 'add-exists' ? 'That email is already in the list. Change their level or status in the table instead.'
    : msg.startsWith('resent-') ? 'Sent ' + msg.split('-')[1] + ' of ' + msg.split('-')[3] + ' to the sheet.' : '';

  const rows = results.map((r) => `<tr>
      <td>${esc(fmtDate(r.created_at))}</td>
      <td><a href="mailto:${esc(r.email)}">${esc(r.email)}</a></td>
      <td>${esc(r.name || '')}</td>
      <td>${r.member ? 'Yes' : ''}</td>
      <td>${esc(r.skills || '')}</td>
      <td>${esc(r.source || '')}${r.page ? ' · ' + esc(r.page) : ''}</td>
      <td class="${r.sheet_status === 'sent' ? 'ok' : 'warn'}">${esc(r.sheet_status || 'pending')}</td>
      <td><form method="post" action="/admin/delete" onsubmit="return confirm('Remove ${esc(r.email)}?')"><input type="hidden" name="id" value="${r.id}"><button class="x" type="submit">Remove</button></form></td>
    </tr>`).join('');

  const memRows = mem.map((m) => `<tr class="${m.status === 'cancelled' ? 'off' : ''}">
      <td>${esc(fmtDate(m.created_at))}</td>
      <td>${esc(m.first + ' ' + m.last)}${m.org ? '<br><small>' + esc(m.org) + '</small>' : ''}</td>
      <td><a href="mailto:${esc(m.email)}">${esc(m.email)}</a>${m.phone ? '<br><small>' + esc(m.phone) + '</small>' : ''}</td>
      <td>${esc(tierName(m.tier))}${m.community ? '<br><small>community rate</small>' : ''}</td>
      <td class="num">$${m.amount}</td>
      <td><form method="post" action="/admin/member-status"><input type="hidden" name="id" value="${m.id}">
        <select name="status" onchange="this.form.submit()">${STATUSES.map((st) => `<option${st === m.status ? ' selected' : ''}>${st}</option>`).join('')}</select>
        <noscript><button class="x">Save</button></noscript></form></td>
      <td>${esc(m.wall || '')}</td>
      <td>${esc(m.skills || '')}${m.notes ? '<br><small>' + esc(m.notes) + '</small>' : ''}</td>
      <td class="${m.sheet_status === 'sent' ? 'ok' : 'warn'}">${esc(m.sheet_status || 'pending')}</td>
      <td><form method="post" action="/admin/member-delete" onsubmit="return confirm('Remove ${esc(m.email)} completely?')"><input type="hidden" name="id" value="${m.id}"><button class="x" type="submit">Remove</button></form></td>
    </tr>`).join('');

  return page('Members and sign-ups', `
    <h2 id="gifts">Campaign gifts</h2>
    ${note && /^gift-/.test(msg) ? `<p class="note">${esc(note)}</p>` : ''}
    <div class="bar">
      <p class="big">Raised: $${camp.raised.toLocaleString('en-US')}${camp.goal ? ' of $' + camp.goal.toLocaleString('en-US') : ''} from ${camp.givers} ${camp.givers === 1 ? 'giver' : 'givers'} · ${camp.interested} counted themselves in</p>
      <div class="actions"><a class="btn" href="/admin/gifts.csv">Download gifts CSV</a></div>
    </div>
    <p class="hint">Add each one-time gift as it comes in (SOMArts reports, checks, cash). The site shows the total and a wall of givers. Ask each giver how they want to be listed. Name and email stay private here; only <b>listed as</b>, the amount (unless hidden) and their message go on the site.${whole(env.CAMPAIGN_RAISED) ? ' The total includes $' + whole(env.CAMPAIGN_RAISED).toLocaleString('en-US') + ' from CAMPAIGN_RAISED.' : ''}</p>
    ${pendingGifts.length ? `<h3>Waiting for payment (${pendingGifts.length})</h3>
    <p class="hint">People who filled in the give form on the site. They don't count yet. When their money shows up in the SOMArts report, press <b>Mark received</b>. If payment never comes, delete it.</p>
    <div class="scroll"><table>
      <thead><tr><th>Date</th><th>Giver (private)</th><th>Amount</th><th>Wants to be listed as</th><th></th><th></th></tr></thead>
      <tbody>${pendingRows}</tbody></table></div>` : ''}
    <details class="add"${allGifts.length ? '' : ' open'}><summary>Add a gift by hand</summary>
      <form method="post" action="/admin/gift-add" class="addform">
        <label>Date<input name="given_on" type="date" value="${today}" required></label>
        <label>Giver's name<input name="name" maxlength="80" placeholder="Private"></label>
        <label>Email<input name="email" type="email" maxlength="254" placeholder="Private, optional"></label>
        <label>Amount ($)<input name="amount" type="number" min="1" max="10000000" required></label>
        <label>List them as<select name="list"><option value="name">Their name as typed</option><option value="initial">First name and last initial</option><option value="anon">Anonymous</option><option value="custom">Something else (below)</option></select></label>
        <label>Something else<input name="custom" maxlength="80" placeholder="The Lee family, Bayview Books…"></label>
        <label class="check"><input type="checkbox" name="show_amount" checked> Show the amount</label>
        <label>Their message<input name="message" maxlength="200" placeholder="Public, optional"></label>
        <label>How they gave<select name="how">${GIFT_HOW.map((h) => `<option>${h}</option>`).join('')}</select></label>
        <label>Notes<input name="notes" maxlength="300" placeholder="Private"></label>
        <button class="btn" type="submit">Add gift</button>
      </form>
    </details>
    ${gifts.length ? `<div class="scroll"><table>
      <thead><tr><th>Date</th><th>Giver (private)</th><th>Amount</th><th>On the site</th><th>How / notes</th><th></th><th></th></tr></thead>
      <tbody>${giftRows}</tbody></table></div>` : '<p>No gifts yet.</p>'}
    <h2 id="spots">Spots</h2>
    <div class="scroll"><table class="spots">
      <thead><tr><th>Offering</th><th>Taken</th><th>Cap</th><th>Open</th><th>Waitlist</th></tr></thead>
      <tbody>${spotRows}</tbody></table></div>
    <p class="hint">Caps and the studio and music room numbers are Cloudflare variables (see the README). Member spots count people below marked <b>signed up</b> or <b>paying</b>, plus any offsets.</p>
    <h2 id="members">Starters and members</h2>
    ${note && /^(added|add-)/.test(msg) ? `<p class="note">${esc(note)}</p>` : ''}
    <div class="bar">
      <p class="big">Starters: $${stats.monthly.toLocaleString('en-US')} of $${stats.goal_monthly.toLocaleString('en-US')}/month from ${stats.count} people<br>Members: ${artists.length} ($${artistSum.toLocaleString('en-US')}/month) · Paying so far: ${paying.length} ($${payingSum.toLocaleString('en-US')}/month)</p>
      <div class="actions"><a class="btn" href="/admin/members.csv">Download members CSV</a></div>
    </div>
    <p class="hint">Set someone to <b>paying</b> once their monthly payment is set up. <b>Cancelled</b> takes them off the count on the site. <b>Waitlist</b> means they signed up when the level was full: switch them to <b>signed up</b> when a spot opens.</p>
    <details class="add"><summary>Add a member by hand</summary>
      <form method="post" action="/admin/member-add" class="addform">
        <label>First name<input name="first" required maxlength="80"></label>
        <label>Last name<input name="last" maxlength="80"></label>
        <label>Email<input name="email" type="email" required maxlength="254"></label>
        <label>Phone<input name="phone" maxlength="40"></label>
        <label>Level<select name="tier">${levelOpts}</select></label>
        <label>Monthly ($)<input name="amount" type="number" min="0" max="10000" required></label>
        <label>Status<select name="status">${STATUSES.map((st) => `<option${st === 'paying' ? ' selected' : ''}>${st}</option>`).join('')}</select></label>
        <label class="check"><input type="checkbox" name="community"> Community rate</label>
        <button class="btn" type="submit">Add</button>
      </form>
    </details>
    ${mem.length ? `<div class="scroll"><table>
      <thead><tr><th>Joined</th><th>Name</th><th>Contact</th><th>Level</th><th>Monthly</th><th>Status</th><th>Founders wall</th><th>Skills / notes</th><th>Sheet</th><th></th></tr></thead>
      <tbody>${memRows}</tbody></table></div>` : '<p>No Starters or members yet.</p>'}
    <h2 id="list">Email list</h2>
    <div class="bar">
      <p class="big">${total} ${total === 1 ? 'person' : 'people'} on the list · ${members} interested in membership</p>
      <div class="actions">
        <a class="btn" href="/admin/signups.csv">Download email list CSV</a>
        ${sheetReady && (waiting + memWaiting) ? `<form method="post" action="/admin/resend"><button class="btn" type="submit">Send ${waiting + memWaiting} missing to the sheet</button></form>` : ''}
      </div>
    </div>
    ${note && !/^(added|add-)/.test(msg) ? `<p class="note">${esc(note)}</p>` : ''}
    ${sheetReady ? '' : '<p class="note">The Google Sheet copy is not set up yet. Sign-ups are still saved here.</p>'}
    ${results.length ? `<div class="scroll"><table>
      <thead><tr><th>Signed up</th><th>Email</th><th>Name</th><th>Member?</th><th>Skills</th><th>From</th><th>Sheet</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table></div>` : '<p>No sign-ups yet.</p>'}
  `);
}

async function checkPassword(request, expected) {
  const header = request.headers.get('Authorization') || '';
  if (!header.startsWith('Basic ')) return false;
  let decoded = '';
  try { decoded = atob(header.slice(6)); } catch { return false; }
  const given = decoded.slice(decoded.indexOf(':') + 1);
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

// ----------------------------------------------------------------- helpers

function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return true; // non-browser clients and older browsers
  try { return new URL(origin).host === new URL(request.url).host; } catch { return false; }
}

function clean(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function csvCell(value) {
  let s = String(value == null ? '' : value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // keep spreadsheet formulas from running
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function fmtDate(iso) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
  } catch { return iso; }
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function redirect(to) {
  return new Response(null, { status: 303, headers: { Location: to, 'Cache-Control': 'no-store' } });
}

function page(title, body, status = 200) {
  return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · Sucka Free admin</title>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,400..900&display=swap" rel="stylesheet">
<style>
:root{--cream:#fbf8ef;--ink:#0b0b0b;--green:#2f9e5b;--mustard:#e6b95c;--tomato:#ee5a35}
*{box-sizing:border-box}
body{margin:0;background:var(--cream);color:var(--ink);font-family:Archivo,Arial,sans-serif;line-height:1.5}
header{display:flex;align-items:center;gap:16px;padding:16px clamp(16px,4vw,48px);border-bottom:3px solid var(--ink)}
header a{font-weight:800;font-stretch:66%;text-transform:uppercase;font-size:1.5rem;text-decoration:none;color:inherit}
main{padding:clamp(20px,4vw,48px);max-width:1200px;margin:0 auto;display:grid;gap:18px}
h1{margin:0;font-stretch:62%;font-weight:800;text-transform:uppercase;font-size:clamp(2.6rem,7vw,4.5rem);line-height:.9}
.bar{display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center;justify-content:space-between}
.big{margin:0;font-stretch:70%;font-weight:700;text-transform:uppercase;font-size:1.5rem}
.actions{display:flex;flex-wrap:wrap;gap:10px}
.actions form{margin:0}
.btn{display:inline-block;font:inherit;font-stretch:70%;font-weight:700;text-transform:uppercase;font-size:1.05rem;padding:10px 16px;border:2px solid var(--ink);background:var(--ink);color:var(--cream);text-decoration:none;cursor:pointer}
.btn:hover{background:var(--cream);color:var(--ink)}
.note{margin:0;background:var(--mustard);padding:10px 14px}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:.95rem}
th,td{text-align:left;padding:10px 12px;border-bottom:2px solid var(--ink);vertical-align:top}
th{font-stretch:72%;text-transform:uppercase;font-size:.9rem}
td.ok{color:var(--green);font-weight:700}
td.warn{color:var(--tomato);font-weight:700}
td form{margin:0}
h2{margin:18px 0 0;font-stretch:66%;font-weight:800;text-transform:uppercase;font-size:clamp(1.8rem,4vw,2.6rem);line-height:.95}
.hint{margin:0;font-size:.95rem}
td.num{font-variant-numeric:tabular-nums;font-weight:700}
tr.off td{opacity:.45}
small{font-size:.85rem;opacity:.8}
select{font:inherit;font-size:.9rem;padding:4px 6px;border:1px solid var(--ink);background:#fff}
.x{font:inherit;font-size:.85rem;background:none;border:1px solid var(--ink);padding:4px 8px;cursor:pointer}
a{color:inherit}
details.add summary{cursor:pointer;font-weight:700}
.addform{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px 14px;align-items:end;margin-top:12px}
.addform label{display:grid;gap:4px;font-size:.85rem;font-weight:700}
.addform label.check{display:flex;align-items:center;gap:8px}
.addform input:not([type=checkbox]),.addform select{font:inherit;font-weight:400;font-size:.95rem;padding:6px 8px;border:1px solid var(--ink);background:#fff}
</style></head>
<body><header><a href="/">Sucka Free</a><span>Admin</span></header>
<main><h1>${esc(title)}</h1>${body}</main></body></html>`, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
  });
}
