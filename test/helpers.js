import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { validateSchedule } from '../src/schedule.js';

const MIGRATIONS = new URL('../migrations/', import.meta.url);

// Spin up an in-memory SQLite database matching D1's prepare/batch interface and all migrations.
export function database() {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
  const wrap = (sql, args = []) => ({
    bind: (...p) => wrap(sql, p),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => db.prepare(sql).run(...args),
  });
  return {
    prepare: sql => wrap(sql),
    batch: async stmts => {
      db.exec('BEGIN');
      try { const res = []; for (const s of stmts) res.push(await s.run()); db.exec('COMMIT'); return res; }
      catch (err) { db.exec('ROLLBACK'); throw err; }
    },
  };
}

export const sourceSchedule = {
  epochUtc: '2026-01-01T00:00:00Z', durationSeconds: 1200, cadenceSeconds: 2400,
  areas: ['howling-woods', 'singers-meadow', 'rainy-plains', 'humbler-huskland', 'lullaby-hills', 'frozen-highlands', 'honeycomb-fields']
    .map(id => ({ name: id.split('-').map(s => s[0].toUpperCase() + s.slice(1)).join(' '), href: `/2/locations/${id}` })),
};
export const schedule = validateSchedule(sourceSchedule);
export const page = v => `<script>self.__next_f.push(${JSON.stringify([1, `22:["$","div",null,{"storm":${JSON.stringify(v)}}]`])})</script>`;
export const seed = (DB, s = schedule, now = Date.now()) => DB.prepare("INSERT INTO schedule (id, data, version, checked_at, attempted_at) VALUES (1, ?, 'old', ?, ?)").bind(JSON.stringify(s), now, now).run();
export const addReminder = (DB, r) => DB.prepare('INSERT INTO reminders (id, user_id, dm_channel, location, repeating, next_at, status, lease_until, last_error, created_at, before_minutes, destination, guild_id) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)')
  .bind(r.id, r.user ?? 'u', r.channel ?? 'dm', r.location ?? null, r.repeat ? 1 : 0, r.nextAt ?? 1, r.status ?? 'active', r.error ?? null, r.createdAt ?? 0, r.before ?? 0, r.dest ?? 'dm', r.guild ?? null).run();
