// Same inventory as tools/glb-inspect.mjs, but with the Draco decoder registered, so it also opens the
// compressed files (tools/glb-inspect.mjs stops with "Cannot read properties of undefined (reading 'DT_FLOAT32')"
// on any Draco file, pristine ones included).
//
//   node tools/glb/inspect.mjs private/glb-out/areas-compressed.glb "refLetters"
//
// Prints the top-level nodes, the nodes whose name matches the pattern (sorted by ascending world X when
// --sort-x is given), the extensions, the images and the materials.
import { getBounds, NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { loadDraco } from './draco.mjs'

const draco = await loadDraco()
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'draco3d.decoder': draco.decoder, 'draco3d.encoder': draco.encoder })

const options = process.argv.slice(2).filter((argument) => argument.startsWith('--'))
const [ file, expression ] = process.argv.slice(2).filter((argument) => !argument.startsWith('--'))
if(!file)
{
    console.error('usage: node tools/glb/inspect.mjs <file.glb> [pattern] [--sort-x]')
    process.exit(1)
}

const doc = await io.read(file)
const pattern = new RegExp(expression || '.', 'i')
const root = doc.getRoot()
const r = (n) => Math.round(n * 100) / 100

const scene = root.listScenes()[0]
console.log('TOP', scene.listChildren().map((n) => `${n.getName()}(${n.listChildren().length})`).join(' | '))
console.log('COUNTS nodes', root.listNodes().length, 'meshes', root.listMeshes().length, 'materials', root.listMaterials().length, 'textures', root.listTextures().length)
console.log('EXTENSIONS used', root.listExtensionsUsed().map((e) => e.extensionName).join(', ') || '-', '| required', root.listExtensionsRequired().map((e) => e.extensionName).join(', ') || '-')

const rows = []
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
    rows.push({ x: (b.max[0] + b.min[0]) / 2, line: `${node.getName()} <- ${parent ? parent.getName() : 'scene'} | center ${center} size ${size} | rot ${node.getRotation().map(r)} | kids ${node.listChildren().map((c) => c.getName()).join(',') || '-'} | extras ${JSON.stringify(node.getExtras())} | mat ${mats} | ${attrs}` })
}
if(options.includes('--sort-x'))
    rows.sort((a, b) => a.x - b.x)
for(const row of rows)
    console.log(row.line)

console.log('IMAGES', root.listTextures().map((t) => `${t.getName() || t.getURI()}:${t.getMimeType()}:${t.getSize()?.join('x')}:${Math.round((t.getImage()?.byteLength || 0) / 1024)}KB`).join(' | '))
console.log('MATERIALS', root.listMaterials().map((m) => m.getName()).join(' | '))
