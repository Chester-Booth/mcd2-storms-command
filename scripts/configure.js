import { readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PATTERNS = {
  CLOUDFLARE_ACCOUNT_ID: /^[a-f0-9]{32}$/i,
  D1_DATABASE_NAME: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
  D1_DATABASE_ID: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i,
  DISCORD_APPLICATION_ID: /^\d{17,20}$/,
  DISCORD_PUBLIC_KEY: /^[a-f0-9]{64}$/i,
};

// Validate non-secret deployment IDs and inject them into the Wrangler config template.
export function deploymentConfig(template, env) {
  for (const [k, re] of Object.entries(PATTERNS)) if (!re.test(env[k] ?? '')) throw new Error(`Set a valid ${k} in .env`);
  const cfg = structuredClone(template);
  cfg.account_id = env.CLOUDFLARE_ACCOUNT_ID;
  Object.assign(cfg.d1_databases[0], { database_name: env.D1_DATABASE_NAME, database_id: env.D1_DATABASE_ID });
  cfg.vars = { ...cfg.vars, DISCORD_APPLICATION_ID: env.DISCORD_APPLICATION_ID, DISCORD_PUBLIC_KEY: env.DISCORD_PUBLIC_KEY };
  return cfg;
}

export function configure() {
  let env;
  try { env = parseEnv(readFileSync(new URL('../.env', import.meta.url), 'utf8')); }
  catch { throw new Error('Copy .env.example to .env and fill in your deployment details'); }
  const template = JSON.parse(readFileSync(new URL('../wrangler.example.jsonc', import.meta.url), 'utf8'));
  writeFileSync(new URL('../wrangler.jsonc', import.meta.url), JSON.stringify(deploymentConfig(template, env), null, 2) + '\n');
  return env;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { configure(); console.log('Generated wrangler.jsonc'); }
