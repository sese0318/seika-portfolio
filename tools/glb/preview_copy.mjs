// Make a copy of a compressed areas file that Blender can open, for check renders only.
//
//   node tools/glb/preview_copy.mjs private/glb-out/areas-compressed.glb private/glb-out/areas.glb private/glb-work/areas-compressed.preview.glb
//
// Blender reads Draco meshes but not KTX2 images, and it refuses a file that lists KHR_texture_basisu as required.
// This copy keeps every mesh exactly as it is in the compressed file (Draco bytes untouched) and swaps each
// KTX2 image for the PNG of the same name from the uncompressed file. Never ship the copy, it is a test aid.
import path from 'node:path'
import { readGlb, writeGlb } from './glb-raw.mjs'

const [ compressedPath, plainPath, targetPath ] = process.argv.slice(2)
if(!targetPath)
{
    console.error('usage: node tools/glb/preview_copy.mjs <compressed.glb> <uncompressed.glb> <output.glb>')
    process.exit(1)
}

const gltf = readGlb(compressedPath)
const plain = readGlb(plainPath)
const pngByName = new Map(plain.json.images.filter((image) => image.mimeType === 'image/png').map((image) => [ image.name, plain.views[image.bufferView] ]))

let swapped = 0
gltf.json.images.forEach((image, index) =>
{
    if(image.mimeType !== 'image/ktx2')
        return
    const png = pngByName.get(image.name)
    if(!png)
        throw new Error(`no PNG named ${image.name} in ${path.basename(plainPath)}`)
    gltf.views[image.bufferView] = png
    image.mimeType = 'image/png'
    swapped++

    for(const texture of gltf.json.textures)
    {
        if(texture.extensions?.KHR_texture_basisu?.source !== index)
            continue
        delete texture.extensions.KHR_texture_basisu
        if(Object.keys(texture.extensions).length === 0)
            delete texture.extensions
        texture.source = index
    }
})

for(const key of [ 'extensionsUsed', 'extensionsRequired' ])
{
    if(gltf.json[key])
        gltf.json[key] = gltf.json[key].filter((name) => name !== 'KHR_texture_basisu')
}

const draco = gltf.json.meshes.flatMap((mesh) => mesh.primitives).filter((primitive) => primitive.extensions?.KHR_draco_mesh_compression).length
const bytes = writeGlb(targetPath, gltf)
console.log(`wrote ${targetPath} (${bytes} bytes): ${swapped} KTX2 images swapped for PNG, ${draco} Draco primitives kept as they are`)
