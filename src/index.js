import { verifyRequest, editResponse, privateMessage, applicationEmojis, emojiText, clock, relative } from './discord.js';
import { snapshot, readSchedule, syncSchedule, SYNC_INTERVAL } from './schedule.js';
import { timezone, timezoneChoices } from './timezone.js';
import { renderImage } from './image.js';
import { createReminder, listReminders, controlReminder, deliverReminders } from './reminders.js';

const userId = ix => ix.member?.user?.id ?? ix.user?.id;
const isPublic = ix => ix.type === 3 ? ix.data?.custom_id?.startsWith('refresh:') : ix.data?.name === 'storms';
const options = ix => ix.data?.options?.[0]?.options ?? ix.data?.options ?? [];
const option = (ix, name) => options(ix).find(x => x.name === name)?.value;

// Build concise alt text describing the rendered storm card PNG.
export function imageDescription(schedule, now, zone, location = null, snap = snapshot(schedule, now, location)) {
  const { current, upcoming } = snap;
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: 'numeric', month: 'short' });
  const active = current ? `Active: ${current.area.name}, ends ${time.format(current.end)}.` : 'No active storm.';
  const list = upcoming.map(s => `${s.area.name} ${location ? `${day.format(s.start)} ` : ''}${time.format(s.start)}-${time.format(s.end)}`).join('; ');
  return `Soul Storms${location ? ` in ${upcoming[0].area.name}` : ''} (${zone}). ${active} Next: ${list}.`.slice(0, 1024);
}

async function autocomplete(env, ix) {
  const f = options(ix).find(x => x.focused);
  if (f?.name === 'timezone') return timezoneChoices(String(f.value ?? ''));
  if (f?.name !== 'location') return [];
  try {
    const { schedule } = await readSchedule(env), q = String(f.value ?? '').toLowerCase();
    return schedule.areas.filter(a => a.name.toLowerCase().includes(q)).slice(0, 25).map(a => ({ name: a.name, value: a.id }));
  } catch { return []; }
}

async function stormResponse(env, zone, location = null) {
  const now = Date.now(), stored = await readSchedule(env), snap = snapshot(stored.schedule, now, location), { current, upcoming } = snap;
  const emojis = await applicationEmojis(env), description = imageDescription(stored.schedule, now, zone, location, snap);
  const status = `${emojiText(emojis)}${current ? 'Storm active' : `No active storm${location ? ` in ${upcoming[0].area.name}` : ''}`}\n`;
  const timing = current ? `${emojiText(emojis, current.area.id)}${current.area.name} ends ${clock(current.end)} · ${relative(current.end)}\n` : '';
  const stale = stored.last_error && now - stored.checked_at > SYNC_INTERVAL ? '\nSchedule sync is delayed. Using the last known rotation' : '';
  return {
    image: renderImage(stored.schedule, now, zone, location), description,
    payload: { flags: 32768, allowed_mentions: { parse: [] }, components: [
      { type: 12, items: [{ media: { url: 'attachment://storms.png' }, description }] },
      { type: 10, content: `${status}${timing}${emojiText(emojis, upcoming[0].area.id)}${upcoming[0].area.name} starts at ${clock(upcoming[0].start)} · ${relative(upcoming[0].start)}${stale}` },
      { type: 1, components: [{ type: 2, style: 2, label: 'Refresh', custom_id: `refresh:${zone}${location ? `:${location}` : ''}` }] },
    ] },
  };
}

// Dispatch slash commands and buttons, returning a message string, menu object, or PNG card response.
export async function handleInteraction(env, ix) {
  const id = userId(ix);
  if (!id) throw new Error('Discord did not identify the user');
  if (ix.type === 3) {
    const [kind, arg1, arg2] = ix.data.custom_id.split(':');
    if (kind === 'refresh') return stormResponse(env, timezone(arg1), arg2 || null);
    if (kind === 'reminder') return controlReminder(env, id, arg1, arg2, ix);
    if (kind === 'cancel-reminder') {
      const ok = await env.DB.prepare("UPDATE reminders SET status = 'cancelled', lease_until = 0 WHERE id = ? AND user_id = ? AND status IN ('active','sending','failed') RETURNING id").bind(ix.data.values?.[0] ?? '', id).first();
      return ok ? 'Reminder cancelled' : 'This reminder is no longer active';
    }
    throw new Error('Unknown button. Run the command again');
  }
  if (ix.data.name === 'storms') {
    const saved = await env.DB.prepare('SELECT timezone FROM preferences WHERE user_id = ?').bind(id).first();
    return stormResponse(env, timezone(option(ix, 'timezone') ?? saved?.timezone), option(ix, 'location') ?? null);
  }
  if (ix.data.name !== 'storm') throw new Error('Unknown command');
  const sub = ix.data.options?.[0]?.name;
  if (sub === 'settings') {
    const zone = timezone(String(option(ix, 'timezone')));
    await env.DB.prepare('INSERT INTO preferences (user_id, timezone) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET timezone = excluded.timezone').bind(id, zone).run();
    return `Your timezone is now ${zone}`;
  }
  if (sub === 'remind') {
    if (!env.DISCORD_BOT_TOKEN) throw new Error('The bot token has not been configured yet');
    return createReminder(env, ix, id, option(ix, 'location') ?? null, option(ix, 'repeat') === true, option(ix, 'before') ?? 0, { where: option(ix, 'where'), channel: option(ix, 'channel') });
  }
  if (sub === 'reminders') return listReminders(env, id);
  throw new Error('Unknown command');
}

async function runInteraction(env, ix) {
  try {
    const res = await handleInteraction(env, ix);
    if (typeof res === 'string') return await editResponse(ix, privateMessage(res));
    if (res.image) return await editResponse(ix, res.payload, res.image, res.description);
    await editResponse(ix, { ...privateMessage(res.content), components: res.components });
  } catch (error) {
    console.error(JSON.stringify({ event: 'interaction_failed', command: ix.data?.name ?? 'component', error: error.message }));
    const content = error.message.startsWith('Discord response') ? 'Discord could not update the response. Please try again' : error.message;
    const body = ix.type === 3 && isPublic(ix) ? { components: [{ type: 10, content }], attachments: [], allowed_mentions: { parse: [] } } : privateMessage(content);
    try { await editResponse(ix, body); } catch (err) { console.error(JSON.stringify({ event: 'error_response_failed', error: err.message })); }
  }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/health') {
      const row = await env.DB.prepare('SELECT version, checked_at, last_error FROM schedule WHERE id = 1').first();
      return Response.json({ ok: Boolean(row), discordConfigured: Boolean(env.DISCORD_PUBLIC_KEY && env.DISCORD_BOT_TOKEN), schedule: row ? { version: row.version, checkedAt: new Date(row.checked_at).toISOString(), syncDelayed: Boolean(row.last_error) } : null });
    }
    if (request.method === 'GET' && pathname === '/') return new Response('Soul Storm Tracker. Use /storms in Discord.');
    if (pathname !== '/interactions' || request.method !== 'POST') return new Response('Not found', { status: 404 });

    const body = await request.text();
    if (body.length > 65536) return new Response('Payload too large', { status: 413 });
    if (!await verifyRequest(request, body, env.DISCORD_PUBLIC_KEY)) return new Response('Invalid signature', { status: 401 });
    let ix;
    try { ix = JSON.parse(body); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if (ix.type === 1) return Response.json({ type: 1 });
    if (ix.application_id !== env.DISCORD_APPLICATION_ID) return new Response('Wrong application', { status: 401 });
    if (ix.type === 4) return Response.json({ type: 8, data: { choices: await autocomplete(env, ix) } });
    if (![2, 3].includes(ix.type)) return new Response('Unsupported interaction', { status: 400 });

    if (isPublic(ix) && userId(ix)) {
      const prefix = `soulstorms:${env.DISCORD_APPLICATION_ID}`, msgId = ix.message?.id;
      const user = await env.STORM_USER_LIMIT.limit({ key: `${prefix}:user:${userId(ix)}` });
      const refresh = user.success && ix.type === 3 && msgId ? await env.STORM_REFRESH_LIMIT.limit({ key: `${prefix}:message:${msgId}` }) : { success: true };
      if (!user.success || !refresh.success) return Response.json({ type: 4, data: { flags: 64, content: 'Please wait a few seconds before trying again', allowed_mentions: { parse: [] } } });
    }
    ctx.waitUntil(runInteraction(env, ix));
    return Response.json(ix.type === 3 && isPublic(ix) ? { type: 6 } : { type: 5, data: { flags: isPublic(ix) ? 0 : 64 } });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      if (await syncSchedule(env, controller.scheduledTime)) await deliverReminders(env, controller.scheduledTime);
      if (new Date(controller.scheduledTime).getUTCMinutes() === 0) {
        await env.DB.prepare("DELETE FROM reminders WHERE status IN ('delivered','cancelled','failed') AND created_at < ?").bind(controller.scheduledTime - 7 * 86400000).run();
      }
    })().catch(error => { console.error(JSON.stringify({ event: 'scheduled_task_failed', error: error.message })); throw error; }));
  },
};
