# Build one extruded mesh per letter of a text from a TTF font, with Blender, and write the result as JSON.
#
#   blender --background --factory-startup --python tools/glb/make_letters.py --
#
# Everything after "--" is optional and overrides tools/glb/config.json (section "letters"):
#   --config FILE   --text "SEIKA KARAMATSU"   --ttf FILE   --out FILE   --metrics FILE
#   --resolution N (curve steps per font curve segment)   --smooth-angle DEG
#
# Output (letters.json):
#   glyphs   one mesh per distinct character: positions, normals, indices, advance width, ink bounds
#   letters  one entry per letter of the text, in reading order, with its pen position (sum of the advance
#            widths before it, spaces included, no kerning)
# Units: x and y are font units, the origin is the pen position on the baseline, +x is the reading direction,
# +y is up. z runs from -0.5 to +0.5 (unit depth), +z is the front face. There is no bevel, so the consumer
# can scale z to any depth. Caps have normals of exactly +z or -z, side walls are smooth where the outline
# turns by less than the smooth angle and split elsewhere. Triangles are counter-clockwise seen from outside.
#
# The advance widths are read from the TTF tables by this script (Blender does not expose them). If a metrics
# file written by font_to_ttf.py is available, advances and ink bounds are compared with it.
import argparse
import json
import math
import os
import struct
import sys

import bmesh
import bpy

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.normpath(os.path.join(SCRIPT_DIR, '..', '..'))
WELD_DISTANCE = 1e-6        # Blender units, joins the cap outline with the side wall outline
DEGENERATE_AREA = 1e-12     # Blender units squared, triangles below this are dropped


def fail(message):
    print(f'make_letters: ERROR {message}')
    sys.exit(1)


def repo_path(path):
    return path if os.path.isabs(path) else os.path.join(REPO_ROOT, path)


# ---------------------------------------------------------------------------------------------------------
# Minimal TTF reader: units per em, cap height, character to glyph map, advance widths
# ---------------------------------------------------------------------------------------------------------

class FontMetrics:
    def __init__(self, path):
        with open(path, 'rb') as handle:
            self.data = handle.read()
        data = self.data

        sfnt_version, table_count = struct.unpack_from('>IH', data, 0)
        if sfnt_version not in (0x00010000, 0x74727565, 0x4F54544F):
            fail(f'{path} is not a TTF or OTF file (WOFF must be converted first, see font_to_ttf.py)')

        self.tables = {}
        for index in range(table_count):
            tag, _, offset, length = struct.unpack_from('>4sIII', data, 12 + 16 * index)
            self.tables[tag.decode('latin-1')] = (offset, length)
        for required in ('head', 'hhea', 'maxp', 'hmtx', 'cmap'):
            if required not in self.tables:
                fail(f'{path} has no {required} table')

        self.units_per_em = struct.unpack_from('>H', data, self.tables['head'][0] + 18)[0]
        self.h_metric_count = struct.unpack_from('>H', data, self.tables['hhea'][0] + 34)[0]
        self.glyph_count = struct.unpack_from('>H', data, self.tables['maxp'][0] + 4)[0]

        self.cap_height = None
        if 'OS/2' in self.tables:
            offset, length = self.tables['OS/2']
            version = struct.unpack_from('>H', data, offset)[0]
            if version >= 2 and length >= 90:
                self.cap_height = struct.unpack_from('>h', data, offset + 88)[0]

        self.cmap_offset, self.cmap_format = self._pick_cmap()

    def _pick_cmap(self):
        data = self.data
        cmap = self.tables['cmap'][0]
        subtable_count = struct.unpack_from('>H', data, cmap + 2)[0]
        best = None
        for index in range(subtable_count):
            platform, encoding, offset = struct.unpack_from('>HHI', data, cmap + 4 + 8 * index)
            fmt = struct.unpack_from('>H', data, cmap + offset)[0]
            is_unicode = platform == 0 or (platform == 3 and encoding in (1, 10))
            if not is_unicode or fmt not in (4, 12):
                continue
            rank = 2 if fmt == 12 else 1
            if best is None or rank > best[0]:
                best = (rank, cmap + offset, fmt)
        if best is None:
            fail('the font has no Unicode cmap subtable in format 4 or 12')
        return best[1], best[2]

    def glyph_index(self, char):
        data = self.data
        code = ord(char)
        base = self.cmap_offset

        if self.cmap_format == 12:
            group_count = struct.unpack_from('>I', data, base + 12)[0]
            for group in range(group_count):
                start, end, start_glyph = struct.unpack_from('>III', data, base + 16 + 12 * group)
                if start <= code <= end:
                    return start_glyph + (code - start)
            return 0

        if code > 0xFFFF:
            return 0
        segment_count = struct.unpack_from('>H', data, base + 6)[0] // 2
        end_codes = base + 14
        start_codes = end_codes + 2 * segment_count + 2
        id_deltas = start_codes + 2 * segment_count
        id_range_offsets = id_deltas + 2 * segment_count
        for segment in range(segment_count):
            end = struct.unpack_from('>H', data, end_codes + 2 * segment)[0]
            if end < code:
                continue
            start = struct.unpack_from('>H', data, start_codes + 2 * segment)[0]
            if start > code:
                return 0
            delta = struct.unpack_from('>h', data, id_deltas + 2 * segment)[0]
            range_offset_position = id_range_offsets + 2 * segment
            range_offset = struct.unpack_from('>H', data, range_offset_position)[0]
            if range_offset == 0:
                return (code + delta) & 0xFFFF
            glyph = struct.unpack_from('>H', data, range_offset_position + range_offset + 2 * (code - start))[0]
            return (glyph + delta) & 0xFFFF if glyph else 0
        return 0

    def advance(self, char):
        glyph = self.glyph_index(char)
        if glyph == 0:
            fail(f'the font has no glyph for {char!r}')
        index = min(glyph, self.h_metric_count - 1)
        return struct.unpack_from('>H', self.data, self.tables['hmtx'][0] + 4 * index)[0]


# ---------------------------------------------------------------------------------------------------------
# Blender: text curve to mesh
# ---------------------------------------------------------------------------------------------------------

def text_to_mesh(font, body, resolution):
    curve = bpy.data.curves.new('glyph', type='FONT')
    curve.body = body
    curve.font = font
    curve.size = 1.0
    curve.shear = 0.0
    curve.space_character = 1.0
    curve.space_word = 1.0
    curve.align_x = 'LEFT'
    curve.align_y = 'TOP_BASELINE'
    curve.offset = 0.0
    curve.extrude = 0.5         # half depth, the mesh runs from z -0.5 to +0.5
    curve.bevel_depth = 0.0     # no bevel, like the original letters
    curve.resolution_u = resolution
    curve.fill_mode = 'BOTH'

    obj = bpy.data.objects.new('glyph', curve)
    bpy.context.scene.collection.objects.link(obj)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    mesh = bpy.data.meshes.new_from_object(obj.evaluated_get(depsgraph), depsgraph=depsgraph)
    bpy.data.objects.remove(obj)
    bpy.data.curves.remove(curve)
    return mesh


def mesh_min_x(mesh):
    return min(vertex.co.x for vertex in mesh.vertices)


def cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def build_glyph(font, char, resolution, smooth_angle, blender_units_per_font_unit):
    mesh = text_to_mesh(font, char, resolution)
    raw_vertex_count = len(mesh.vertices)
    side_face_count = sum(1 for polygon in mesh.polygons if polygon.loop_total == 4)

    # Weld caps to walls, triangulate, make every face point outward
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=WELD_DISTANCE)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    # Smooth everywhere, then mark edges sharper than the angle. The cap to wall edge is 90 degrees, so caps stay flat.
    mesh.shade_smooth()
    mesh.set_sharp_from_angle(angle=math.radians(smooth_angle))
    mesh.update()

    coordinates = [tuple(vertex.co) for vertex in mesh.vertices]
    corner_normals = [tuple(normal.vector) for normal in mesh.corner_normals]
    loops = [loop.vertex_index for loop in mesh.loops]

    # Watertight and consistently wound: every directed edge exists once and its opposite exists once
    directed = {}
    for polygon in mesh.polygons:
        if polygon.loop_total != 3:
            fail(f'glyph {char!r}: a face is not a triangle after triangulation')
        corners = loops[polygon.loop_start:polygon.loop_start + 3]
        for k in range(3):
            edge = (corners[k], corners[(k + 1) % 3])
            directed[edge] = directed.get(edge, 0) + 1
    watertight = all(count == 1 and directed.get((b, a)) == 1 for (a, b), count in directed.items())

    positions = []      # font units for x and y, unit depth for z
    normals = []
    indices = []
    lookup = {}
    dropped = 0
    volume = 0.0

    def output_vertex(loop_index):
        vertex_index = loops[loop_index]
        x, y, z = coordinates[vertex_index]
        nx, ny, nz = corner_normals[loop_index]
        if abs(abs(z) - 0.5) > 1e-5:
            fail(f'glyph {char!r}: vertex z {z} is not on a cap plane')
        if abs(nz) > 1e-3 and abs(abs(nz) - 1.0) > 1e-3:
            fail(f'glyph {char!r}: normal {nx, ny, nz} is neither a cap nor a wall normal')
        if abs(nz) > 0.5:
            normal = (0.0, 0.0, 1.0 if nz > 0 else -1.0)
        else:
            length = math.hypot(nx, ny)
            normal = (nx / length, ny / length, 0.0)
        key = (vertex_index, round(normal[0], 5), round(normal[1], 5), round(normal[2], 5))
        if key not in lookup:
            lookup[key] = len(positions)
            positions.append((x / blender_units_per_font_unit, y / blender_units_per_font_unit, 0.5 if z > 0 else -0.5))
            normals.append(normal)
        return lookup[key]

    for polygon in mesh.polygons:
        corner_loops = range(polygon.loop_start, polygon.loop_start + 3)
        p0, p1, p2 = (coordinates[loops[loop_index]] for loop_index in corner_loops)
        geometric = cross(sub(p1, p0), sub(p2, p0))
        if math.sqrt(dot(geometric, geometric)) * 0.5 < DEGENERATE_AREA:
            dropped += 1
            continue
        triangle = [output_vertex(loop_index) for loop_index in corner_loops]
        for corner in triangle:
            if dot(geometric, normals[corner]) <= 0:
                fail(f'glyph {char!r}: a triangle winds against its vertex normal')
        indices.extend(triangle)
        q0, q1, q2 = (positions[corner] for corner in triangle)
        volume += dot(q0, cross(q1, q2)) / 6.0

    bpy.data.meshes.remove(mesh)

    if volume <= 0:
        fail(f'glyph {char!r}: the mesh is inside out (signed volume {volume})')

    xs = [position[0] for position in positions]
    ys = [position[1] for position in positions]
    return {
        'bounds': [round(min(xs), 4), round(min(ys), 4), round(max(xs), 4), round(max(ys), 4)],
        'vertexCount': len(positions),
        'triangleCount': len(indices) // 3,
        'outlinePoints': side_face_count,
        'blenderVertexCount': raw_vertex_count,
        'droppedDegenerateTriangles': dropped,
        'watertight': watertight,
        'area': round(volume, 2),       # unit depth, so the volume equals the glyph area in font units squared
        'positions': [round(value, 4) for position in positions for value in position],
        'normals': [round(value, 6) for normal in normals for value in normal],
        'indices': indices,
    }


# ---------------------------------------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------------------------------------

def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    parser = argparse.ArgumentParser(prog='make_letters.py')
    parser.add_argument('--config', default=os.path.join(SCRIPT_DIR, 'config.json'))
    parser.add_argument('--text')
    parser.add_argument('--ttf')
    parser.add_argument('--out')
    parser.add_argument('--metrics')
    parser.add_argument('--resolution', type=int)
    parser.add_argument('--smooth-angle', type=float)
    parser.add_argument('--bounds-tolerance', type=float, default=2.0, help='font units, for the comparison with the metrics file')
    args = parser.parse_args(argv)

    with open(repo_path(args.config), 'r', encoding='utf-8') as handle:
        config = json.load(handle)['letters']

    text = args.text or config['text']
    ttf_path = repo_path(args.ttf or config['font'])
    out_path = repo_path(args.out or config['meshes'])
    metrics_path = repo_path(args.metrics or config.get('fontMetrics', '')) if (args.metrics or config.get('fontMetrics')) else None
    resolution = args.resolution or config.get('curveResolution', 2)
    smooth_angle = args.smooth_angle or config.get('smoothAngle', 30)

    if not os.path.isfile(ttf_path):
        fail(f'font file not found: {ttf_path} (run font_to_ttf.py first)')
    if not text.strip():
        fail('the text is empty')

    metrics = FontMetrics(ttf_path)
    if metrics.cap_height is None:
        fail('the font has no cap height (OS/2 table version 2 or later is needed)')
    font = bpy.data.fonts.load(ttf_path)

    # Blender scales glyphs by its own factor. Measure it: a leading space moves the glyph by the space advance.
    reference = next(char for char in text if char != ' ')
    plain = text_to_mesh(font, reference, 1)
    shifted = text_to_mesh(font, ' ' + reference, 1)
    blender_units_per_font_unit = (mesh_min_x(shifted) - mesh_min_x(plain)) / metrics.advance(' ')
    bpy.data.meshes.remove(plain)
    bpy.data.meshes.remove(shifted)
    if not blender_units_per_font_unit > 0:
        fail('could not measure the glyph scale Blender uses')

    glyphs = {}
    for char in text:
        if char == ' ' or char in glyphs:
            continue
        glyph = build_glyph(font, char, resolution, smooth_angle, blender_units_per_font_unit)
        glyphs[char] = {'advance': metrics.advance(char), **glyph}

    letters = []
    pen = 0
    for char in text:
        if char != ' ':
            letters.append({'char': char, 'penX': pen})
        pen += metrics.advance(char)

    # Optional comparison with the fontTools metrics
    comparison = None
    if metrics_path and os.path.isfile(metrics_path):
        with open(metrics_path, 'r', encoding='utf-8') as handle:
            reference_metrics = json.load(handle)
        worst = 0.0
        if reference_metrics['unitsPerEm'] != metrics.units_per_em or reference_metrics['capHeight'] != metrics.cap_height:
            fail('units per em or cap height differ from the metrics file')
        for char in sorted(set(text)):
            expected = reference_metrics['glyphs'].get(char)
            if expected is None:
                fail(f'the metrics file has no entry for {char!r}')
            if expected['advance'] != metrics.advance(char):
                fail(f'advance of {char!r}: TTF reader {metrics.advance(char)}, metrics file {expected["advance"]}')
            if char == ' ':
                continue
            for mine, theirs in zip(glyphs[char]['bounds'], expected['bounds']):
                worst = max(worst, abs(mine - theirs))
        if worst > args.bounds_tolerance:
            fail(f'ink bounds differ from the metrics file by {worst:.3f} font units (tolerance {args.bounds_tolerance})')
        comparison = {'file': os.path.relpath(metrics_path, REPO_ROOT).replace('\\', '/'), 'advancesEqual': True, 'worstBoundsDifference': round(worst, 3)}

    result = {
        'generator': 'tools/glb/make_letters.py',
        'blender': bpy.app.version_string,
        'text': text,
        'font': {
            'file': os.path.relpath(ttf_path, REPO_ROOT).replace('\\', '/'),
            'name': font.name,
            'unitsPerEm': metrics.units_per_em,
            'capHeight': metrics.cap_height,
            'spaceAdvance': metrics.advance(' '),
            'blenderUnitsPerFontUnit': blender_units_per_font_unit,
        },
        'curveResolution': resolution,
        'smoothAngle': smooth_angle,
        'units': 'x, y in font units from the pen position on the baseline; z from -0.5 to 0.5, +z is the front',
        'metricsComparison': comparison,
        'letters': letters,
        'totalAdvance': pen,
        'glyphs': glyphs,
    }
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, 'w', encoding='utf-8', newline='\n') as handle:
        json.dump(result, handle, separators=(',', ':'))
        handle.write('\n')

    print(f'make_letters: Blender {bpy.app.version_string}, font {font.name}, unitsPerEm {metrics.units_per_em}, capHeight {metrics.cap_height}, '
          f'Blender units per font unit {blender_units_per_font_unit:.9f} (1/{1 / blender_units_per_font_unit:.2f})')
    print(f'make_letters: text {text!r}, curve resolution {resolution}, smooth angle {smooth_angle}')
    for char, glyph in glyphs.items():
        print(f'make_letters: glyph {char} advance {glyph["advance"]} bounds {glyph["bounds"]} vertices {glyph["vertexCount"]} triangles {glyph["triangleCount"]} '
              f'outline points {glyph["outlinePoints"]} dropped {glyph["droppedDegenerateTriangles"]} watertight {glyph["watertight"]} area {glyph["area"]}')
    total_vertices = sum(glyphs[letter['char']]['vertexCount'] for letter in letters)
    total_triangles = sum(glyphs[letter['char']]['triangleCount'] for letter in letters)
    print(f'make_letters: {len(letters)} letters, {total_vertices} vertices and {total_triangles} triangles in total, total advance {pen}')
    if comparison:
        print(f'make_letters: advances equal to {comparison["file"]}, worst ink bounds difference {comparison["worstBoundsDifference"]} font units')
    if not all(glyph['watertight'] for glyph in glyphs.values()):
        print('make_letters: WARNING at least one glyph is not watertight')
    print(f'make_letters: wrote {out_path}')


main()
