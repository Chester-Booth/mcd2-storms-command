"""Build the shared indexed palette, icon sprites and bitmap font masks for Workers."""
import base64, json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
COLOURS = ['#10323e', '#183e4c', '#0a202b', '#07151b', '#284552', '#426e7e', '#86a6b1', '#f4fbfc', '#74ddd3', '#9bb3bb', '#132630', '#0c1f28', '#31535d', '#58d4cd', '#10222b']
FONTS = [('title', 'minecraft-ten.woff2', 24), ('hero', 'minecraft-ten.woff2', 40), ('time', 'minecraft-ten.woff2', 24), ('body', 'minecraft-sixteen.woff2', 18), ('small', 'minecraft-sixteen.woff2', 14)]

icons = {p.stem: Image.open(p).convert('RGBA') for p in sorted((ROOT / 'assets/icons').glob('*.png'))}
samples = Image.new('RGB', (100, max(64, 64 * len(icons))), COLOURS[0])
for i, icon in enumerate(icons.values()):
    samples.paste(icon.convert('RGB').resize((100, 64)), (0, i * 64))

base = [(0, 0, 0)] + [tuple(bytes.fromhex(c[1:])) for c in COLOURS]
shades = [tuple(round(b * (1 - a) + f * a) for b, f in zip(base[bi], base[fi])) for fi in (8, 9, 10) for bi in (1, 2, 4, 6, 11, 12) for a in (1 / 3, 2 / 3)]
palette = ([ch for rgb in base + shades for ch in rgb] + samples.quantize(colors=256 - len(base) - len(shades)).getpalette())[:768]
palette += [0] * (768 - len(palette))
b64 = lambda data: base64.b64encode(bytes(data)).decode()
blend = {
    str(fi): b64(min(range(256), key=lambda i: sum((palette[i * 3 + c] - round(palette[bi * 3 + c] * (1 - cov / 3) + palette[fi * 3 + c] * cov / 3)) ** 2 for c in range(3))) for bi in range(256) for cov in range(4))
    for fi in (8, 9, 10)
}

pal_img = Image.new('P', (1, 1))
pal_img.putpalette(palette)

def encode_sprite(im):
    data = bytearray(im.convert('RGB').quantize(palette=pal_img, dither=Image.Dither.NONE).tobytes())
    for i, a in enumerate(im.getchannel('A').tobytes()):
        if a < 100: data[i] = 0
    return {'w': im.width, 'h': im.height, 'pixels': b64(data)}

sprites = {name: encode_sprite(im.resize((100, 110) if name == 'soulstorm' else (40, 40), Image.Resampling.NEAREST)) for name, im in icons.items()}
fonts = {}
for name, filename, size in FONTS:
    font = ImageFont.truetype(str(ROOT / 'assets/fonts' / filename), size)
    ascent = font.getmetrics()[0]
    fonts[name] = {}
    for ch in ''.join(chr(i) for i in range(32, 127)) + '·':
        mask = Image.new('L', (max(1, round(font.getlength(ch))), size + 10))
        ImageDraw.Draw(mask).text((0, 0), ch, font=font, fill=255, anchor='la')
        bbox = mask.getbbox() or (0, 0, 0, 0)
        fonts[name][ch] = {'w': mask.width, 'h': mask.height, 'top': bbox[1], 'bottom': bbox[3], 'baseline': ascent, 'pixels': b64(min(3, (v + 42) // 85) for v in mask.tobytes())}

(ROOT / 'src/generated').mkdir(parents=True, exist_ok=True)
(ROOT / 'src/generated/art.json').write_text(json.dumps({'width': 560, 'height': 744, 'blend': blend, 'palette': b64(palette), 'sprites': sprites, 'fonts': fonts}, separators=(',', ':')) + '\n')
