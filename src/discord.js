export const API = 'https://discord.com/api/v10';

// Call the Discord REST API with the bot token, attaching status and retryAfter on failure.
export async function discord(env, path, body, method = 'POST') {
  const res = await fetch(`${API}${path}`, {
    method, headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const data = res.status === 204 ? null : await res.json();
  if (!res.ok) throw Object.assign(new Error(`Discord request failed (${res.status}, code ${data?.code ?? 'unknown'})`), { discord: true, status: res.status, retryAfter: data?.retry_after ?? 0 });
  return data;
}

// Patch a deferred interaction response or clicked message, optionally attaching a PNG.
export async function editResponse(ix, message, image = null, description = '') {
  const body = image ? new FormData() : JSON.stringify(message);
  if (image) {
    body.set('payload_json', JSON.stringify({ ...message, attachments: [{ id: 0, filename: 'storms.png', description }] }));
    body.set('files[0]', image, 'storms.png');
  }
  const res = await fetch(`${API}/webhooks/${ix.application_id}/${ix.token}/messages/@original`, {
    method: 'PATCH', headers: image ? {} : { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Discord response update failed (${res.status})`);
}

// Verify Discord's Ed25519 signature and reject timestamps older than five minutes.
export async function verifyRequest(request, body, publicKey, now = Date.now()) {
  const sig = request.headers.get('X-Signature-Ed25519') ?? '', ts = request.headers.get('X-Signature-Timestamp') ?? '';
  if (!/^[0-9a-f]{128}$/i.test(sig) || !/^\d+$/.test(ts) || Math.abs(now - Number(ts) * 1000) > 300000 || !/^[0-9a-f]{64}$/i.test(publicKey ?? '')) return false;
  const hex = s => Uint8Array.from(s.match(/../g), b => parseInt(b, 16));
  try {
    const key = await crypto.subtle.importKey('raw', hex(publicKey), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, hex(sig), new TextEncoder().encode(ts + body));
  } catch { return false; }
}

const emojiCache = new Map();

// Cache Discord application emojis per isolate, degrading to plain text on failure.
export async function applicationEmojis(env) {
  const app = env.DISCORD_APPLICATION_ID;
  if (!app || !env.DISCORD_BOT_TOKEN) return {};
  const cached = emojiCache.get(app);
  if (cached && cached.until > Date.now()) return cached.value;
  const entry = { until: Date.now() + 3600000 };
  entry.value = discord(env, `/applications/${app}/emojis`, undefined, 'GET')
    .then(d => Object.fromEntries(d.items.map(e => [e.name.replaceAll('_', '-'), { id: e.id, name: e.name }])))
    .catch(() => { entry.until = Date.now() + 60000; return {}; });
  emojiCache.set(app, entry);
  return entry.value;
}

export const emojiText = (emojis, loc) => (emojis[loc ?? 'soulstorm'] ? `<:${emojis[loc ?? 'soulstorm'].name}:${emojis[loc ?? 'soulstorm'].id}> ` : '');
export const relative = ts => `<t:${Math.floor(ts / 1000)}:R>`;
export const clock = ts => `<t:${Math.floor(ts / 1000)}:t>`;
export const privateMessage = content => ({ content, allowed_mentions: { parse: [] }, embeds: [], components: [] });
