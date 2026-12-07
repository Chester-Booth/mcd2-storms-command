import { discord, applicationEmojis, emojiText, relative, clock } from './discord.js';
import { nextReminder, readSchedule, snapshot } from './schedule.js';

const canSend = v => /^\d+$/.test(v ?? '') && (Boolean(BigInt(v) & 8n) || (BigInt(v) & 3072n) === 3072n);
const check = (ok, msg) => { if (!ok) throw new Error(msg); };

function parseDelivery({ where, channel } = {}) {
  check(where === undefined || ['dm', 'channel'].includes(where), 'Choose DMs or Channel for where');
  check(!(where === 'dm' && channel), 'Choose either DMs or a channel');
  return where === 'channel' || channel ? 'channel' : 'dm';
}

// Validate permissions and resolve the target channel ID for a DM or server channel reminder.
export async function reminderDestination(env, ix, userId, delivery = {}) {
  if (parseDelivery(delivery) === 'dm') {
    try { return { kind: 'dm', id: (await discord(env, '/users/@me/channels', { recipient_id: userId })).id, guild: null }; }
    catch (err) {
      if (err.discord && [400, 403].includes(err.status)) throw new Error('I could not open a DM with you. Check your Discord privacy settings, then try again. No reminder was activated');
      throw new Error('I could not set up your DM reminder. Please try again shortly');
    }
  }
  const guild = ix.guild_id, current = ix.channel_id ?? ix.channel?.id, id = delivery.channel ?? current;
  check(guild, 'Create channel reminders from that server, or choose DMs');
  check(/^\d+$/.test(id ?? ''), 'Choose a text channel for the reminder');
  const res = ix.data?.resolved?.channels?.[id];
  check(canSend(id === current ? ix.member?.permissions ?? res?.permissions : res?.permissions), 'You need View Channel and Send Messages in the reminder channel');
  check(canSend(id === current ? ix.app_permissions ?? res?.app_permissions : res?.app_permissions), 'The bot needs View Channel and Send Messages in the reminder channel. Add it to the server if needed');
  let target;
  try { target = await discord(env, `/channels/${id}`, undefined, 'GET'); }
  catch { throw new Error('I could not access that channel. Add the bot to the server and check its channel permissions'); }
  check(target.guild_id === guild, 'Choose a channel in this server');
  check([0, 5].includes(target.type), 'Choose a server text or announcement channel');
  return { kind: 'channel', id, guild };
}

async function nextOrThrow(env, loc, before) {
  const { schedule } = await readSchedule(env);
  const next = nextReminder(schedule, Date.now(), loc, before);
  check(next, 'That location is no longer in the storm rotation. Choose a current region');
  return next;
}

async function checkLimit(env, userId, loc, repeat, before, dest, channel) {
  const { count } = await env.DB.prepare("SELECT COUNT(*) AS count FROM reminders WHERE user_id = ? AND status IN ('active','sending')").bind(userId).first();
  check(count < 10, 'You already have 10 active reminders. Cancel one with /storm reminders first');
  const dup = await env.DB.prepare("SELECT id FROM reminders WHERE user_id = ? AND location IS ? AND repeating = ? AND before_minutes = ? AND destination = ? AND (destination = 'dm' OR dm_channel = ?) AND status IN ('active','sending')")
    .bind(userId, loc, repeat ? 1 : 0, before, dest, channel).first();
  check(!dup, 'You already have this reminder. View it with /storm reminders');
}

async function confirm(env, next, loc, before, channel = null) {
  const emojis = loc ? await applicationEmojis(env) : {};
  const timing = before ? `${before} ${before === 1 ? 'minute' : 'minutes'} before` : 'when';
  return `Confirmed, I'll remind you${channel ? ` in <#${channel}>` : ''} ${relative(next.notifyAt)} ${timing} the next storm starts${loc ? ` in ${emojiText(emojis, loc)}${next.area.name}` : ''}${before ? `\nStarts at ${clock(next.start)}` : ''}`;
}

// Create a DM or server channel reminder for the next matching storm.
export async function createReminder(env, ix, userId, loc, repeat, before = 0, delivery = {}) {
  check(Number.isInteger(before) && before >= 0 && before <= 30, 'Choose between 0 and 30 minutes before the storm');
  const dest = parseDelivery(delivery), next = await nextOrThrow(env, loc, before);
  const channelId = delivery.channel ?? ix.channel_id ?? ix.channel?.id ?? null;
  if (await env.DB.prepare('SELECT id FROM reminders WHERE id = ?').bind(ix.id).first()) return confirm(env, next, loc, before, dest === 'channel' ? channelId : null);
  await checkLimit(env, userId, loc, repeat, before, dest, channelId);
  const target = await reminderDestination(env, ix, userId, delivery);
  await env.DB.prepare("INSERT INTO reminders (id, user_id, dm_channel, location, repeating, next_at, status, created_at, before_minutes, destination, guild_id) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)")
    .bind(ix.id, userId, target.id, loc, repeat ? 1 : 0, next.notifyAt, Date.now(), before, target.kind, target.guild).run();
  return confirm(env, next, loc, before, target.kind === 'channel' ? target.id : null);
}

// Handle Stop and Remind-me-next-time buttons, enforcing ownership in SQL.
export async function controlReminder(env, userId, action, id, ix) {
  const r = await env.DB.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').bind(id, userId).first();
  if (!r) return 'This reminder is no longer available';
  if (action === 'stop' && r.repeating) {
    const ok = await env.DB.prepare("UPDATE reminders SET status = 'cancelled', lease_until = 0 WHERE id = ? AND user_id = ? AND status IN ('active','sending','failed') RETURNING id").bind(id, userId).first();
    return ok ? 'Reminder cancelled' : 'This reminder is no longer active';
  }
  if (action !== 'again' || r.repeating || r.status !== 'delivered') return 'This reminder is no longer available or is already active';
  const next = await nextOrThrow(env, r.location, r.before_minutes);
  if (r.destination === 'channel') {
    if (ix?.guild_id !== r.guild_id) return 'Use the reminder button in its original server channel';
    await reminderDestination(env, ix, userId, { where: 'channel', channel: r.dm_channel });
  }
  await checkLimit(env, userId, r.location, false, r.before_minutes, r.destination, r.dm_channel);
  const ok = await env.DB.prepare("UPDATE reminders SET status = 'active', next_at = ?, created_at = ?, last_error = NULL, lease_until = 0 WHERE id = ? AND user_id = ? AND status = 'delivered' RETURNING id").bind(next.notifyAt, Date.now(), id, userId).first();
  return ok ? confirm(env, next, r.location, r.before_minutes, r.destination === 'channel' ? r.dm_channel : null) : 'This reminder is already active';
}

// List active reminders before failed ones with a cancellation select menu.
export async function listReminders(env, userId) {
  const { results } = await env.DB.prepare("SELECT * FROM reminders WHERE user_id = ? AND status IN ('active','sending','failed') ORDER BY status = 'failed', created_at DESC LIMIT 10").bind(userId).all();
  if (!results.length) return { content: 'You have no reminders. Use /storm remind to create one', components: [] };
  const { schedule } = await readSchedule(env), emojis = await applicationEmojis(env);
  const name = id => (id ? schedule.areas.find(a => a.id === id)?.name ?? id : 'Any storm');
  const lines = results.map(r => `${emojiText(emojis, r.location)}${name(r.location)} · ${r.repeating ? 'Yes' : 'No'} · ${r.status === 'failed' ? `stopped: ${r.last_error}` : `${relative(r.next_at)} · ${r.before_minutes ? `${r.before_minutes} min before` : 'At start'}`} · ${r.destination === 'channel' ? `<#${r.dm_channel}>` : 'DMs'}`);
  const options = results.map(r => ({ label: `Cancel ${r.location ? name(r.location) : 'any storm'}${r.repeating ? ' (repeating)' : ''}`.slice(0, 100), value: r.id, ...(emojis[r.location ?? 'soulstorm'] ? { emoji: emojis[r.location ?? 'soulstorm'] } : {}) }));
  return { content: '**Storm · Repeat · Notify · Where**\n' + lines.join('\n'), components: [{ type: 1, components: [{ type: 3, custom_id: 'cancel-reminder', placeholder: 'Cancel a reminder', options }] }] };
}

// Claim and send up to 40 due reminders per minute using a lease and deterministic nonce.
export async function deliverReminders(env, now = Date.now()) {
  if (!env.DISCORD_BOT_TOKEN) return;
  const { schedule } = await readSchedule(env);
  const { results } = await env.DB.prepare("SELECT * FROM reminders WHERE next_at <= ? AND (status = 'active' OR (status = 'sending' AND lease_until < ?)) ORDER BY next_at LIMIT 40").bind(now, now).all();
  if (!results.length) return;
  const emojis = await applicationEmojis(env);
  const advance = (r, reason = null) => {
    const next = r.repeating ? nextReminder(schedule, now, r.location, r.before_minutes) : null;
    return env.DB.prepare("UPDATE reminders SET next_at = ?, status = ?, lease_until = 0, last_error = ? WHERE id = ? AND status = 'sending'")
      .bind(next?.notifyAt ?? r.next_at, next ? 'active' : reason ? 'failed' : 'delivered', next ? null : reason, r.id).run();
  };
  for (const r of results) {
    if (!await env.DB.prepare("UPDATE reminders SET status = 'sending', lease_until = ? WHERE id = ? AND (status = 'active' OR (status = 'sending' AND lease_until < ?)) RETURNING id").bind(now + 120000, r.id, now).first()) continue;
    const ev = snapshot(schedule, r.next_at + r.before_minutes * 60000).current;
    if (!ev || (r.location && ev.area.id !== r.location)) { await advance(r, 'The storm schedule changed before delivery'); continue; }
    if (now >= ev.end) { await advance(r, 'The storm ended before this reminder could be delivered'); continue; }
    try {
      const body = now < ev.start ? `starts in **${ev.area.name}** ${relative(ev.start)}\nStarts ${clock(ev.start)} · Ends ${clock(ev.end)}` : `has started in **${ev.area.name}**\nEnds ${clock(ev.end)} · ${relative(ev.end)}`;
      await discord(env, `/channels/${r.dm_channel}/messages`, {
        content: `${r.destination === 'channel' ? `<@${r.user_id}> ` : ''}${emojiText(emojis, r.location)}A Soul Storm ${body}`,
        components: [{ type: 1, components: [{ type: 2, style: 2, label: r.repeating ? 'Stop reminders' : 'Remind me next time', custom_id: `reminder:${r.repeating ? 'stop' : 'again'}:${r.id}` }] }],
        allowed_mentions: { parse: [], ...(r.destination === 'channel' ? { users: [r.user_id] } : {}) },
        nonce: `${r.id.slice(-12)}:${Math.floor(r.next_at / 60000)}`, enforce_nonce: true,
      });
      await advance(r);
    } catch (err) {
      const fatal = err.discord && [400, 403, 404].includes(err.status);
      await env.DB.prepare("UPDATE reminders SET status = ?, last_error = ?, lease_until = ? WHERE id = ? AND status = 'sending'")
        .bind(fatal ? 'failed' : 'sending', fatal ? 'Discord could not deliver the reminder' : null, fatal ? 0 : now + Math.max(60000, (err.retryAfter ?? 0) * 1000), r.id).run();
      console.error(JSON.stringify({ event: 'reminder_delivery_failed', status: err.status ?? 'network' }));
    }
  }
}
