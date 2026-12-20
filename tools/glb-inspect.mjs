// Print a short inventory of a GLB file: top-level nodes, nodes whose name matches a pattern, images and materials.
//   node tools/glb-inspect.mjs static/areas/areas.glb "letters|statue|logo"
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { getBounds } from '@gltf-transform/core'

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
const doc = await io.read(process.argv[2])
const pattern = new RegExp(process.argv[3] || '.', 'i')
const root = doc.getRoot()
const r = (n) => Math.round(n * 100) / 100

const scene = root.listScenes()[0]
console.log('TOP', scene.listChildren().map((n) => `${n.getName()}(${n.listChildren().length})`).join(' | '))
console.log('COUNTS nodes', root.listNodes().length, 'meshes', root.listMeshes().length, 'materials', root.listMaterials().length, 'textures', root.listTextures().length)

for(const node of root.listNodes())
{
    if(!pattern.test(node.getName())) continue
    const parent = node.getParentNode()
    const b = getBounds(node)
    const size = b.max.map((v, i) => r(v - b.min[i]))
    const center = b.max.map((v, i) => r((v + b.min[i]) / 2))
    const mesh = node.getMesh()
    const mats = mesh ? [...new Set(mesh.listPrimitives().map((p) => p.getMaterial()?.getName()))].join(',') : ''
    const attrs = mesh ? mesh.listPrimitives()[0].listSemantics().join(',') : ''
    console.log(`${node.getName()} <- ${parent ? parent.getName() : 'scene'} | center ${center} size ${size} | rot ${node.getRotation().map(r)} | kids ${node.listChildren().map((c) => c.getName()).join(',') || '-'} | extras ${JSON.stringify(node.getExtras())} | mat ${mats} | ${attrs}`)
}
console.log('IMAGES', root.listTextures().map((t) => `${t.getName() || t.getURI()}:${t.getMimeType()}:${t.getSize()?.join('x')}:${Math.round((t.getImage()?.byteLength || 0) / 1024)}KB`).join(' | '))
