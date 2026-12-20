# Render a check picture of the name letters of an areas GLB file, with Blender.
#
#   blender --background --factory-startup --python tools/glb/render_check.py -- <input.glb> <output.png>
#           [--pattern refLetters] [--pitch 40] [--width 1600] [--height 900] [--range FIRST LAST] [--margin 1.12]
#           [--target-height 0.5] [--radius 30]
#
# The camera is derived from the letter objects themselves, so the same script serves the original and the
# rebuilt file: it stands on the front side of the letters (their local +Z in glTF terms), looks down at
# --pitch degrees at the middle of the row (at --target-height above the ground), and its right-hand side is
# the reading direction (local +X). If the name reads left to right in the picture, the letters are oriented
# correctly. Because the old and the new name fill the same span, both files get the same camera.
# Lighting is flat (Workbench, texture colours, back faces culled so flipped triangles show up as holes),
# with cavity lines and a ground shadow to make edges and ground contact visible. A grey plane marks Y = 0.
# Meshes farther than --radius from the row are left out (their long shadows only clutter the picture).
# --range limits the framing to some letters, counted along the reading direction from 0 (for close-ups).
import argparse
import math
import os
import sys

import bpy
from mathutils import Vector


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    parser = argparse.ArgumentParser(prog='render_check.py')
    parser.add_argument('input')
    parser.add_argument('output')
    parser.add_argument('--pattern', default='refLetters')
    parser.add_argument('--pitch', type=float, default=40.0)
    parser.add_argument('--width', type=int, default=1600)
    parser.add_argument('--height', type=int, default=900)
    parser.add_argument('--range', type=int, nargs=2, default=None)
    parser.add_argument('--margin', type=float, default=1.12)
    parser.add_argument('--lens', type=float, default=50.0)
    parser.add_argument('--target-height', type=float, default=0.5)
    parser.add_argument('--radius', type=float, default=30.0)
    args = parser.parse_args(argv)

    source = os.path.abspath(args.input)
    target = os.path.abspath(args.output)

    # Empty scene
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)

    bpy.ops.import_scene.gltf(filepath=source)
    bpy.context.view_layer.update()

    letters = [obj for obj in bpy.data.objects if obj.type == 'MESH' and obj.name.startswith(args.pattern)]
    if not letters:
        print(f'render_check: ERROR no mesh object starts with {args.pattern!r}')
        sys.exit(1)

    # glTF is Y up, Blender is Z up: glTF local +X stays +X, glTF +Y becomes Blender +Z, glTF +Z becomes Blender -Y
    matrix = letters[0].matrix_world
    reading = Vector((matrix[0][0], matrix[1][0], matrix[2][0])).normalized()
    front = -Vector((matrix[0][1], matrix[1][1], matrix[2][1])).normalized()
    up = Vector((0.0, 0.0, 1.0))

    def corners(obj):
        return [obj.matrix_world @ Vector(corner) for corner in obj.bound_box]

    letters.sort(key=lambda obj: obj.matrix_world.translation.dot(reading))
    framed = letters[args.range[0]:args.range[1] + 1] if args.range else letters
    points = [point for obj in framed for point in corners(obj)]
    along = [point.dot(reading) for point in points]
    heights = [point.z for point in points]
    origin = framed[0].matrix_world.translation
    depth_position = origin.dot(front)
    span = max(along) - min(along)
    # Aim at a fixed height above the ground, so pictures of the original and of the rebuilt file share one camera
    target_height = args.target_height if args.range is None else (max(heights) + min(heights)) / 2
    middle = reading * ((max(along) + min(along)) / 2) + front * depth_position + up * target_height

    # Leave out everything far from the row, distant tall objects only add stray shadows to the picture
    hidden = 0
    for obj in bpy.data.objects:
        if obj.type != 'MESH' or obj in letters:
            continue
        centre = sum((obj.matrix_world @ Vector(corner) for corner in obj.bound_box), Vector()) / 8
        if (centre - middle).length > args.radius:
            obj.hide_render = True
            hidden += 1

    lowest = min(point.z for obj in letters for point in corners(obj))
    print(f'render_check: {len(letters)} letter objects, row length {max(p.dot(reading) for o in letters for p in corners(o)) - min(p.dot(reading) for o in letters for p in corners(o)):.4f}, '
          f'lowest point {lowest:.4f}, reading direction {tuple(round(v, 4) for v in reading)}, front {tuple(round(v, 4) for v in front)} (Blender axes)')
    for obj in letters:
        box = corners(obj)
        print(f'render_check:   {obj.name} along {obj.matrix_world.translation.dot(reading):.3f} bottom {min(p.z for p in box):.4f} top {max(p.z for p in box):.4f} vertices {len(obj.data.vertices)}')

    # Ground plane at height 0
    bpy.ops.mesh.primitive_plane_add(size=400.0, location=(middle.x, middle.y, 0.0))
    ground = bpy.context.active_object
    ground.name = 'checkGround'
    ground_material = bpy.data.materials.new('checkGround')
    ground_material.diffuse_color = (0.42, 0.44, 0.47, 1.0)
    ground.data.materials.append(ground_material)

    # Show the base colour texture of every imported material
    for material in bpy.data.materials:
        if material.node_tree:
            for node in material.node_tree.nodes:
                if node.type == 'TEX_IMAGE' and node.image:
                    material.node_tree.nodes.active = node
                    break

    # Camera
    pitch = math.radians(args.pitch)
    half_width = span / 2 * args.margin
    distance = half_width / (18.0 / args.lens)      # 36 mm sensor width
    camera_data = bpy.data.cameras.new('checkCamera')
    camera_data.lens = args.lens
    camera_data.sensor_width = 36.0
    camera_data.clip_start = 0.05
    camera_data.clip_end = 2000.0
    camera = bpy.data.objects.new('checkCamera', camera_data)
    bpy.context.scene.collection.objects.link(camera)
    camera.location = middle + front * (distance * math.cos(pitch)) + up * (distance * math.sin(pitch))
    camera.rotation_mode = 'QUATERNION'
    camera.rotation_quaternion = (middle - camera.location).to_track_quat('-Z', 'Y')

    scene = bpy.context.scene
    scene.camera = camera
    scene.render.engine = 'BLENDER_WORKBENCH'
    scene.render.resolution_x = args.width
    scene.render.resolution_y = args.height
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.filepath = target
    scene.view_settings.view_transform = 'Standard'
    scene.display.render_aa = '8'

    shading = scene.display.shading
    shading.light = 'FLAT'
    shading.color_type = 'TEXTURE'
    shading.show_backface_culling = True
    shading.show_cavity = True
    shading.cavity_type = 'BOTH'
    shading.show_object_outline = True
    shading.show_shadows = True
    shading.shadow_intensity = 0.35

    world = bpy.data.worlds.new('checkWorld')
    world.color = (0.30, 0.32, 0.35)
    scene.world = world

    bpy.ops.render.render(write_still=True)
    print(f'render_check: engine {scene.render.engine}, camera distance {distance:.2f}, pitch {args.pitch}, target height {target_height:.3f}, '
          f'{hidden} mesh objects farther than {args.radius} from the row left out, wrote {target}')


main()
