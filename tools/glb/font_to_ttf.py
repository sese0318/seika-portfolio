# Convert a WOFF font to a plain TTF that Blender can load, and write the glyph metrics next to it.
#
#   python -I tools/glb/font_to_ttf.py node_modules/@fontsource/nunito/files/nunito-latin-900-normal.woff private/glb-work/font.ttf
#
# Needs fontTools (plain WOFF needs no brotli). Writes private/glb-work/font.ttf and private/glb-work/font.metrics.json.
# The metrics file is only a cross-check: make_letters.py reads the advance widths from the TTF itself and compares.
import json
import sys

from fontTools.pens.boundsPen import BoundsPen
from fontTools.ttLib import TTFont


def main():
    if len(sys.argv) != 3:
        sys.exit('usage: python -I font_to_ttf.py <input.woff|ttf|otf> <output.ttf>')
    source, target = sys.argv[1], sys.argv[2]

    # recalcTimestamp=False keeps the modification date stored in the font, so the output is the same on every run
    font = TTFont(source, recalcTimestamp=False)
    if 'glyf' not in font:
        sys.exit('This font has no TrueType outlines (glyf table). Blender needs a TTF or OTF file, use another one.')

    # Plain sfnt container, no WOFF wrapping
    font.flavor = None
    font.save(target)

    # Read the saved file again so the metrics describe exactly what Blender will load
    font = TTFont(target)
    name = font['name']
    cmap = font.getBestCmap()
    glyph_set = font.getGlyphSet()
    hmtx = font['hmtx']

    glyphs = {}
    for code in range(0x20, 0x7F):
        glyph_name = cmap.get(code)
        if glyph_name is None:
            continue
        advance, _ = hmtx[glyph_name]
        pen = BoundsPen(glyph_set)
        glyph_set[glyph_name].draw(pen)
        glyphs[chr(code)] = {'advance': advance, 'bounds': list(pen.bounds) if pen.bounds else None}

    def name_string(name_id):
        record = name.getName(name_id, 3, 1, 0x409)
        return str(record) if record else None

    metrics = {
        'source': source.replace('\\', '/'),
        'family': name_string(1),
        'fullName': name_string(4),
        'copyright': name_string(0),
        'licenseUrl': name_string(14),
        'unitsPerEm': font['head'].unitsPerEm,
        'capHeight': getattr(font['OS/2'], 'sCapHeight', None),
        'hasKernTable': 'kern' in font,
        'glyphs': glyphs,
    }
    metrics_path = target.rsplit('.', 1)[0] + '.metrics.json'
    with open(metrics_path, 'w', encoding='utf-8', newline='\n') as handle:
        json.dump(metrics, handle, indent=1)
        handle.write('\n')

    print(f'wrote {target}')
    print(f'wrote {metrics_path} ({metrics["fullName"]}, unitsPerEm {metrics["unitsPerEm"]}, capHeight {metrics["capHeight"]}, {len(glyphs)} glyphs)')


if __name__ == '__main__':
    main()
