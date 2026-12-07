import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { configure } from './configure.js';
import { discord } from '../src/discord.js';

const opt = (type, name, description, extra = {}) => ({ type, name, description, ...extra });
const tz = opt(3, 'timezone', 'Search all timezones by city, e.g. London or New York.', { autocomplete: true });
const loc = opt(3, 'location', 'Search for a storm location.', { autocomplete: true });
export const commands = [
  { name: 'storms', contexts: [0, 1, 2], integration_types: [0, 1], description: 'Show the current and next seven Soul Storms', options: [tz, loc] },
  { name: 'storm', contexts: [0, 1, 2], integration_types: [0, 1], description: 'Manage your Soul Storm preferences and reminders', options: [
    opt(1, 'settings', 'Save your timezone', { options: [{ ...tz, required: true }] }),
    opt(1, 'remind', 'Get a reminder for the next storm', { options: [
      { ...loc, description: 'A specific region. Leave empty for the next storm anywhere.' },
      opt(5, 'repeat', 'Keep reminding you each time. Defaults to false'),
      opt(4, 'before', 'Minutes before the start, from 0 to 30. Defaults to 0.', { min_value: 0, max_value: 30 }),
      opt(3, 'where', 'Where to send the reminder. Defaults to DMs', { choices: [{ name: 'DMs', value: 'dm' }, { name: 'Channel', value: 'channel' }] }),
      opt(7, 'channel', 'Choose a channel, or leave empty to use the current channel', { channel_types: [0, 5] }),
    ] }),
    opt(1, 'reminders', 'Privately view and cancel your reminders'),
  ] },
];

const config = configure(), { DISCORD_APPLICATION_ID: app, DISCORD_BOT_TOKEN: token, DISCORD_GUILD_ID: guild } = config;
if (!token) { console.error('Set DISCORD_BOT_TOKEN in .env'); process.exit(1); }
if (guild && !/^\d+$/.test(guild)) throw new Error('DISCORD_GUILD_ID must be a numeric server ID');

const { items } = await discord(config, `/applications/${app}/emojis`, undefined, 'GET');
for (const file of readdirSync(new URL('../assets/icons/', import.meta.url)).filter(f => f.endsWith('.png'))) {
  const name = file.slice(0, -4).replaceAll('-', '_');
  if (items.some(e => e.name === name)) continue;
  await discord(config, `/applications/${app}/emojis`, { name, image: `data:image/png;base64,${readFileSync(new URL(`../assets/icons/${file}`, import.meta.url)).toString('base64')}` });
  console.log(`Uploaded :${name}:`);
}

if (!process.argv.includes('--commands-only')) {
  const application = await discord(config, '/oauth2/applications/@me', undefined, 'GET');
  const owner = config.DISCORD_OWNER_ID || application.team?.owner_user_id || application.owner?.id;
  if (!/^\d+$/.test(owner ?? '')) throw new Error('Set DISCORD_OWNER_ID in .env for schedule outage alerts');
  if (spawnSync('wrangler', ['secret', 'bulk'], { input: JSON.stringify({ DISCORD_BOT_TOKEN: token, DISCORD_OWNER_ID: owner }), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).status !== 0) {
    console.error('Secret upload failed. Run wrangler secret put DISCORD_BOT_TOKEN interactively');
    process.exit(1);
  }
}

await discord(config, '/applications/@me', { integration_types_config: {
  '0': { oauth2_install_params: { scopes: ['bot', 'applications.commands'], permissions: '51200' } },
  '1': { oauth2_install_params: { scopes: ['applications.commands'], permissions: '0' } },
} }, 'PATCH');
await discord(config, `/applications/${app}/commands`, commands, 'PUT');
if (guild) await discord(config, `/applications/${app}/guilds/${guild}/commands`, commands.map(({ contexts, integration_types, ...rest }) => rest), 'PUT');
console.log(`Server install: https://discord.com/oauth2/authorize?client_id=${app}&scope=bot%20applications.commands&permissions=51200&integration_type=0`);
console.log(`Personal install: https://discord.com/oauth2/authorize?client_id=${app}&scope=applications.commands&integration_type=1`);
