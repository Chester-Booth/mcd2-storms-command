import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker, { imageDescription, handleInteraction } from '../src/index.js';
import { verifyRequest } from '../src/discord.js';
import { deploymentConfig } from '../scripts/configure.js';
import { database, schedule, seed, addReminder } from './helpers.js';

async function signed(body, nowSec = Math.floor(Date.now() / 1000)) {
  const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const raw = JSON.stringify(body), ts = String(nowSec);
  const sig = Buffer.from(await crypto.subtle.sign('Ed25519', keys.privateKey, new TextEncoder().encode(ts + raw))).toString('hex');
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('hex');
  return { publicKey, request: new Request('https://example.com/interactions', { method: 'POST', headers: { 'X-Signature-Ed25519': sig, 'X-Signature-Timestamp': ts }, body: raw }) };
}

test('signature verification rejects tampered, stale, unsigned, and wrong-app requests', async () => {
  const { request, publicKey } = await signed({ type: 1 }), raw = await request.clone().text();
  assert.equal(await verifyRequest(request, raw, publicKey), true);
  assert.equal(await verifyRequest(request, raw + ' ', publicKey), false);
  assert.equal(await verifyRequest(request, raw, publicKey, Date.now() + 10 * 60000), false);
  assert.equal((await worker.fetch(new Request('https://example.com/interactions', { method: 'POST', body: '{"type":2}' }), {}, {})).status, 401);
  const wrong = await signed({ type: 2, application_id: 'other' });
  assert.equal((await worker.fetch(wrong.request, { DISCORD_APPLICATION_ID: 'app', DISCORD_PUBLIC_KEY: wrong.publicKey }, {})).status, 401);
});

test('/storms renders PNG above Components v2 timestamps, filtered Refresh preserves location, and rate limits reject early', async t => {
  const DB = database(), updates = [], pending = [];
  await seed(DB);
  t.mock.method(globalThis, 'fetch', async (url, init) => { updates.push(init.body); return Response.json({ id: 'sent' }); });

  const { request, publicKey } = await signed({ type: 2, id: '100', application_id: 'app', token: 't', member: { user: { id: 'u' } }, data: { name: 'storms' } });
  const env = { DB, DISCORD_APPLICATION_ID: 'app', DISCORD_PUBLIC_KEY: publicKey, STORM_USER_LIMIT: { limit: async () => ({ success: true }) } };
  assert.deepEqual(await (await worker.fetch(request, env, { waitUntil: p => pending.push(p) })).json(), { type: 5, data: { flags: 0 } });
  await Promise.all(pending);

  const payload = JSON.parse(updates[0].get('payload_json'));
  assert.equal(payload.flags, 32768);
  assert.equal(payload.components[2].components[0].custom_id, 'refresh:Europe/London');
  assert.deepEqual([...new Uint8Array(await updates[0].get('files[0]').arrayBuffer()).slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.match(imageDescription(schedule, schedule.epoch, 'Europe/London'), /Active: Howling Woods, ends 00:20/);

  const filtered = await handleInteraction({ DB }, { type: 3, application_id: 'app', token: 't', user: { id: 'u' }, data: { custom_id: 'refresh:Europe/London:frozen-highlands' } });
  assert.equal(filtered.payload.components[2].components[0].custom_id, 'refresh:Europe/London:frozen-highlands');
  assert.match(filtered.description, /Soul Storms in Frozen Highlands/);

  const limited = await signed({ type: 3, application_id: 'app', user: { id: 'alice' }, message: { id: 'm1' }, data: { custom_id: 'refresh:UTC' } });
  const res = await worker.fetch(limited.request, {
    DISCORD_APPLICATION_ID: 'app', DISCORD_PUBLIC_KEY: limited.publicKey,
    STORM_USER_LIMIT: { limit: async () => ({ success: true }) }, STORM_REFRESH_LIMIT: { limit: async () => ({ success: false }) },
  }, { waitUntil: () => assert.fail('Rate-limited requests must not run') });
  assert.equal((await res.json()).data.flags, 64);
});

test('/storm settings, hourly cleanup of old failed reminders, and deploymentConfig validation work', async t => {
  const DB = database(), now = Date.UTC(2026, 0, 1, 1, 0, 0), old = now - 8 * 86400000;
  await seed(DB, schedule, now);
  for (const [id, status] of [['d', 'delivered'], ['c', 'cancelled'], ['f', 'failed'], ['a', 'active']]) await addReminder(DB, { id, status, nextAt: now + 86400000, createdAt: old });
  const pending = [];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'ok' }));
  const { request, publicKey } = await signed({ type: 2, id: '101', application_id: 'app', token: 't', user: { id: 'u' }, data: { name: 'storm', options: [{ name: 'settings', type: 1, options: [{ name: 'timezone', value: 'America/New_York' }] }] } });
  await worker.fetch(request, { DB, DISCORD_APPLICATION_ID: 'app', DISCORD_PUBLIC_KEY: publicKey }, { waitUntil: p => pending.push(p) });
  await worker.scheduled({ scheduledTime: now }, { DB }, { waitUntil: p => pending.push(p) });
  await Promise.all(pending);

  assert.equal((await DB.prepare('SELECT timezone FROM preferences WHERE user_id = ?').bind('u').first()).timezone, 'America/New_York');
  assert.deepEqual((await DB.prepare('SELECT id FROM reminders').all()).results.map(r => r.id), ['a']);

  const template = JSON.parse(readFileSync(new URL('../wrangler.example.jsonc', import.meta.url), 'utf8'));
  const cfgEnv = { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), D1_DATABASE_NAME: 'storms', D1_DATABASE_ID: '00000000-0000-0000-0000-000000000001', DISCORD_APPLICATION_ID: '123456789012345678', DISCORD_PUBLIC_KEY: 'b'.repeat(64), DISCORD_BOT_TOKEN: 'secret' };
  const cfg = deploymentConfig(template, cfgEnv);
  assert.equal(cfg.account_id, cfgEnv.CLOUDFLARE_ACCOUNT_ID);
  assert.ok(!JSON.stringify(cfg).includes('secret'));
  assert.throws(() => deploymentConfig(template, { ...cfgEnv, D1_DATABASE_ID: '' }), /valid D1_DATABASE_ID/);
});
