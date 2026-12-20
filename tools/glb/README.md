# tools/glb

Rebuilds the model files of the 3D world from the pristine originals in git: new name letters, three areas removed, brand images neutralised, respawn points pruned. Everything is driven by `config.json`. Nothing under `static/` is touched, results go to `private/glb-out/` and are copied into `static/` by hand.

Run every command from the repository root, in Git Bash. `BLENDER` stands for Blender 5.2 or later:

```sh
BLENDER="$USERPROFILE/Apps/blender-5.2.3-windows-x64/blender.exe"
```

Run only one Blender at a time.

## Commands, in order

```sh
# 0. Pristine sources from git (the import commit), once
mkdir -p private/glb-src private/glb-work private/glb-out
for f in areas/areas.glb areas/areas-compressed.glb respawns/respawnsReferences.glb respawns/respawnsReferences-compressed.glb; do
    git show bf2e356:static/$f > private/glb-src/$(basename $f)
done

# 1. Font: WOFF to TTF (Blender cannot read WOFF), plus a metrics file used as a cross-check
python -I tools/glb/font_to_ttf.py node_modules/@fontsource/nunito/files/nunito-latin-900-normal.woff private/glb-work/font.ttf

# 2. Letter meshes (the one command for make_letters.py), writes private/glb-work/letters.json
"$BLENDER" --background --factory-startup --python tools/glb/make_letters.py --

# 3. Rebuild (the one command for rebuild.mjs), writes the four GLB files and rebuild-report.json to private/glb-out/
node tools/glb/rebuild.mjs
```

Steps 0 to 2 only need repeating when the font, the text or the curve resolution changes. Step 3 is all it takes after editing the lists in `config.json`.

## Checks

```sh
node tools/glb/check.mjs          # PASS and FAIL lines, exit code 1 on any failure
node tools/glb/three_check.mjs    # loads the files with the three.js GLTFLoader and replays the game's model handling
node tools/glb/inspect.mjs private/glb-out/areas-compressed.glb "refLetters" --sort-x

# Pictures (Workbench, flat light, camera in front of the letters, 40 degrees down, 1600x900)
"$BLENDER" --background --factory-startup --python tools/glb/render_check.py -- private/glb-out/areas.glb private/glb-out/letters_check.png
"$BLENDER" --background --factory-startup --python tools/glb/render_check.py -- private/glb-src/areas.glb private/glb-out/letters_original.png

# Picture of the compressed file: Blender reads Draco but not KTX2, so make a throw-away copy with PNG images first
node tools/glb/preview_copy.mjs private/glb-out/areas-compressed.glb private/glb-out/areas.glb private/glb-work/areas-compressed.preview.glb
"$BLENDER" --background --factory-startup --python tools/glb/render_check.py -- private/glb-work/areas-compressed.preview.glb private/glb-out/letters_check_compressed.png
```

`tools/glb-inspect.mjs` (one folder up) cannot open Draco files, `inspect.mjs` here is the same inventory with the decoder registered.

## config.json

| key | meaning |
|---|---|
| `sourceDir`, `outputDir` | where the pristine files are read and where results are written |
| `assetNote` | text written to `asset.extras.modifiedBy` of every output, as a mark that the file was edited after export. Remove the key or set it to `false` for no mark |
| `letters.text` | the name. Spaces become word gaps |
| `letters.font`, `letters.fontMetrics`, `letters.meshes` | TTF, its metrics file, and the mesh file made in step 2 |
| `letters.curveResolution` | steps per curve segment of the font outline (2 gives about the vertex budget of the old letters) |
| `letters.smoothAngle` | wall edges sharper than this many degrees are split |
| `letters.parent`, `letters.oldNodePattern` | where the old letters are and how to recognise them |
| `letters.nodePrefix`, `letters.firstNumber`, `letters.colliderPrefix`, `letters.meshPrefix` | names of the new nodes, colliders and meshes |
| `letters.spanFactor` | 1 fills the span of the old name exactly, less shrinks the name around the same centre |
| `letters.collider.*Factor` | `"auto"` takes the proportion measured on the old colliders, a number overrides it |
| `areas.removeNodes`, `respawns.removeNodes` | node names to delete with everything below them (exact names, each must exist once) |
| `areas.replaceLetters` | swap the letters in these files |
| `areas.neutralImages` | embedded images to replace by a flat fill of their most common opaque colour with a white star |
| `check.forbiddenWords` | words that must not occur in any output file (this list is the only reason they occur in this folder) |

A group is any top-level entry with a `files` list. Files of one group get the same edits.

## How it works

- `glb-raw.mjs` edits the GLB container directly (JSON chunk and binary chunk). A bufferView that survives is copied byte for byte, so untouched Draco meshes and KTX2 images stay exactly as they were. Reading and writing the compressed file through the gltf-transform document model would decode and re-encode every Draco mesh, which is why it is not used for writing. gltf-transform is used in the checks to read the results back.
- After the edits, every mesh, material, texture, image, sampler, accessor and bufferView that was in use before and has no user any more is dropped. Things that were already unused in the source file are left alone.
- `make_letters.py` builds one mesh per distinct character with Blender (text object, no bevel, unit depth) and reads the advance widths from the TTF itself. `rebuild.mjs` measures the old letters in the file (line, span, baseline, depth, UV, material, collider proportions) and places the new ones: one uniform scale so the ink of the whole text, word gap included, fills the old span. Pen positions are plain sums of advance widths, no kerning.
- Each letter gets one child `cuboid.NNN` without mesh whose scale is the full box size, which is how `sources/Game/Objects.js` reads colliders.
- In a Draco file the new letters are Draco encoded with the settings read from the old letters.
- Replaced images are PNG in both files. In the compressed file their textures point to them through the plain `source` field, the other textures keep KHR_texture_basisu.

## Files

| file | role |
|---|---|
| `config.json` | all settings |
| `font_to_ttf.py` | step 1 (system Python with fontTools) |
| `make_letters.py` | step 2 (Blender) |
| `rebuild.mjs` | step 3 |
| `glb-raw.mjs`, `draco.mjs` | shared code: raw GLB reading and writing, Draco decode and encode |
| `check.mjs`, `three_check.mjs`, `inspect.mjs`, `render_check.py`, `preview_copy.mjs` | checks |
