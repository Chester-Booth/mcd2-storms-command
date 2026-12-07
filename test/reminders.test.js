import test from 'node:test';
import assert from 'node:assert/strict';
import { createReminder, deliverReminders, controlReminder, listReminders, reminderDestination } from '../src/reminders.js';
import { applicationEmojis } from '../src/discord.js';
import { handleInteraction } from '../src/index.js';
import { database, schedule, seed, addReminder } from './helpers.js';

const min = 60000;
const chanIx = id => ({
  id, guild_id: '555', channel_id: '111', member: { user: { id: 'owner' }, permissions: '3072' }, app_permissions: '3072',
  data: { resolved: { channels: { '222': { id: '222', permissions: '3072', app_permissions: '3072' } } } },
});

test('reminder creation validates notice, destination conflicts, permissions, and blocked DMs', async t => {
  const DB = database(), env = { DB, DISCORD_BOT_TOKEN: 'test' };
  await seed(DB);
  t.mock.method(Date, 'now', () => schedule.epoch + 15 * min);
  let mode = 'ok';
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (mode === 'dm-blocked') return Response.json({ code: 50007 }, { status: 403 });
    if (mode === 'other-guild') return Response.json({ guild_id: '999', type: 0 });
    if (mode === 'forum') return Response.json({ guild_id: '555', type: 15 });
    return init.method === 'GET' ? Response.json({ guild_id: '555', type: 0 }) : Response.json({ id: 'dm' });
  });

  for (const bad of [-1, 31, 1.5]) await assert.rejects(createReminder(env, { id: 'b' }, 'owner', null, false, bad), /0 and 30/);
  await createReminder(env, chanIx('ch1'), 'owner', null, false, 5, { channel: '222' });
  await assert.rejects(createReminder(env, chanIx('conflict'), 'owner', null, false, 5, { where: 'dm', channel: '222' }), /either DMs or a channel/);
  await assert.rejects(createReminder(env, chanIx('dup'), 'owner', null, false, 5, { channel: '222' }), /already have/);
  assert.match(await createReminder(env, { id: 'dm1' }, 'owner', null, false, 30), /30 minutes before[\s\S]*Starts at <t:/);

  mode = 'dm-blocked';
  await assert.rejects(createReminder(env, { id: 'blocked' }, 'other', null, false), /No reminder was activated/);
  assert.equal(await DB.prepare("SELECT id FROM reminders WHERE id = 'blocked'").first(), null);

  const denied = chanIx('d'); denied.member.permissions = '1024';
  const botDenied = chanIx('bd'); botDenied.data.resolved.channels['222'].app_permissions = '1024';
  await assert.rejects(reminderDestination(env, denied, 'owner', { where: 'channel' }), /You need/);
  await assert.rejects(reminderDestination(env, botDenied, 'owner', { channel: '222' }), /bot needs/);
  await assert.rejects(reminderDestination(env, {}, 'owner', { where: 'channel' }), /from that server/);
  mode = 'other-guild'; await assert.rejects(reminderDestination(env, chanIx('og'), 'owner', { channel: '222' }), /in this server/);
  mode = 'forum'; await assert.rejects(reminderDestination(env, chanIx('fm'), 'owner', { where: 'channel' }), /text or announcement/);
});

test('deliverReminders sends >10 per tick, retries 401, fails 403, and advances repeating reminders', async t => {
  const DB = database(), env = { DB, DISCORD_BOT_TOKEN: 'test' }, now = schedule.epoch + 35 * min;
  await seed(DB);
  for (let i = 0; i < 12; i++) await addReminder(DB, { id: `due-${i}`, user: `u${i}`, channel: i === 0 ? 'ch1' : 'dm', repeat: i === 1, nextAt: now, before: 5, dest: i === 0 ? 'channel' : 'dm', guild: i === 0 ? '555' : null });
  await addReminder(DB, { id: 'auth', channel: 'auth-ch', nextAt: now, before: 5 });
  await addReminder(DB, { id: 'forbid', channel: 'forbid-ch', nextAt: now, before: 5 });
  await addReminder(DB, { id: 'expired', nextAt: now - schedule.cadence, before: 5 });

  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.includes('/auth-ch/')) return Response.json({ code: 0 }, { status: 401 });
    if (url.includes('/forbid-ch/')) return Response.json({ code: 50013 }, { status: 403 });
    sent.push(JSON.parse(init.body));
    return Response.json({ id: 'ok' });
  });
  await deliverReminders(env, now + 30000);
  assert.equal(sent.length, 12);
  assert.match(sent[0].content, /^<@u0> A Soul Storm starts in \*\*Singers Meadow\*\*/);
  assert.deepEqual(sent[0].allowed_mentions, { parse: [], users: ['u0'] });
  const statusOf = async id => (await DB.prepare('SELECT status FROM reminders WHERE id = ?').bind(id).first()).status;
  assert.deepEqual(await Promise.all(['due-0', 'auth', 'forbid', 'expired'].map(statusOf)), ['delivered', 'sending', 'failed', 'failed']);
  assert.equal((await DB.prepare("SELECT next_at FROM reminders WHERE id = 'due-1'").first()).next_at, schedule.epoch + 75 * min);
});

test('controls enforce ownership, listReminders puts active before failed, and emojis cache cleanly', async t => {
  const DB = database(), env = { DB, DISCORD_APPLICATION_ID: 'emoji-app', DISCORD_BOT_TOKEN: 'test' };
  await seed(DB);
  t.mock.method(Date, 'now', () => schedule.epoch + 36 * min);
  for (let i = 0; i < 10; i++) await addReminder(DB, { id: `fail-${i}`, user: 'owner', status: 'failed', error: 'err', createdAt: 100 + i });
  await addReminder(DB, { id: 'keep', user: 'owner', location: 'howling-woods', repeat: true, nextAt: schedule.epoch + 75 * min, createdAt: 1, before: 5 });
  await addReminder(DB, { id: 'done', user: 'owner', channel: '111', status: 'delivered', createdAt: 1, dest: 'channel', guild: '555' });

  let emojiLookups = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/emojis')) { emojiLookups++; return Response.json({ items: [{ id: '100', name: 'soulstorm' }, { id: '200', name: 'howling_woods' }] }); }
    return init.method === 'GET' ? Response.json({ guild_id: '555', type: 0 }) : Response.json({ id: 'ok' });
  });
  const list = await listReminders(env, 'owner');
  assert.match(list.content.split('\n')[1], /<:howling_woods:200> Howling Woods · Yes · <t:.*5 min before/);
  assert.equal(list.components[0].components[0].options[0].value, 'keep');

  assert.match(await controlReminder(env, 'other', 'stop', 'keep'), /no longer available/);
  await handleInteraction(env, { id: 'c1', application_id: 'emoji-app', token: 't', type: 3, user: { id: 'other' }, data: { custom_id: 'cancel-reminder', values: ['keep'] } });
  assert.equal((await DB.prepare("SELECT status FROM reminders WHERE id = 'keep'").first()).status, 'active');
  assert.match(await controlReminder(env, 'owner', 'again', 'done', chanIx('btn')), /in <#111>/);
  assert.match(await controlReminder(env, 'owner', 'stop', 'keep'), /Reminder cancelled/);
  assert.equal(emojiLookups, 1);

  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 503 }));
  assert.deepEqual(await applicationEmojis({ DISCORD_APPLICATION_ID: 'down-app', DISCORD_BOT_TOKEN: 'test' }), {});
});
