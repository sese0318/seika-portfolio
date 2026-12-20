// Check the files written by rebuild.mjs against the pristine originals.
//
//   node tools/glb/check.mjs [--config tools/glb/config.json]
//
// Every line is PASS, FAIL or INFO. The exit code is 1 when anything failed.
// The files are read back in two independent ways: raw (glb-raw.mjs) and through gltf-transform with every
// extension and the Draco decoder registered.
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import sharp from 'sharp'
import { dracoSettings, loadDraco } from './draco.mjs'
import { KINDS, reachable, readGlb, SLOTS } from './glb-raw.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repository = path.resolve(here, '..', '..')
const fromRepository = (target) => (path.isAbsolute(target) ? target : path.join(repository, target))
const argument = process.argv.indexOf('--config')
const config = JSON.parse(fs.readFileSync(argument >= 0 ? path.resolve(process.argv[argument + 1]) : path.join(here, 'config.json'), 'utf8'))
const sourceDir = fromRepository(config.sourceDir)
const outputDir = fromRepository(config.outputDir)

const draco = await loadDraco()
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'draco3d.decoder': draco.decoder, 'draco3d.encoder': draco.encoder })

let failures = 0
let passes = 0
const pass = (message) => { passes++; console.log(`PASS  ${message}`) }
const fail = (message) => { failures++; console.log(`FAIL  ${message}`) }
const info = (message) => console.log(`INFO  ${message}`)
const check = (condition, message, detail = '') => (condition ? pass(message) : fail(`${message}${detail ? ` (${detail})` : ''}`))
const section = (title) => console.log(`\n== ${title}`)

const hash = (data) => crypto.createHash('sha1').update(data).digest('hex')
const round = (value, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const apply = (m, p) => [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
]
const direction = (m, p) => [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2],
]
const close = (a, b, tolerance) => a.length === b.length && a.every((value, index) => Math.abs(value - b[index]) <= tolerance)
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length

// three.js GLTFLoader cleans node names like this (PropertyBinding.sanitizeNodeName)
const sanitize = (name) => name.replace(/\s/g, '_').replace(/[\[\]\.:\/]/g, '')

/**
 * Loading
 */
const files = Object.entries(config).filter(([ , group ]) => group && Array.isArray(group.files)).flatMap(([ groupName, group ]) => group.files.map((name) => ({ name, groupName, group })))
for(const file of files)
{
    file.sourcePath = path.join(sourceDir, file.name)
    file.outputPath = path.join(outputDir, file.name)
    file.sourceBytes = fs.readFileSync(file.sourcePath)
    file.outputBytes = fs.readFileSync(file.outputPath)
    file.sourceRaw = readGlb(file.sourcePath)
    file.outputRaw = readGlb(file.outputPath)
}

/**
 * 1. Sizes
 */
section('1. File sizes')
for(const file of files)
    info(`${file.name}: ${file.sourceBytes.length} -> ${file.outputBytes.length} bytes (${round(100 * file.outputBytes.length / file.sourceBytes.length, 1)} %), sha256 ${crypto.createHash('sha256').update(file.outputBytes).digest('hex').slice(0, 16)}`)

/**
 * 2. Raw integrity
 */
section('2. Raw container integrity (JSON and binary chunk)')
const COMPONENT_SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const TYPE_WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }
for(const file of files)
{
    const { json, views } = file.outputRaw
    const problems = []

    // Declared lengths
    const total = file.outputBytes.readUInt32LE(8)
    if(total !== file.outputBytes.length)
        problems.push(`header length ${total} is not the file length ${file.outputBytes.length}`)
    if(file.outputBytes.length % 4 !== 0)
        problems.push('file length is not a multiple of 4')

    // Every reference points to an existing element, and everything is used
    let marks = null
    try
    {
        marks = reachable(json)
        for(const kind of KINDS)
        {
            ;(json[kind] || []).forEach((item, index) =>
            {
                for(const slot of SLOTS[kind](item))
                {
                    const target = slot.holder[slot.key]
                    if(!Number.isInteger(target) || target < 0 || target >= (json[slot.kind] || []).length)
                        problems.push(`${kind}[${index}] points to ${slot.kind}[${target}]`)
                }
                if(!marks[kind].has(index))
                    problems.push(`${kind}[${index}] (${item.name ?? 'unnamed'}) is not used by anything`)
            })
        }
    }
    catch(error)
    {
        problems.push(error.message)
    }

    // bufferViews inside the buffer, accessors inside their views and aligned
    const bufferLength = json.buffers?.[0]?.byteLength ?? 0
    ;(json.bufferViews || []).forEach((view, index) =>
    {
        if((view.byteOffset || 0) + view.byteLength > bufferLength)
            problems.push(`bufferView ${index} runs past the buffer`)
        if(views[index].length !== view.byteLength)
            problems.push(`bufferView ${index} length mismatch`)
    })
    ;(json.accessors || []).forEach((accessor, index) =>
    {
        if(accessor.bufferView === undefined)
            return
        const view = json.bufferViews[accessor.bufferView]
        const size = COMPONENT_SIZE[accessor.componentType]
        const stride = view.byteStride || size * TYPE_WIDTH[accessor.type]
        const end = (accessor.byteOffset || 0) + stride * (accessor.count - 1) + size * TYPE_WIDTH[accessor.type]
        if(end > view.byteLength)
            problems.push(`accessor ${index} runs past its bufferView`)
        if(((view.byteOffset || 0) + (accessor.byteOffset || 0)) % size !== 0)
            problems.push(`accessor ${index} is not aligned`)
    })

    // Scene children exist once
    for(const scene of json.scenes || [])
    {
        if(new Set(scene.nodes).size !== scene.nodes.length)
            problems.push('a scene lists a node twice')
    }
    const childCounts = new Map()
    for(const node of json.nodes || [])
    {
        for(const child of node.children || [])
            childCounts.set(child, (childCounts.get(child) || 0) + 1)
    }
    if([ ...childCounts.values() ].some((count) => count > 1))
        problems.push('a node has two parents')

    check(problems.length === 0, `${file.name}: references, usage, buffer ranges and alignment are consistent`, problems.slice(0, 5).join('; '))
    info(`${file.name}: extensionsUsed [${(json.extensionsUsed || []).join(', ')}], extensionsRequired [${(json.extensionsRequired || []).join(', ')}], generator "${json.asset.generator}", asset.extras ${JSON.stringify(json.asset.extras)}`)
}

/**
 * 3. Reopen with gltf-transform
 */
section('3. Reopen with gltf-transform (all extensions, Draco decoder and encoder registered)')
const countsOf = (doc) =>
{
    const root = doc.getRoot()
    return { nodes: root.listNodes().length, meshes: root.listMeshes().length, materials: root.listMaterials().length, textures: root.listTextures().length, accessors: root.listAccessors().length }
}
for(const file of files)
{
    file.sourceDoc = await io.read(file.sourcePath)
    try
    {
        file.outputDoc = await io.read(file.outputPath)
        const before = countsOf(file.sourceDoc)
        const after = countsOf(file.outputDoc)
        pass(`${file.name}: loads without error. nodes ${before.nodes} -> ${after.nodes}, meshes ${before.meshes} -> ${after.meshes}, materials ${before.materials} -> ${after.materials}, textures ${before.textures} -> ${after.textures}`)
    }
    catch(error)
    {
        fail(`${file.name}: gltf-transform cannot read it: ${error.message}`)
    }
}
if(files.some((file) => !file.outputDoc))
{
    console.log(`\n${failures} FAILED, stopping because a file cannot be read`)
    process.exit(1)
}

/**
 * 4. Forbidden words
 */
section('4. Text scan (case-insensitive) of the JSON chunk and of every byte of the file')
const words = config.check.forbiddenWords
function scanText(text, list)
{
    const lower = text.toLowerCase()
    const hits = []
    for(const word of list)
    {
        let from = 0
        while(true)
        {
            const at = lower.indexOf(word, from)
            if(at < 0)
                break
            hits.push({ word, at, context: text.slice(Math.max(0, at - 24), at + word.length + 24).replace(/[^\x20-\x7e]/g, '.') })
            from = at + 1
        }
    }
    return hits
}
function scanFile(bytes)
{
    const jsonLength = bytes.readUInt32LE(12)
    const jsonText = bytes.subarray(20, 20 + jsonLength).toString('utf8')
    const result = { json: scanText(jsonText, words), binary: [] }
    // Everything after the JSON chunk as single-byte text, and as 16 bit text at both alignments
    const rest = bytes.subarray(20 + jsonLength)
    result.binary.push(...scanText(rest.toString('latin1'), words).map((hit) => ({ ...hit, encoding: '8 bit' })))
    result.binary.push(...scanText(rest.toString('utf16le'), words).map((hit) => ({ ...hit, encoding: '16 bit' })))
    result.binary.push(...scanText(rest.subarray(1).toString('utf16le'), words).map((hit) => ({ ...hit, encoding: '16 bit, odd offset' })))
    return result
}
for(const file of files)
{
    const before = scanFile(file.sourceBytes)
    const after = scanFile(file.outputBytes)
    const tally = (hits) => words.map((word) => `${word} ${hits.filter((hit) => hit.word === word).length}`).filter((entry) => !entry.endsWith(' 0')).join(', ') || 'none'
    info(`${file.name} BEFORE: JSON hits: ${tally(before.json)}; binary hits: ${tally(before.binary)}`)
    check(after.json.length === 0 && after.binary.length === 0, `${file.name}: no forbidden word in the output (JSON chunk and binary chunk)`, `JSON: ${tally(after.json)}; binary: ${tally(after.binary)}`)
    for(const hit of [ ...after.json.map((entry) => ({ ...entry, where: 'JSON' })), ...after.binary.map((entry) => ({ ...entry, where: `binary ${entry.encoding}` })) ])
        info(`  hit "${hit.word}" in ${hit.where} at ${hit.at}: ...${hit.context}...`)
}

/**
 * 4b. Text hidden inside the embedded images: PNG text chunks (also the compressed ones), colour profiles,
 *     EXIF blocks, and the key and value block of KTX2 files. The byte scan above cannot see deflated text.
 */
section('4b. Text inside the embedded images (PNG text, profile and EXIF chunks inflated; KTX2 key and value data)')
const PATH_LIKE = /[A-Za-z]:[\\/][\w .\\/-]{3,}|\/(?:Users|home|Volumes|mnt)\/[\w .\\/-]+|\\\\[\w.-]+\\[\w .\\-]+/g
function pngTexts(data)
{
    const chunks = []
    const texts = []
    let offset = 8
    while(offset + 8 <= data.length)
    {
        const length = data.readUInt32BE(offset)
        const type = data.toString('latin1', offset + 4, offset + 8)
        const body = data.subarray(offset + 8, offset + 8 + length)
        chunks.push(type)
        const zero = body.indexOf(0)
        try
        {
            if(type === 'tEXt')
                texts.push({ type, key: body.toString('latin1', 0, zero), text: body.toString('latin1', zero + 1) })
            else if(type === 'zTXt')
                texts.push({ type, key: body.toString('latin1', 0, zero), text: zlib.inflateSync(body.subarray(zero + 2)).toString('latin1') })
            else if(type === 'iTXt')
            {
                const compressed = body[zero + 1] === 1
                const languageEnd = body.indexOf(0, zero + 3)
                const translatedEnd = body.indexOf(0, languageEnd + 1)
                const payload = body.subarray(translatedEnd + 1)
                texts.push({ type, key: body.toString('latin1', 0, zero), text: (compressed ? zlib.inflateSync(payload) : payload).toString('utf8') })
            }
            else if(type === 'iCCP')
            {
                const profile = zlib.inflateSync(body.subarray(zero + 2))
                texts.push({ type, key: body.toString('latin1', 0, zero), text: `${profile.toString('latin1')}\n${Buffer.from(profile).swap16().toString('utf16le')}` })
            }
            else if(type === 'eXIf')
                texts.push({ type, key: 'exif', text: `${body.toString('latin1')}\n${body.toString('utf16le')}` })
        }
        catch(error)
        {
            texts.push({ type, key: 'unreadable', text: '' })
        }
        offset += 12 + length
    }
    return { chunks, texts }
}
function ktx2Texts(data)
{
    const texts = []
    const start = data.readUInt32LE(56)
    const end = start + data.readUInt32LE(60)
    let offset = start
    while(offset + 4 <= end)
    {
        const length = data.readUInt32LE(offset)
        const entry = data.subarray(offset + 4, offset + 4 + length)
        const zero = entry.indexOf(0)
        texts.push({ type: 'KTX2 key', key: entry.toString('utf8', 0, zero), text: entry.subarray(zero + 1).toString('utf8').replace(/\0+$/, '') })
        offset += 4 + Math.ceil(length / 4) * 4
    }
    return { chunks: [ 'KTX2' ], texts }
}
function imageTextReport(raw)
{
    const lines = []
    const wordHits = []
    const pathHits = []
    const chunkTypes = new Set()
    for(const image of raw.json.images || [])
    {
        const data = raw.views[image.bufferView]
        const { chunks, texts } = image.mimeType === 'image/png' ? pngTexts(data) : image.mimeType === 'image/ktx2' ? ktx2Texts(data) : { chunks: [], texts: [] }
        chunks.forEach((type) => chunkTypes.add(type))
        for(const entry of texts)
        {
            const printable = entry.type === 'iCCP' || entry.type === 'eXIf' ? `${entry.text.length} characters` : JSON.stringify(entry.text.slice(0, 120))
            lines.push(`${image.name}: ${entry.type} "${entry.key}" = ${printable}`)
            for(const hit of scanText(`${entry.key} ${entry.text}`, words))
                wordHits.push(`${image.name} ${entry.type} "${entry.key}": ${hit.word}`)
            for(const match of `${entry.key} ${entry.text}`.match(PATH_LIKE) || [])
                pathHits.push(`${image.name} ${entry.type} "${entry.key}": ${match.slice(0, 80)}`)
        }
    }
    return { lines, wordHits, pathHits, chunkTypes: [ ...chunkTypes ] }
}
for(const file of files.filter((entry) => entry.outputRaw.json.images))
{
    const before = imageTextReport(file.sourceRaw)
    const after = imageTextReport(file.outputRaw)
    info(`${file.name} BEFORE: chunk types ${before.chunkTypes.join(' ')}; ${before.lines.length} text entries; forbidden words ${before.wordHits.length}; path-like strings ${before.pathHits.length}`)
    info(`${file.name} AFTER: chunk types ${after.chunkTypes.join(' ')}; ${after.lines.length} text entries`)
    for(const line of [ ...new Set(after.lines.map((entry) => entry.replace(/^[^:]+: /, ''))) ])
        info(`  distinct entry: ${line}`)
    check(after.wordHits.length === 0, `${file.name}: no forbidden word in any text, profile or EXIF chunk of the embedded images`, after.wordHits.join('; '))
    check(after.pathHits.length === 0, `${file.name}: no path-like string (drive letter, /Users/, /home/ and the like) in those chunks`, after.pathHits.join('; '))
}
{
    // Path-like strings anywhere else in the files (JSON chunk and raw bytes)
    for(const file of files)
    {
        const text = file.outputBytes.toString('latin1')
        const matches = [ ...new Set(text.match(PATH_LIKE) || []) ].filter((match) => /^[A-Za-z]:[\\/](?:Users|Documents|Program|home|dev|Windows)|^\/(?:Users|home|Volumes|mnt)\/|^\\\\/.test(match))
        check(matches.length === 0, `${file.name}: no file system path in the JSON chunk or in the raw bytes`, matches.slice(0, 5).join('; '))
    }
}

/**
 * 5. Everything that was not targeted is unchanged (through gltf-transform, by node path)
 */
section('5. Untouched content compared with the pristine files (gltf-transform, node by node)')
function pathMap(doc)
{
    const map = new Map()
    const walk = (node, prefix, counter) =>
    {
        const base = `${prefix}/${node.getName()}`
        const seen = counter.get(base) || 0
        counter.set(base, seen + 1)
        const key = seen ? `${base}#${seen}` : base
        map.set(key, node)
        const childCounter = new Map()
        for(const child of node.listChildren())
            walk(child, key, childCounter)
    }
    doc.getRoot().listScenes().forEach((scene, index) =>
    {
        const counter = new Map()
        for(const child of scene.listChildren())
            walk(child, `scene${index}`, counter)
    })
    return map
}

const signatureCache = new WeakMap()
const cached = (object, build) =>
{
    if(!signatureCache.has(object))
        signatureCache.set(object, build())
    return signatureCache.get(object)
}
const accessorSignature = (accessor) => (accessor ? cached(accessor, () =>
{
    const array = accessor.getArray()
    return `${accessor.getType()}/${accessor.getComponentType()}/${accessor.getNormalized()}/${accessor.getCount()}/${hash(Buffer.from(array.buffer, array.byteOffset, array.byteLength))}`
}) : null)
function textureSignature(texture, textureInfo, neutral)
{
    if(!texture)
        return null
    return {
        name: texture.getName(),
        // the neutral images are replaced on purpose, so only their name and sampler are compared
        image: neutral.includes(texture.getName()) ? 'replaced on purpose' : `${texture.getMimeType()}/${hash(Buffer.from(texture.getImage()))}`,
        sampler: [ textureInfo.getWrapS(), textureInfo.getWrapT(), textureInfo.getMagFilter(), textureInfo.getMinFilter(), textureInfo.getTexCoord() ],
    }
}
const materialSignature = (material, neutral) => (material ? cached(material, () => JSON.stringify({
    name: material.getName(),
    extras: material.getExtras(),
    alpha: [ material.getAlphaMode(), material.getAlphaCutoff(), material.getDoubleSided() ],
    factors: [ material.getBaseColorFactor(), material.getEmissiveFactor(), material.getRoughnessFactor(), material.getMetallicFactor() ],
    emissiveStrength: material.getExtension('KHR_materials_emissive_strength')?.getEmissiveStrength() ?? null,
    baseColor: textureSignature(material.getBaseColorTexture(), material.getBaseColorTextureInfo(), neutral),
    emissive: textureSignature(material.getEmissiveTexture(), material.getEmissiveTextureInfo(), neutral),
    normal: textureSignature(material.getNormalTexture(), material.getNormalTextureInfo(), neutral),
    occlusion: textureSignature(material.getOcclusionTexture(), material.getOcclusionTextureInfo(), neutral),
    metallicRoughness: textureSignature(material.getMetallicRoughnessTexture(), material.getMetallicRoughnessTextureInfo(), neutral),
})) : null)
const meshSignature = (mesh, neutral) => (mesh ? cached(mesh, () => JSON.stringify({
    name: mesh.getName(),
    extras: mesh.getExtras(),
    primitives: mesh.listPrimitives().map((primitive) => ({
        mode: primitive.getMode(),
        material: materialSignature(primitive.getMaterial(), neutral),
        indices: accessorSignature(primitive.getIndices()),
        attributes: Object.fromEntries(primitive.listSemantics().map((semantic) => [ semantic, accessorSignature(primitive.getAttribute(semantic)) ])),
    })),
})) : null)
const nodeSignature = (node, neutral) => JSON.stringify({
    name: node.getName(),
    transform: [ node.getTranslation(), node.getRotation(), node.getScale() ],
    extras: node.getExtras(),
    mesh: meshSignature(node.getMesh(), neutral),
})

for(const file of files)
{
    const neutral = file.group.neutralImages || []
    const removed = file.group.removeNodes || []
    const letterPattern = file.group.replaceLetters ? new RegExp(config.letters.oldNodePattern) : null
    const before = pathMap(file.sourceDoc)
    const after = pathMap(file.outputDoc)
    file.paths = { before, after }

    const isLetterPath = (key) => letterPattern && key.split('/').slice(1).some((part) => letterPattern.test(part.replace(/#\d+$/, '')))
    // A removed node can sit at any depth (an area root, or a child such as the award badges under projects)
    const isRemovedPath = (key) => key.split('/').slice(1).some((part) => removed.includes(part.replace(/#\d+$/, '')))

    let same = 0
    const different = []
    const unexpected = []
    for(const [ key, node ] of after)
    {
        if(isLetterPath(key))
            continue
        const original = before.get(key)
        if(!original)
            unexpected.push(key)
        else if(nodeSignature(original, neutral) !== nodeSignature(node, neutral))
            different.push(key)
        else
            same++
    }
    const missing = [ ...before.keys() ].filter((key) => !after.has(key) && !isRemovedPath(key) && !isLetterPath(key))
    const gone = [ ...before.keys() ].filter((key) => isRemovedPath(key)).length

    check(different.length === 0 && unexpected.length === 0 && missing.length === 0,
        `${file.name}: ${same} surviving nodes are identical to the pristine file (name, transform, extras, mesh data, material, texture bytes), ${gone} nodes removed with their roots`,
        `different ${different.slice(0, 3)}, unexpected ${unexpected.slice(0, 3)}, missing ${missing.slice(0, 3)}`)
    check(removed.every((name) => ![ ...after.keys() ].some((key) => key.split('/').some((part) => part.replace(/#\d+$/, '') === name))), `${file.name}: none of [${removed.join(', ')}] is left`)

    // Children order of every surviving parent is unchanged (new letters aside)
    let orderProblems = 0
    for(const [ key, node ] of after)
    {
        const original = before.get(key)
        if(!original || isLetterPath(key))
            continue
        const names = (parent) => parent.listChildren().map((child) => child.getName()).filter((name) => !(letterPattern && letterPattern.test(name)) && !removed.includes(name))
        if(names(original).join('|') !== names(node).join('|'))
            orderProblems++
    }
    const sceneNames = (doc) => doc.getRoot().listScenes()[0].listChildren().map((child) => child.getName()).filter((name) => !removed.includes(name))
    check(orderProblems === 0 && sceneNames(file.sourceDoc).join('|') === sceneNames(file.outputDoc).join('|'), `${file.name}: order of children is unchanged everywhere`)
    info(`${file.name}: scene children now: ${file.outputDoc.getRoot().listScenes()[0].listChildren().map((child) => child.getName()).join(', ')}`)
}

/**
 * 6. Byte identity of the surviving data (raw)
 */
section('6. Surviving binary data is byte-identical to the pristine files (raw)')
for(const file of files)
{
    const { json: before, views: beforeViews } = file.sourceRaw
    const { json: after, views: afterViews } = file.outputRaw
    if(!after.bufferViews)
    {
        info(`${file.name}: no binary data`)
        continue
    }
    const letterMeshes = new Set((after.meshes || []).map((mesh, index) => (mesh.name.startsWith(config.letters.meshPrefix) ? index : -1)).filter((index) => index >= 0))

    // Draco buffers
    const dracoViews = (json, onlyMeshes) => (json.meshes || []).flatMap((mesh, index) => mesh.primitives.filter((primitive) => primitive.extensions?.KHR_draco_mesh_compression).map((primitive) => ({ mesh: index, view: primitive.extensions.KHR_draco_mesh_compression.bufferView })))
    const beforeDraco = new Set(dracoViews(before).map((entry) => hash(beforeViews[entry.view])))
    const afterDraco = dracoViews(after)
    if(afterDraco.length)
    {
        const old = afterDraco.filter((entry) => !letterMeshes.has(entry.mesh))
        const identical = old.filter((entry) => beforeDraco.has(hash(afterViews[entry.view]))).length
        check(identical === old.length, `${file.name}: ${identical} of ${old.length} surviving Draco buffers are byte-identical to pristine ones (${afterDraco.length - old.length} new letter buffers on top)`)

        // The new letters are written like the letters they replace: same bitstream version, method and bit depths
        const settingsOf = (json, views, meshIndex) =>
        {
            const extension = json.meshes[meshIndex].primitives[0].extensions.KHR_draco_mesh_compression
            return JSON.stringify(dracoSettings(draco.decoder, views[extension.bufferView], extension.attributes))
        }
        const pattern = new RegExp(config.letters.oldNodePattern)
        const oldSettings = new Set(before.nodes.filter((node) => pattern.test(node.name)).map((node) => settingsOf(before, beforeViews, node.mesh)))
        const newSettings = new Set([ ...letterMeshes ].map((meshIndex) => settingsOf(after, afterViews, meshIndex)))
        check(oldSettings.size === 1 && newSettings.size === 1 && [ ...oldSettings ][0] === [ ...newSettings ][0], `${file.name}: the ${letterMeshes.size} new letter buffers use the Draco settings of the old letters: ${[ ...newSettings ].join(' ')}`, `old ${[ ...oldSettings ].join(' ')}`)
    }

    // Plain accessor data
    const accessorViews = (json, skipMeshes) =>
    {
        const skip = new Set()
        ;(json.meshes || []).forEach((mesh, index) =>
        {
            if(!skipMeshes.has(index))
                return
            for(const primitive of mesh.primitives)
            {
                for(const accessor of [ ...Object.values(primitive.attributes), primitive.indices ])
                    skip.add(accessor)
            }
        })
        return (json.accessors || []).map((accessor, index) => ({ index, view: accessor.bufferView })).filter((entry) => entry.view !== undefined && !skip.has(entry.index))
    }
    const beforePlain = new Set(accessorViews(before, new Set()).map((entry) => hash(beforeViews[entry.view])))
    const afterPlain = accessorViews(after, letterMeshes)
    if(afterPlain.length)
    {
        const identical = afterPlain.filter((entry) => beforePlain.has(hash(afterViews[entry.view]))).length
        check(identical === afterPlain.length, `${file.name}: ${identical} of ${afterPlain.length} surviving plain accessor buffers are byte-identical to pristine ones`)
    }

    // Images
    const neutral = file.group.neutralImages || []
    const beforeImages = new Map(before.images.map((image) => [ image.name, `${image.mimeType}/${hash(beforeViews[image.bufferView])}` ]))
    const untouched = after.images.filter((image) => !neutral.includes(image.name))
    const identical = untouched.filter((image) => beforeImages.get(image.name) === `${image.mimeType}/${hash(afterViews[image.bufferView])}`).length
    check(identical === untouched.length && after.images.length === before.images.length, `${file.name}: ${identical} of ${untouched.length} untouched images are byte-identical (${untouched.map((image) => image.mimeType.split('/')[1]).filter((type, index, list) => list.indexOf(type) === index).join(', ')}), ${after.images.length - untouched.length} replaced on purpose`)
}

/**
 * 7. The two files of each pair have the same node tree
 */
section('7. Uncompressed and compressed outputs have the same node tree')
for(const [ groupName, group ] of Object.entries(config).filter(([ , value ]) => value && Array.isArray(value.files)))
{
    const [ first, ...others ] = group.files.map((name) => files.find((file) => file.name === name))
    const shape = (item) => JSON.stringify({
        transform: [ item.getTranslation(), item.getRotation(), item.getScale() ],
        extras: item.getExtras(),
        children: item.listChildren().map((child) => child.getName()),
        mesh: item.getMesh() ? { name: item.getMesh().getName(), primitives: item.getMesh().listPrimitives().map((primitive) => [ primitive.getMode(), primitive.getMaterial()?.getName(), primitive.listSemantics().join(), primitive.getIndices().getCount() ]) } : null,
    })
    const differing = (a, b) =>
    {
        const keys = new Set()
        for(const [ key, node ] of a)
        {
            if(!b.has(key) || shape(node) !== shape(b.get(key)))
                keys.add(key)
        }
        for(const key of b.keys())
        {
            if(!a.has(key))
                keys.add(key)
        }
        return keys
    }
    const letterPattern = group.replaceLetters ? new RegExp(config.letters.oldNodePattern) : null
    const isLetterPath = (key) => letterPattern && key.split('/').slice(1).some((part) => letterPattern.test(part.replace(/#\d+$/, '')))

    for(const other of others)
    {
        // The pristine pair is not identical either: the compression step zeroed transform noise of about 1e-6
        // and welded some vertices. Only differences that the pristine pair does not have count as a problem.
        const now = differing(first.paths.after, other.paths.after)
        const pristine = differing(first.paths.before, other.paths.before)
        const fresh = [ ...now ].filter((key) => !pristine.has(key) || isLetterPath(key))
        const letterNodes = [ ...first.paths.after.keys() ].filter(isLetterPath).length
        check(first.paths.after.size === other.paths.after.size && fresh.length === 0,
            `${groupName}: ${first.name} and ${other.name} have the same ${first.paths.after.size} node paths${letterNodes ? `, the ${letterNodes} new letter and collider nodes are identical in both` : ''}; ${now.size} other nodes differ between the two files exactly where the pristine pair already differs (pristine pair: ${pristine.size} differing nodes), no new difference`,
            fresh.slice(0, 4).join('; '))
    }
}

/**
 * 8. Letters
 */
function letterInfo(node)
{
    const primitive = node.getMesh().listPrimitives()[0]
    const position = primitive.getAttribute('POSITION')
    const normal = primitive.getAttribute('NORMAL')
    const uv = primitive.getAttribute('TEXCOORD_0')
    const indices = primitive.getIndices()
    const world = node.getWorldMatrix()
    const local = []
    const points = []
    for(let index = 0; index < position.getCount(); index++)
    {
        const point = position.getElement(index, [])
        local.push(point)
        points.push(apply(world, point))
    }
    const min = [ 0, 1, 2 ].map((axis) => Math.min(...local.map((point) => point[axis])))
    const max = [ 0, 1, 2 ].map((axis) => Math.max(...local.map((point) => point[axis])))
    return {
        node, primitive, world, local, points, min, max,
        normals: Array.from({ length: normal.getCount() }, (_, index) => normal.getElement(index, [])),
        uvs: Array.from({ length: uv.getCount() }, (_, index) => uv.getElement(index, [])),
        indices: Array.from(indices.getArray()),
        ex: direction(world, [ 1, 0, 0 ]), ey: direction(world, [ 0, 1, 0 ]), ez: direction(world, [ 0, 0, 1 ]),
        origin: apply(world, [ 0, 0, 0 ]),
    }
}
function rowInfo(doc)
{
    const pattern = new RegExp(config.letters.oldNodePattern)
    const parent = doc.getRoot().listNodes().find((node) => node.getName() === config.letters.parent)
    const letters = parent.listChildren().filter((node) => pattern.test(node.getName())).map(letterInfo)
    const { ex, ey, ez } = letters[0]
    for(const letter of letters)
    {
        letter.along = letter.points.map((point) => dot(point, ex))
        letter.left = Math.min(...letter.along)
        letter.right = Math.max(...letter.along)
        letter.bottom = Math.min(...letter.points.map((point) => point[1]))
        letter.top = Math.max(...letter.points.map((point) => point[1]))
        letter.across = letter.points.map((point) => dot(point, ez))
    }
    letters.sort((a, b) => a.origin[0] - b.origin[0])
    return {
        parent, letters, ex, ey, ez,
        start: Math.min(...letters.map((letter) => letter.left)),
        end: Math.max(...letters.map((letter) => letter.right)),
        baseline: Math.max(...letters.map((letter) => letter.bottom)),
        capTop: Math.min(...letters.map((letter) => letter.top)),
        front: Math.max(...letters.flatMap((letter) => letter.across)),
        back: Math.min(...letters.flatMap((letter) => letter.across)),
    }
}

const lettersData = JSON.parse(fs.readFileSync(fromRepository(config.letters.meshes), 'utf8'))
const expectedText = config.letters.text
const expectedLetters = [ ...expectedText ].filter((char) => char !== ' ')

for(const file of files.filter((entry) => entry.group.replaceLetters))
{
    section(`8. Letters in ${file.name}`)
    const compressed = file.name.includes('compressed')
    const tolerance = compressed ? 5e-4 : 2e-5      // Draco stores positions on a 12 bit grid
    const old = rowInfo(file.sourceDoc)
    const row = rowInfo(file.outputDoc)
    const letters = row.letters

    check(letters.length === expectedLetters.length, `${letters.length} letter nodes under "${config.letters.parent}" (expected ${expectedLetters.length})`)

    // Which glyph is each mesh? Match the geometry against the meshes made by make_letters.py.
    const identified = letters.map((letter) =>
    {
        const width = letter.max[0] - letter.min[0]
        const height = letter.max[1] - letter.min[1]
        let best = null
        for(const [ char, glyph ] of Object.entries(lettersData.glyphs))
        {
            const [ x0, y0, x1, y1 ] = glyph.bounds
            const unit = height / (y1 - y0)
            if(Math.abs(width / unit - (x1 - x0)) > 2 || letter.indices.length / 3 !== glyph.triangleCount)
                continue
            // every vertex of the mesh must sit on a vertex of the glyph (compared in the x, y plane)
            let worst = 0
            for(const point of letter.local)
            {
                const gx = point[0] / unit + (x0 + x1) / 2
                const gy = point[1] / unit + (y0 + y1) / 2
                let nearest = Infinity
                for(let index = 0; index < glyph.positions.length; index += 3)
                    nearest = Math.min(nearest, Math.hypot(glyph.positions[index] - gx, glyph.positions[index + 1] - gy))
                worst = Math.max(worst, nearest * unit)
            }
            if(!best || worst < best.worst)
                best = { char, worst, unit }
        }
        return best
    })
    const worstMatch = Math.max(...identified.map((entry) => (entry ? entry.worst : Infinity)))
    const reading = identified.map((entry) => (entry ? entry.char : '?')).join('')
    check(reading === expectedLetters.join('') && worstMatch < tolerance, `sorted by ascending world X the meshes are the glyphs "${reading}" (expected "${expectedLetters.join('')}"), worst vertex distance to the glyph outline ${worstMatch.toExponential(2)}`)

    const gaps = letters.slice(1).map((letter, index) => letter.left - letters[index].right)
    const widest = gaps.indexOf(Math.max(...gaps))
    const spaceAfter = expectedText.indexOf(' ') - 1
    check(expectedText.includes(' ') ? widest === spaceAfter : true, `the widest gap (${round(gaps[widest])}) is after letter ${widest + 1} ("${reading.slice(0, widest + 1)} ${reading.slice(widest + 1)}"), the other gaps are ${round(Math.min(...gaps))} to ${round(Math.max(...gaps.filter((_, index) => index !== widest)))}`)
    check(gaps.every((gap) => gap > 0), 'neighbouring letters do not overlap')

    const numbers = letters.map((letter) => Number(letter.node.getName().split('.').pop()))
    check(numbers.every((number, index) => number === config.letters.firstNumber + index) && letters.every((letter) => letter.node.getName().startsWith(config.letters.nodePrefix)), `names run ${letters[0].node.getName()} to ${letters[letters.length - 1].node.getName()} in reading order`)

    // Same line, same span, same ground contact as the originals
    check(Math.abs(row.start - old.start) < tolerance * 2 && Math.abs(row.end - old.end) < tolerance * 2, `outer edges along the reading direction: old ${round(old.start, 5)} to ${round(old.end, 5)}, new ${round(row.start, 5)} to ${round(row.end, 5)} (span ${round(old.end - old.start, 5)} and ${round(row.end - row.start, 5)})`)
    check(close(row.ex, old.ex, 1e-9) && close(row.ey, old.ey, 1e-9) && close(row.ez, old.ez, 1e-9), `same local frame as the originals: reading direction +X = (${row.ex.map((value) => round(value, 5))}), up +Y = (${row.ey.map((value) => round(value, 5))}), front +Z = (${row.ez.map((value) => round(value, 5))}) in world space`)
    check(letters.every((letter) => close(letter.node.getRotation(), old.letters[0].node.getRotation(), 0) && close(letter.node.getScale(), [ 1, 1, 1 ], 0)), 'every letter has exactly the rotation of the originals and no scale')
    // The line: where the node origins sit across the row (front to back). Node origins are exact in both files,
    // mesh extents in the compressed file are only as exact as the 12 bit grid.
    const oldLine = old.letters.map((letter) => dot(letter.origin, old.ez))
    const newLine = letters.map((letter) => dot(letter.origin, row.ez))
    const oldMiddle = (old.front + old.back) / 2
    const newMiddle = (row.front + row.back) / 2
    check(Math.max(...oldLine) - Math.min(...oldLine) < 1e-5 && newLine.every((value) => Math.abs(value - mean(oldLine)) < 1e-5) && Math.abs(oldMiddle - newMiddle) < tolerance,
        `all letter origins are on the line of the originals (old origins at ${round(mean(oldLine), 5)} across the row, new origins ${round(Math.min(...newLine), 5)} to ${round(Math.max(...newLine), 5)}; mesh depth centre old ${round(oldMiddle, 5)}, new ${round(newMiddle, 5)})`)
    const flat = letters.filter((letter, index) => lettersData.glyphs[identified[index]?.char]?.bounds[1] === 0)
    check(flat.length > 0 && flat.every((letter) => Math.abs(letter.bottom - old.baseline) < tolerance), `baseline (ground contact of flat-bottomed letters): old world Y ${round(old.baseline, 5)}, new ${flat.map((letter) => round(letter.bottom, 5)).join(', ')} (${flat.length} letter with a flat bottom in this font)`)
    info(`lowest point of each new letter (world Y): ${letters.map((letter, index) => `${identified[index]?.char} ${round(letter.bottom, 4)}`).join(', ')}; old letters: ${old.letters.map((letter) => round(letter.bottom, 4)).join(', ')}`)

    // Proportions
    const oldDepth = old.front - old.back
    const oldCap = old.capTop - old.baseline
    const newDepth = row.front - row.back
    const newCap = lettersData.font.capHeight * identified[0].unit
    check(Math.abs(newDepth / newCap - oldDepth / oldCap) < 2e-3, `depth to cap height ratio: old ${round(oldDepth, 4)} / ${round(oldCap, 4)} = ${round(oldDepth / oldCap, 4)}, new ${round(newDepth, 4)} / ${round(newCap, 4)} = ${round(newDepth / newCap, 4)}`)
    info(`uniform scale: one font unit = ${identified[0].unit.toFixed(8)} model units for every letter (spread ${(Math.max(...identified.map((entry) => entry.unit)) - Math.min(...identified.map((entry) => entry.unit))).toExponential(1)}), cap height ${round(newCap, 4)} = ${round(newCap / oldCap, 4)} x the old cap height`)

    // Mesh conventions
    const oldUv = old.letters[0].uvs[0]
    const meshProblems = []
    letters.forEach((letter, index) =>
    {
        const name = letter.node.getName()
        const mesh = letter.node.getMesh()
        if(mesh.listPrimitives().length !== 1 || letter.primitive.getMode() !== 4)
            meshProblems.push(`${name} primitive layout`)
        if(letter.primitive.listSemantics().join() !== 'POSITION,NORMAL,TEXCOORD_0')
            meshProblems.push(`${name} attributes ${letter.primitive.listSemantics()}`)
        if(letter.primitive.getMaterial()?.getName() !== old.letters[0].primitive.getMaterial().getName())
            meshProblems.push(`${name} material`)
        if(JSON.stringify(letter.node.getExtras()) !== JSON.stringify(old.letters[0].node.getExtras()))
            meshProblems.push(`${name} extras`)
        if(letter.uvs.some((uv) => uv[0] !== oldUv[0] || uv[1] !== oldUv[1]))
            meshProblems.push(`${name} UV`)
        // origin at the centre of the bounds
        if([ 0, 1, 2 ].some((axis) => Math.abs(letter.min[axis] + letter.max[axis]) > tolerance * 2))
            meshProblems.push(`${name} origin is not the bounds centre`)
        // no bevel: every vertex on the front or the back plane, every normal a cap normal or a wall normal
        const half = (letter.max[2] - letter.min[2]) / 2
        if(letter.local.some((point) => Math.abs(Math.abs(point[2]) - half) > tolerance))
            meshProblems.push(`${name} has vertices between the cap planes`)
        const slack = compressed ? 0.06 : 1e-6     // 6 bit normals in the compressed file
        if(letter.normals.some((normal) => Math.abs(normal[2]) > slack && Math.abs(Math.abs(normal[2]) - 1) > slack))
            meshProblems.push(`${name} has a normal that is neither cap nor wall`)
        // winding agrees with the normals
        for(let triangle = 0; triangle < letter.indices.length; triangle += 3)
        {
            const [ a, b, c ] = [ 0, 1, 2 ].map((corner) => letter.local[letter.indices[triangle + corner]])
            const u = [ b[0] - a[0], b[1] - a[1], b[2] - a[2] ]
            const v = [ c[0] - a[0], c[1] - a[1], c[2] - a[2] ]
            const geometric = [ u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0] ]
            if([ 0, 1, 2 ].some((corner) => dot(geometric, letter.normals[letter.indices[triangle + corner]]) <= 0))
            {
                meshProblems.push(`${name} has a triangle winding against its normals`)
                break
            }
        }
    })
    check(meshProblems.length === 0, `every letter: one TRIANGLES primitive, POSITION NORMAL TEXCOORD_0, material "${old.letters[0].primitive.getMaterial().getName()}", extras ${JSON.stringify(old.letters[0].node.getExtras())}, UV (${oldUv.join(', ')}) on every vertex as in the originals, origin at the bounds centre, no bevel, winding matches normals`, meshProblems.slice(0, 4).join('; '))
    info(`vertices and triangles: ${letters.map((letter, index) => `${identified[index]?.char} ${letter.local.length}/${letter.indices.length / 3}`).join(', ')}; total ${letters.reduce((sum, letter) => sum + letter.local.length, 0)} vertices, ${letters.reduce((sum, letter) => sum + letter.indices.length / 3, 0)} triangles (old letters: ${old.letters.reduce((sum, letter) => sum + letter.local.length, 0)} vertices, ${old.letters.reduce((sum, letter) => sum + letter.indices.length / 3, 0)} triangles)`)

    // Colliders, read the way sources/Game/Objects.js reads them
    const colliderProblems = []
    const boxes = letters.map((letter, index) =>
    {
        const name = letter.node.getName()
        const children = letter.node.listChildren()
        if(children.length !== 1)
        {
            colliderProblems.push(`${name} has ${children.length} children`)
            return null
        }
        const child = children[0]
        if(!/^cuboid\.\d{3}$/.test(child.getName()) || child.getMesh() || child.listChildren().length || !close(child.getRotation(), [ 0, 0, 0, 1 ], 0) || child.getScale().some((value) => !(value > 0)))
            colliderProblems.push(`${name} child ${child.getName()} breaks the convention`)
        const scale = child.getScale()
        const offset = child.getTranslation()
        const bodyY = letter.node.getTranslation()[1] + row.parent.getTranslation()[1]
        const centreAlong = dot(letter.origin, row.ex) + offset[0]
        return {
            name: child.getName(), scale, offset,
            left: centreAlong - scale[0] / 2, right: centreAlong + scale[0] / 2,
            bottom: bodyY + offset[1] - scale[1] / 2, top: bodyY + offset[1] + scale[1] / 2,
            widthRatio: scale[0] / (letter.max[0] - letter.min[0]),
            heightRatio: scale[1] / newCap,
            depthRatio: scale[2] / (letter.max[2] - letter.min[2]),
        }
    })
    const oldBoxes = old.letters.map((letter) =>
    {
        const child = letter.node.listChildren()[0]
        const scale = child.getScale()
        const bodyY = letter.node.getTranslation()[1] + old.parent.getTranslation()[1]
        return { bottom: bodyY + child.getTranslation()[1] - scale[1] / 2, widthRatio: scale[0] / (letter.max[0] - letter.min[0]), heightRatio: scale[1] / oldCap, depthRatio: scale[2] / oldDepth }
    })
    if(boxes.every((box) => box))
    {
        check(colliderProblems.length === 0, 'every letter has exactly one child named cuboid.NNN with no mesh, no children, no rotation and a positive scale (the full box size)', colliderProblems.slice(0, 3).join('; '))
        check(boxes.slice(1).every((box, index) => box.left > boxes[index].right), `collider boxes of neighbours do not overlap (smallest gap ${round(Math.min(...boxes.slice(1).map((box, index) => box.left - boxes[index].right)))})`)
        const bottoms = boxes.map((box) => box.bottom)
        const oldBottom = oldBoxes.filter((box, index) => Math.abs(old.letters[index].bottom - old.baseline) < 1e-4).map((box) => box.bottom)
        check(Math.max(...bottoms) - Math.min(...bottoms) < 1e-5 && Math.abs(bottoms[0] - mean(oldBottom)) < 1e-3, `collider bottoms: all new ones at world Y ${round(bottoms[0], 5)}, old flat letters at ${round(mean(oldBottom), 5)} (difference ${round(bottoms[0] - mean(oldBottom), 5)})`)
        check(Math.abs(mean(boxes.map((box) => box.heightRatio)) - mean(oldBoxes.map((box) => box.heightRatio))) < 1e-3 && Math.abs(mean(boxes.map((box) => box.depthRatio)) - mean(oldBoxes.map((box) => box.depthRatio))) < 2e-3 && Math.abs(mean(boxes.map((box) => box.widthRatio)) - mean(oldBoxes.map((box) => box.widthRatio))) < 2e-3,
            `collider proportions follow the originals: width / ink width ${round(mean(boxes.map((box) => box.widthRatio)))} (old mean ${round(mean(oldBoxes.map((box) => box.widthRatio)))}, old range ${round(Math.min(...oldBoxes.map((box) => box.widthRatio)))} to ${round(Math.max(...oldBoxes.map((box) => box.widthRatio)))}), height / cap height ${round(mean(boxes.map((box) => box.heightRatio)))} (old ${round(mean(oldBoxes.map((box) => box.heightRatio)))}), depth / mesh depth ${round(mean(boxes.map((box) => box.depthRatio)))} (old ${round(mean(oldBoxes.map((box) => box.depthRatio)))})`)
        info(`colliders: ${boxes.map((box, index) => `${identified[index]?.char} ${box.name} ${box.scale.map((value) => round(value, 3)).join('x')}${box.offset.some((value) => value !== 0) ? ` offset y ${round(box.offset[1], 5)}` : ''}`).join(' | ')}`)
    }
    else
        fail(`collider children: ${colliderProblems.join('; ')}`)

    // Names as three.js and the game code see them
    const allNames = file.outputDoc.getRoot().listNodes().map((node) => sanitize(node.getName()))
    const countOf = (name) => allNames.filter((other) => other === name).length
    const nameProblems = []
    for(const letter of letters)
    {
        const clean = sanitize(letter.node.getName())
        const child = sanitize(letter.node.listChildren()[0]?.getName() ?? '')
        if(countOf(clean) !== 1 || countOf(child) !== 1)
            nameProblems.push(`${clean} or ${child} is not unique`)
        if(!/physical/i.test(clean) || !/dynamic/i.test(clean) || !/^cuboid/i.test(child))
            nameProblems.push(`${clean} would not become a dynamic body with a cuboid collider`)
        const reference = clean.replaceAll(/physical|fixed|dynamic|kinematicPositionBased/gi, '').match(/^ref(?:erence)?([^0-9]+)([0-9]+)?$/)
        if(!reference || reference[1].charAt(0).toLowerCase() + reference[1].slice(1) !== 'letters')
            nameProblems.push(`${clean} would not land in the reference list "letters"`)
    }
    check(nameProblems.length === 0, 'names: unique after the three.js clean-up, each letter matches /physical/ and /dynamic/, its child matches /^cuboid/, and the cleaned name falls into the reference list "letters"', nameProblems.slice(0, 3).join('; '))
    check(!file.outputDoc.getRoot().listNodes().some((node) => old.letters.some((letter) => letter.node.listChildren()[0].getName() === node.getName()) && !letters.some((letter) => letter.node.listChildren()[0] === node)), 'no old collider node is left outside the new letters')
}

// Compressed letters against uncompressed letters
{
    const pair = files.filter((entry) => entry.group.replaceLetters)
    if(pair.length === 2)
    {
        section('8b. Letters: compressed file against uncompressed file')
        const plain = rowInfo(pair[0].outputDoc).letters
        const packed = rowInfo(pair[1].outputDoc).letters
        let worst = 0
        let worstNormal = 0
        let counts = true
        plain.forEach((letter, index) =>
        {
            const twin = packed[index]
            counts = counts && letter.local.length === twin.local.length && letter.indices.length === twin.indices.length
            twin.local.forEach((point, vertex) =>
            {
                let nearest = Infinity
                let nearestIndex = -1
                letter.local.forEach((other, otherIndex) =>
                {
                    const distance = Math.hypot(point[0] - other[0], point[1] - other[1], point[2] - other[2]) + (dot(twin.normals[vertex], letter.normals[otherIndex]) < 0.9 ? 1 : 0)
                    if(distance < nearest)
                    {
                        nearest = distance
                        nearestIndex = otherIndex
                    }
                })
                worst = Math.max(worst, nearest)
                worstNormal = Math.max(worstNormal, Math.acos(Math.min(1, dot(twin.normals[vertex], letter.normals[nearestIndex]) / Math.hypot(...twin.normals[vertex]))) * 180 / Math.PI)
            })
        })
        check(counts && worst < 3e-4 && worstNormal < 3, `same vertex and triangle counts; every decoded Draco vertex lies within ${worst.toExponential(2)} model units of a vertex of the uncompressed letter with the same normal (largest normal deviation ${round(worstNormal, 2)} degrees, 12 bit positions and 6 bit normals)`)
    }
}

/**
 * 9. Images
 */
const KTX2_IDENTIFIER = Buffer.from([ 0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A ])
async function sizeOf(image, data)
{
    if(image.mimeType === 'image/ktx2')
        return data.subarray(0, 12).equals(KTX2_IDENTIFIER) ? [ data.readUInt32LE(20), data.readUInt32LE(24) ] : [ 0, 0 ]
    const metadata = await sharp(data).metadata()
    return [ metadata.width, metadata.height ]
}
async function colourStats(data)
{
    const { data: pixels, info: meta } = await sharp(data).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const histogram = new Map()
    let opaque = 0
    for(let offset = 0; offset < pixels.length; offset += 4)
    {
        if(pixels[offset + 3] !== 255)
            continue
        opaque++
        const key = (pixels[offset] << 16) | (pixels[offset + 1] << 8) | pixels[offset + 2]
        histogram.set(key, (histogram.get(key) || 0) + 1)
    }
    const top = [ ...histogram.entries() ].sort((a, b) => b[1] - a[1] || a[0] - b[0])
    const hex = (key) => `#${key.toString(16).padStart(6, '0')}`
    const centre = (Math.floor(meta.height / 2) * meta.width + Math.floor(meta.width / 2)) * 4
    return {
        opaque: opaque === pixels.length / 4,
        common: hex(top[0][0]),
        second: top[1] ? hex(top[1][0]) : null,
        share: top[0][1] / (pixels.length / 4),
        whiteShare: (histogram.get(0xffffff) || 0) / (pixels.length / 4),
        centre: hex((pixels[centre] << 16) | (pixels[centre + 1] << 8) | pixels[centre + 2]),
    }
}
const pngColours = new Map()
for(const file of files.filter((entry) => entry.group.neutralImages?.length))
{
    for(const image of file.sourceRaw.json.images)
    {
        if(image.mimeType === 'image/png' && !pngColours.has(image.name))
            pngColours.set(image.name, (await colourStats(file.sourceRaw.views[image.bufferView])).common)
    }
}
for(const file of files.filter((entry) => entry.group.neutralImages?.length))
{
    section(`9. Images in ${file.name}`)
    const before = file.sourceRaw
    const after = file.outputRaw
    const rows = []
    for(const [ index, image ] of after.json.images.entries())
    {
        const data = after.views[image.bufferView]
        const size = await sizeOf(image, data)
        rows.push(`${image.name} ${image.mimeType.split('/')[1]} ${size.join('x')} ${data.length} B`)
    }
    info(`all ${after.json.images.length} embedded images: ${rows.join(' | ')}`)

    for(const name of file.group.neutralImages)
    {
        const beforeIndex = before.json.images.findIndex((image) => image.name === name)
        const afterIndex = after.json.images.findIndex((image) => image.name === name)
        const beforeImage = before.json.images[beforeIndex]
        const afterImage = after.json.images[afterIndex]
        const beforeSize = await sizeOf(beforeImage, before.views[beforeImage.bufferView])
        const afterSize = await sizeOf(afterImage, after.views[afterImage.bufferView])
        const stats = await colourStats(after.views[afterImage.bufferView])
        const textureOf = (json, index) => json.textures.map((texture, textureIndex) => ({ textureIndex, sampler: json.samplers[texture.sampler], source: texture.source ?? Object.values(texture.extensions || {})[0]?.source, plain: texture.source !== undefined })).filter((texture) => texture.source === index)
        const beforeTextures = textureOf(before.json, beforeIndex)
        const afterTextures = textureOf(after.json, afterIndex)
        const materialsOf = (json, textures) => json.materials.filter((material) => SLOTS.materials(material).some((slot) => textures.some((texture) => texture.textureIndex === slot.holder[slot.key]))).map((material) => material.name)
        const sameSlot = beforeIndex === afterIndex && beforeTextures.length === afterTextures.length && beforeTextures.every((texture, index) => texture.textureIndex === afterTextures[index].textureIndex && JSON.stringify(texture.sampler) === JSON.stringify(afterTextures[index].sampler))
        const sameMaterials = materialsOf(before.json, beforeTextures).join() === materialsOf(after.json, afterTextures).join()
        check(
            afterImage.mimeType === 'image/png' && afterSize.join() === beforeSize.join() && stats.opaque && stats.common === pngColours.get(name) && stats.centre === '#ffffff' && stats.second === '#ffffff' && sameSlot && sameMaterials && afterTextures.every((texture) => texture.plain),
            `${name}: PNG ${afterSize.join('x')} (was ${beforeImage.mimeType.split('/')[1]} ${beforeSize.join('x')}), fully opaque, fill ${stats.common} on ${round(stats.share * 100, 1)} % of the pixels (most common opaque colour of the original PNG: ${pngColours.get(name)}), white star ${round(stats.whiteShare * 100, 1)} % with a white centre pixel, same image index ${afterIndex}, same texture ${afterTextures.map((texture) => texture.textureIndex).join()} and sampler, still used by material ${materialsOf(after.json, afterTextures).join()}`,
            JSON.stringify({ stats, beforeSize, afterSize, sameSlot, sameMaterials })
        )
    }
    const brand = after.json.materials.find((material) => material.name === 'circuitBrand')
    const brandTexture = brand ? SLOTS.materials(brand).map((slot) => after.json.textures[slot.holder[slot.key]])[0] : null
    check(!!brand && !!brandTexture && after.json.images[brandTexture.source]?.name === 'circuitBrand', 'the material named circuitBrand still exists and its base colour texture is the image circuitBrand')
    info(`materials now (${after.json.materials.length}): ${after.json.materials.map((material) => material.name).join(', ')}`)
    info(`materials dropped: ${before.json.materials.filter((material) => !after.json.materials.some((other) => other.name === material.name)).map((material) => material.name).join(', ') || 'none'}`)
    const basisu = after.json.textures.filter((texture) => texture.extensions?.KHR_texture_basisu).length
    info(`textures: ${after.json.textures.length} (${basisu} through KHR_texture_basisu, ${after.json.textures.length - basisu} plain)`)
}

/**
 * 10. Respawns
 */
for(const file of files.filter((entry) => entry.groupName === 'respawns'))
{
    section(`10. Respawn nodes in ${file.name}`)
    const before = file.sourceRaw.json.nodes
    const after = file.outputRaw.json.nodes
    const removed = file.group.removeNodes
    info(`before (${before.length}): ${before.map((node) => node.name).join(', ')}`)
    info(`after (${after.length}): ${after.map((node) => node.name).join(', ')}`)
    const expected = before.filter((node) => !removed.includes(node.name))
    check(after.length === expected.length && expected.every((node, index) => JSON.stringify({ name: node.name, translation: node.translation, rotation: node.rotation, scale: node.scale }) === JSON.stringify({ name: after[index].name, translation: after[index].translation, rotation: after[index].rotation, scale: after[index].scale })), `removed exactly [${removed.join(', ')}], the other ${expected.length} nodes keep name, order, translation and rotation`)
    check(file.outputRaw.json.scenes[0].nodes.length === after.length && !file.outputRaw.json.buffers, 'every node is a scene child and the file still has no binary chunk')
}

/**
 * 11. Khronos glTF Validator (only when the package is installed, it comes with the gltf-transform CLI)
 */
section('11. Khronos glTF Validator')
let validator = null
try
{
    validator = createRequire(import.meta.url)('gltf-validator')
}
catch(error)
{
    info('the package gltf-validator is not installed, skipped')
}
if(validator)
{
    const validate = async (bytes, uri) =>
    {
        const report = await validator.validateBytes(new Uint8Array(bytes), { uri, format: 'glb', maxIssues: 0, writeTimestamp: false })
        const codes = {}
        for(const message of report.issues.messages)
        {
            const key = `${[ 'error', 'warning', 'info', 'hint' ][message.severity]} ${message.code}`
            codes[key] = (codes[key] || 0) + 1
        }
        return { report, codes }
    }
    for(const file of files)
    {
        const before = await validate(file.sourceBytes, file.name)
        const after = await validate(file.outputBytes, file.name)
        const fresh = Object.keys(after.codes).filter((code) => !(code in before.codes))
        const list = (codes) => Object.entries(codes).map(([ code, count ]) => `${count} x ${code}`).join(', ') || 'no issues'
        check(after.report.issues.numErrors === 0 && fresh.length === 0, `${file.name}: validator ${after.report.validatorVersion} reports 0 errors and no kind of issue that the pristine file does not have. Now: ${list(after.codes)}. Pristine: ${list(before.codes)}`, `new kinds: ${fresh.join(', ')}`)
    }
}

console.log(`\n${passes} passed, ${failures} failed`)
process.exit(failures ? 1 : 0)
