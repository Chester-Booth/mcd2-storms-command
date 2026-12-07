import { discord } from './discord.js';

export const SOURCE = 'https://www.dungeons.tools/2/soul-storm';
export const SYNC_INTERVAL = 6 * 3600000;

// Validate upstream storm JSON and convert durations from seconds to milliseconds.
export function validateSchedule(value) {
  const epoch = Date.parse(value?.epochUtc), { durationSeconds: dur, cadenceSeconds: cad, areas } = value ?? {};
  if (!Number.isFinite(epoch) || !Number.isInteger(dur) || !Number.isInteger(cad) || cad < 60 || cad > 86400 || dur < 1 || dur > cad || !Array.isArray(areas) || areas.length < 1 || areas.length > 25) throw new Error('Unrecognised storm schedule');
  const cleaned = areas.map(a => {
    if (typeof a.name !== 'string' || !a.name.trim() || a.name.length > 80 || typeof a.href !== 'string' || !/^\/2\/locations\/[a-z0-9-]+$/.test(a.href)) throw new Error('Unrecognised storm region');
    return { name: a.name, id: a.href.split('/').at(-1) };
  });
  if (new Set(cleaned.map(x => x.id)).size !== cleaned.length) throw new Error('Duplicate storm regions');
  return { epoch, duration: dur * 1000, cadence: cad * 1000, areas: cleaned };
}

// Extract the storm schedule from Next.js flight payloads without executing scripts.
export function parseSchedule(html) {
  let data = '', lastError = new Error('Storm data missing from dungeons.tools');
  for (const m of html.matchAll(/self\.__next_f\.push\((\[[\s\S]*?\])\)<\/script>/g)) {
    try { const c = JSON.parse(m[1]); if (typeof c[1] === 'string') data += c[1]; } catch {}
  }
  for (const m of data.matchAll(/"storm":(\{[^{}]*"areas":\[(?:\{[^{}]*\},?)*\][^{}]*\})/g)) {
    try { return validateSchedule(JSON.parse(m[1])); } catch (err) { lastError = err; }
  }
  throw lastError;
}

export const stormAt = (s, i) => ({ area: s.areas[((i % s.areas.length) + s.areas.length) % s.areas.length], index: i, start: s.epoch + i * s.cadence, end: s.epoch + i * s.cadence + s.duration });

// Return the active storm (if any) and next seven storms, optionally filtered to one region.
export function snapshot(schedule, now, location = null) {
  if (location) {
    const i = schedule.areas.findIndex(a => a.id === location);
    if (i < 0) throw new Error('That location is no longer in the storm rotation. Choose a current region');
    schedule = { ...schedule, epoch: schedule.epoch + i * schedule.cadence, cadence: schedule.cadence * schedule.areas.length, areas: [schedule.areas[i]] };
  }
  const index = Math.floor((now - schedule.epoch) / schedule.cadence), latest = stormAt(schedule, index);
  return { current: now >= schedule.epoch && now < latest.end ? latest : null, upcoming: Array.from({ length: 7 }, (_, i) => stormAt(schedule, Math.max(0, index + 1) + i)) };
}

// Return the first matching storm starting strictly after the given timestamp.
export function nextStorm(schedule, after, location = null) {
  if (location && !schedule.areas.some(a => a.id === location)) return null;
  let index = Math.max(0, Math.floor((after - schedule.epoch) / schedule.cadence) + 1);
  for (let i = 0; i < schedule.areas.length; i++, index++) {
    const storm = stormAt(schedule, index);
    if (!location || storm.area.id === location) return storm;
  }
  return null;
}

export const nextReminder = (schedule, after, location, before = 0) => {
  const ev = nextStorm(schedule, after + before * 60000, location);
  return ev ? { ...ev, notifyAt: ev.start - before * 60000 } : null;
};

// Load the cached schedule from D1, self-seeding once on a fresh database.
export async function readSchedule(env) {
  let row = await env.DB.prepare('SELECT * FROM schedule WHERE id = 1').first();
  if (!row) { await syncSchedule(env, Date.now(), true); row = await env.DB.prepare('SELECT * FROM schedule WHERE id = 1').first(); }
  if (!row) throw new Error('The storm schedule is unavailable. I will check again hourly until it returns');
  return { ...row, schedule: JSON.parse(row.data) };
}

// Refresh the cached schedule when due, reschedule active reminders in chunks on change, and alert once per outage.
export async function syncSchedule(env, now = Date.now(), force = false) {
  const old = await env.DB.prepare('SELECT * FROM schedule WHERE id = 1').first();
  if (!force && old && now - old.attempted_at < SYNC_INTERVAL) return true;
  if (!force && !old && new Date(now).getUTCMinutes() !== 0) return false;
  try {
    const res = await fetch(SOURCE, { headers: { 'User-Agent': 'SoulStormsDiscord/1.1 (+https://github.com/Chester-Booth/mcd2-storms-command)' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Schedule source returned ${res.status}`);
    const html = await res.text();
    if (html.length > 2_000_000) throw new Error('Schedule page exceeds size limit');
    const schedule = parseSchedule(html), data = JSON.stringify(schedule), version = old?.data === data ? old.version : String(now);
    await env.DB.prepare('INSERT INTO schedule (id, data, version, checked_at, attempted_at, last_error) VALUES (1, ?, ?, ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET data=excluded.data, version=excluded.version, checked_at=excluded.checked_at, attempted_at=excluded.attempted_at, last_error=NULL').bind(data, version, now, now).run();
    if (old && old.data !== data) {
      const { results } = await env.DB.prepare("SELECT id, location, before_minutes FROM reminders WHERE status IN ('active','sending')").all();
      const updates = results.map(r => {
        const next = nextReminder(schedule, now, r.location, r.before_minutes);
        return env.DB.prepare('UPDATE reminders SET next_at = ?, status = ?, lease_until = 0, last_error = ? WHERE id = ?').bind(next?.notifyAt ?? 0, next ? 'active' : 'failed', next ? null : 'This region is no longer in the storm rotation', r.id);
      });
      for (let i = 0; i < updates.length; i += 50) await env.DB.batch(updates.slice(i, i + 50));
      console.log(JSON.stringify({ event: 'schedule_changed', version }));
    }
    return true;
  } catch (error) {
    console.error(JSON.stringify({ event: 'schedule_sync_failed', error: error.message }));
    if (old) await env.DB.prepare('UPDATE schedule SET attempted_at = ?, last_error = ? WHERE id = 1').bind(now, error.message).run();
    if (env.DISCORD_OWNER_ID && env.DISCORD_BOT_TOKEN && !old?.last_error) {
      try {
        const dm = await discord(env, '/users/@me/channels', { recipient_id: env.DISCORD_OWNER_ID });
        await discord(env, `/channels/${dm.id}/messages`, { content: `Could not read a valid Soul Storm schedule from dungeons.tools. ${old ? 'Keeping the last known rotation and retrying in 6 hours' : 'Storm tracking is unavailable and will retry in an hour'}`, allowed_mentions: { parse: [] } });
      } catch (err) { console.error(JSON.stringify({ event: 'schedule_alert_failed', error: err.message })); }
    }
    return Boolean(old?.data);
  }
}
