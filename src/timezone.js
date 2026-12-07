const ALIASES = { uk: 'Europe/London', gmt: 'Etc/GMT', utc: 'UTC' };
const COMMON = [
  'Europe/London', 'UTC', 'Europe/Paris', 'Europe/Berlin', 'Europe/Helsinki',
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Toronto', 'America/Sao_Paulo',
  'Africa/Johannesburg', 'Africa/Cairo', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Hong_Kong', 'Asia/Tokyo',
  'Australia/Perth', 'Australia/Sydney', 'Pacific/Auckland',
];
const ALL_ZONES = [...new Set([...COMMON, ...Intl.supportedValuesOf('timeZone')])];

// Validate and canonicalise an IANA timezone name or short alias.
export function timezone(value = 'Europe/London') {
  try { return new Intl.DateTimeFormat('en-GB', { timeZone: ALIASES[value.toLowerCase()] ?? value }).resolvedOptions().timeZone; }
  catch { throw new Error('Unknown timezone. Choose a city such as Europe/London or America/New_York'); }
}

// Return up to 25 Discord autocomplete choices matching a city or region query.
export function timezoneChoices(query = '', preferred = 'Europe/London') {
  const q = query.trim().replaceAll(' ', '_').toLowerCase();
  if (q === 'uk') return [{ name: 'London · UK', value: 'Europe/London' }];
  const list = q ? ALL_ZONES.filter(z => z.toLowerCase().includes(q)) : [...new Set([preferred, ...COMMON])];
  if (q) list.sort((a, b) => Number(b.split('/').at(-1).toLowerCase().startsWith(q)) - Number(a.split('/').at(-1).toLowerCase().startsWith(q)));
  return list.slice(0, 25).map(z => ({ name: z === 'UTC' ? 'UTC' : `${z.split('/').at(-1).replaceAll('_', ' ')} · ${z.split('/')[0]}`, value: z }));
}
