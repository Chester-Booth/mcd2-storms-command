import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSchedule, snapshot, nextStorm, nextReminder, syncSchedule, readSchedule, SOURCE, SYNC_INTERVAL } from '../src/schedule.js';
import { timezone, timezoneChoices } from '../src/timezone.js';
import { database, sourceSchedule, schedule, page, addReminder } from './helpers.js';

const min = 60000;

test('parseSchedule reads split payloads, skips unrelated storm objects, and rejects bad data', () => {
  assert.deepEqual(parseSchedule(page(sourceSchedule)), schedule);
  const raw = JSON.stringify(sourceSchedule);
  const split = `<script>self.__next_f.push(${JSON.stringify([1, '{"storm":{"other":1}} "storm":' + raw.slice(0, 40)])})</script><script>self.__next_f.push(${JSON.stringify([1, raw.slice(40)])})</script>`;
  assert.deepEqual(parseSchedule(split), schedule);
  for (const bad of ['<html>No data</html>', page({ ...sourceSchedule, cadenceSeconds: 0 }), page({ ...sourceSchedule, areas: [{ name: 'Bad', href: 'https://evil.example' }] })]) {
    assert.throws(() => parseSchedule(bad));
  }
});

test('rotation boundaries, location filtering, advance notice, and timezones follow UTC', () => {
  assert.equal(snapshot(schedule, schedule.epoch).current.area.id, 'howling-woods');
  assert.equal(snapshot(schedule, schedule.epoch + schedule.duration).current, null);
  assert.equal(snapshot(schedule, schedule.epoch + schedule.cadence).current.area.id, 'singers-meadow');
  assert.equal(snapshot(schedule, schedule.epoch - 1000).upcoming[0].start, schedule.epoch);
  assert.equal(nextStorm(schedule, schedule.epoch, 'howling-woods').start, schedule.epoch + 7 * schedule.cadence);
  assert.equal(nextStorm(schedule, schedule.epoch, 'removed'), null);

  const filtered = snapshot(schedule, schedule.epoch + min, 'frozen-highlands');
  assert.equal(filtered.upcoming.length, 7);
  filtered.upcoming.forEach((ev, i) => assert.equal(ev.start, schedule.epoch + (5 + i * 7) * schedule.cadence));
  assert.throws(() => snapshot(schedule, schedule.epoch, 'removed'), /no longer/);
  assert.equal(nextReminder(schedule, schedule.epoch + 15 * min, null, 30).notifyAt, schedule.epoch + 50 * min);

  assert.equal(timezone('uk'), 'Europe/London');
  assert.throws(() => timezone('made-up'));
  assert.equal(timezoneChoices('new york')[0].value, 'America/New_York');
  const fmt = iso => new Intl.DateTimeFormat('en-GB', { timeZone: timezone(), hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  assert.deepEqual([fmt('2026-01-01T12:00:00Z'), fmt('2026-07-01T12:00:00Z')], ['12:00', '13:00']);
});

test('syncSchedule reschedules in chunks, keeps cache on error, alerts once per outage, and readSchedule self-seeds', async t => {
  const DB = database(), env = { DB, DISCORD_BOT_TOKEN: 'test', DISCORD_OWNER_ID: 'owner' };
  let mode = 'ok', fetches = 0, alerts = 0;
  const changed = { ...sourceSchedule, cadenceSeconds: 3600, areas: [sourceSchedule.areas[0]] };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === SOURCE) { fetches++; return mode === 'down' ? new Response('Down', { status: 503 }) : new Response(page(mode === 'changed' ? changed : sourceSchedule)); }
    if (url.endsWith('/users/@me/channels')) return Response.json({ id: 'dm' });
    alerts++;
    assert.equal(JSON.parse(init.body).allowed_mentions.parse.length, 0);
    return Response.json({ id: 'sent' });
  });

  assert.equal((await readSchedule(env)).schedule.areas.length, 7);
  for (let i = 0; i < 55; i++) await addReminder(DB, { id: `r-${i}`, location: 'howling-woods', repeat: true, before: 10 });
  await addReminder(DB, { id: 'gone', location: 'singers-meadow', repeat: true });

  mode = 'changed';
  await syncSchedule(env, schedule.epoch + min, true);
  assert.equal((await readSchedule(env)).schedule.cadence, 3600000);
  assert.equal((await DB.prepare("SELECT next_at FROM reminders WHERE id = 'r-54'").first()).next_at, schedule.epoch + 50 * min);
  assert.equal((await DB.prepare("SELECT status FROM reminders WHERE id = 'gone'").first()).status, 'failed');

  mode = 'down';
  const before = fetches;
  await syncSchedule(env, schedule.epoch + 2 * min);
  assert.equal(fetches, before);
  await syncSchedule(env, schedule.epoch + min + SYNC_INTERVAL);
  await syncSchedule(env, schedule.epoch + min + 2 * SYNC_INTERVAL);
  assert.equal(alerts, 1);
  assert.match((await readSchedule(env)).last_error, /503/);

  mode = 'ok'; await syncSchedule(env, schedule.epoch + min + 3 * SYNC_INTERVAL);
  mode = 'down'; await syncSchedule(env, schedule.epoch + min + 4 * SYNC_INTERVAL);
  assert.equal(alerts, 2);
});
