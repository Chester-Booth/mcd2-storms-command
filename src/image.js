import { deflateSync } from 'node:zlib';
import art from './generated/art.json' with { type: 'json' };
import { snapshot } from './schedule.js';

const { width: W, height: H } = art;
const decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const palette = decode(art.palette);
const blend = Object.fromEntries(Object.entries(art.blend).map(([k, v]) => [k, decode(v)]));
const sprites = Object.fromEntries(Object.entries(art.sprites).map(([k, s]) => [k, { ...s, data: decode(s.pixels) }]));
const fonts = Object.fromEntries(Object.entries(art.fonts).map(([n, gs]) => [n, Object.fromEntries(Object.entries(gs).map(([c, g]) => [c, { ...g, data: decode(g.pixels) }]))]));
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });

function fillRect(px, x, y, w, h, colour) {
  for (let row = y, xEnd = Math.min(x + w, W); row < Math.min(y + h, H); row++) px.fill(colour, row * W + x, row * W + xEnd);
}

// Build the static card background once per isolate instead of shipping a 555 KB pixel blob.
const background = new Uint8Array(W * H).fill(1);
for (let y = 0; y < H; y += 70) for (let x = 0; x < W; x += 70) if ((x / 70 + y / 70) % 3 === 0) fillRect(background, x, y, 70, 70, 2);
for (const r of [
  [1, 1, W - 2, 2, 5], [1, H - 3, W - 2, 2, 5], [1, 1, 2, H - 2, 5], [W - 3, 1, 2, H - 2, 5],
  [14, 14, 532, 40, 6], [14, 14, 532, 2, 7], [14, 68, 532, 172, 5], [15, 69, 530, 170, 4], [14, 253, 532, 456, 4],
]) fillRect(background, ...r);
for (let i = 0; i < 7; i++) fillRect(background, 22, 261 + i * 63, 516, 58, i % 2 ? 12 : 11);

function pngChunk(type, data) {
  const out = new Uint8Array(data.length + 12), view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < out.length - 4; i++) crc = crcTable[(crc ^ out[i]) & 255] ^ (crc >>> 8);
  view.setUint32(out.length - 4, (crc ^ 0xffffffff) >>> 0);
  return out;
}

// Render the Soul Storm status card as an indexed PNG Blob for Discord attachments.
export function renderImage(schedule, now, zone, location = null) {
  const pixels = background.slice(), { current, upcoming } = snapshot(schedule, now, location);
  const blit = (s, x, y, colour = null) => {
    if (!s) return;
    for (let r = 0; r < s.h && r + y < H; r++) for (let c = 0; c < s.w && c + x < W; c++) {
      const v = s.data[r * s.w + c];
      if (v) pixels[(r + y) * W + c + x] = colour === null ? v : blend[colour][pixels[(r + y) * W + c + x] * 4 + v];
    }
  };
  const measure = (str, font) => [...str].reduce((n, ch) => n + (fonts[font][ch] ?? fonts[font]['?']).w, 0);
  const text = (val, x, y, font = 'body', colour = 8, max = 520) => {
    let str = String(val);
    while (measure(str, font) > max && str.length > 1) str = str.slice(0, -2) + '.';
    for (const ch of str) { const g = fonts[font][ch] ?? fonts[font]['?']; blit(g, x, y - fonts[font].M.top, colour); x += g.w; }
  };
  const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const dateFmt = new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: 'numeric', month: 'short' });
  const base = f => fonts[f].M.baseline - fonts[f].M.top;

  text('SOUL STORMS', (W - measure('SOUL STORMS', 'title')) >> 1, Math.round((68 - (fonts.title.M.bottom - fonts.title.M.top)) / 2), 'title');
  blit(sprites.soulstorm, 34, 96);
  const words = (location ? upcoming[0].area.name : current ? current.area.name : 'NO ACTIVE STORM').toUpperCase().split(' ');
  [words.slice(0, -1).join(' '), words.at(-1)].filter(Boolean).slice(0, 2).forEach((line, i) => text(line, 157, 89 + i * 36, 'hero', 8, 365));

  const until = current ? current.end : upcoming[0].start, countdown = `${Math.max(0, Math.ceil((until - now) / 60000))} MIN`;
  const labelX = 157 + measure(countdown, 'time') + 12;
  text(countdown, 157, 174, 'time', 8);
  text(current ? 'remaining' : 'until next storm', labelX, 174 + base('time') - base('small'), 'small', 9, 520 - labelX);
  fillRect(pixels, 157, 213, 330, 8, 13);
  const span = current ? schedule.duration : schedule.cadence * (location ? schedule.areas.length : 1) - schedule.duration;
  fillRect(pixels, 159, 215, Math.max(1, Math.round(326 * (span > 0 ? Math.min(1, Math.max(0, (until - now) / span)) : 1))), 4, 14);

  upcoming.forEach((storm, i) => {
    const y = 261 + i * 63;
    blit(sprites[storm.area.id] ?? sprites.soulstorm, 30, y + 8);
    text(storm.area.name, 82, y + 9, 'body', 8, 340);
    text(`${location ? `${dateFmt.format(storm.start)} · ` : ''}until ${timeFmt.format(storm.end)}`, 82, y + 34, 'small', 10, 340);
    text(timeFmt.format(storm.start), 449, y + 19, 'time', 8, 80);
  });
  text(`${dateFmt.format(now)} · ${timeFmt.format(now)} · ${zone}`, 22, 721, 'small', 10, 516);

  const scanlines = new Uint8Array((W + 1) * H);
  for (let y = 0; y < H; y++) scanlines.set(pixels.subarray(y * W, (y + 1) * W), y * (W + 1) + 1);
  return new Blob([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', new Uint8Array([0, 0, W >> 8, W & 255, 0, 0, H >> 8, H & 255, 8, 3, 0, 0, 0])),
    pngChunk('PLTE', palette), pngChunk('IDAT', deflateSync(scanlines, { level: 1 })), pngChunk('IEND', new Uint8Array()),
  ], { type: 'image/png' });
}
