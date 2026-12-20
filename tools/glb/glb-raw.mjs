// Raw GLB helpers: read and write the JSON and binary chunks directly, remove what is no longer referenced.
//
// Nothing here decodes or re-encodes geometry or images. A bufferView that survives is copied byte for byte,
// which is what keeps untouched Draco meshes and KTX2 images identical to the source file.
import fs from 'node:fs'

const GLB_MAGIC = 0x46546C67
const CHUNK_JSON = 0x4E4F534A
const CHUNK_BIN = 0x004E4942

// Index arrays that are compacted and re-numbered. Scenes are the roots and are never removed.
export const KINDS = [ 'nodes', 'meshes', 'materials', 'textures', 'images', 'samplers', 'accessors', 'bufferViews' ]

// Extensions whose index references are known to the slot table below (or that hold no references at all)
const SUPPORTED_EXTENSIONS = new Set([
    'KHR_draco_mesh_compression',
    'KHR_texture_basisu',
    'KHR_materials_emissive_strength',
    'KHR_materials_unlit',
    'KHR_mesh_quantization',
    'KHR_texture_transform',
])

/**
 * Container
 */
export function readGlb(file)
{
    const data = fs.readFileSync(file)
    if(data.length < 20 || data.readUInt32LE(0) !== GLB_MAGIC || data.readUInt32LE(4) !== 2)
        throw new Error(`${file} is not a GLB version 2 file`)

    const total = data.readUInt32LE(8)
    let offset = 12
    let json = null
    let bin = Buffer.alloc(0)

    while(offset < total)
    {
        const length = data.readUInt32LE(offset)
        const type = data.readUInt32LE(offset + 4)
        const body = data.subarray(offset + 8, offset + 8 + length)

        if(type === CHUNK_JSON)
            json = JSON.parse(body.toString('utf8'))
        else if(type === CHUNK_BIN)
            bin = body

        offset += 8 + length
    }

    if(!json)
        throw new Error(`${file} has no JSON chunk`)
    if((json.buffers || []).length > 1 || (json.buffers || []).some((buffer) => buffer.uri))
        throw new Error(`${file} uses external or multiple buffers, only a single embedded buffer is supported`)
    if(json.skins || json.animations)
        throw new Error(`${file} has skins or animations, their references are not handled by this tool`)
    for(const name of json.extensionsUsed || [])
    {
        if(!SUPPORTED_EXTENSIONS.has(name))
            throw new Error(`${file} uses the extension ${name}, its references are not handled by this tool`)
    }

    // One Buffer per bufferView, plus the offset it had in the file (used to keep the physical order on write)
    const views = (json.bufferViews || []).map((view) =>
    {
        if((view.buffer || 0) !== 0)
            throw new Error(`${file} has a bufferView on buffer ${view.buffer}`)
        const start = view.byteOffset || 0
        if(start + view.byteLength > bin.length)
            throw new Error(`${file} has a bufferView that runs past the end of the binary chunk`)
        return Buffer.from(bin.subarray(start, start + view.byteLength))
    })
    const order = (json.bufferViews || []).map((view) => view.byteOffset || 0)

    return { file, json, views, order, byteLength: data.length }
}

export function writeGlb(file, gltf)
{
    const { json, views, order } = gltf

    // Lay the bufferViews out again: old ones in their old physical order, new ones after them, each on a 4 byte boundary
    const sequence = views.map((_, index) => index).sort((a, b) => (order[a] - order[b]) || (a - b))
    const parts = []
    let length = 0
    for(const index of sequence)
    {
        const padding = (4 - (length % 4)) % 4
        if(padding)
        {
            parts.push(Buffer.alloc(padding))
            length += padding
        }
        json.bufferViews[index].buffer = 0
        json.bufferViews[index].byteOffset = length
        json.bufferViews[index].byteLength = views[index].length
        parts.push(views[index])
        length += views[index].length
    }

    if(views.length)
        json.buffers = [ { byteLength: length } ]
    else
        delete json.buffers

    const pad = (buffer, fill) =>
    {
        const padding = (4 - (buffer.length % 4)) % 4
        return padding ? Buffer.concat([ buffer, Buffer.alloc(padding, fill) ]) : buffer
    }
    const jsonChunk = pad(Buffer.from(JSON.stringify(json), 'utf8'), 0x20)
    const binChunk = views.length ? pad(Buffer.concat(parts), 0x00) : null

    const header = Buffer.alloc(12)
    const total = 12 + 8 + jsonChunk.length + (binChunk ? 8 + binChunk.length : 0)
    header.writeUInt32LE(GLB_MAGIC, 0)
    header.writeUInt32LE(2, 4)
    header.writeUInt32LE(total, 8)

    const chunkHeader = (length_, type) =>
    {
        const buffer = Buffer.alloc(8)
        buffer.writeUInt32LE(length_, 0)
        buffer.writeUInt32LE(type, 4)
        return buffer
    }

    const pieces = [ header, chunkHeader(jsonChunk.length, CHUNK_JSON), jsonChunk ]
    if(binChunk)
        pieces.push(chunkHeader(binChunk.length, CHUNK_BIN), binChunk)

    fs.writeFileSync(file, Buffer.concat(pieces))
    return total
}

/**
 * References: every place where one element points to another by index.
 * A slot is { holder, key, kind }: holder[key] is an index into json[kind].
 */
const one = (holder, key, kind) => (holder && Number.isInteger(holder[key]) ? [ { holder, key, kind } ] : [])
const each = (holder, kind) => (holder ? Object.keys(holder).map((key) => ({ holder, key, kind })) : [])

function textureSlots(value, slots = [])
{
    // A texture reference is an object with an integer "index", stored under a key that ends with "Texture"
    if(Array.isArray(value))
    {
        for(const item of value)
            textureSlots(item, slots)
    }
    else if(value && typeof value === 'object')
    {
        for(const [ key, child ] of Object.entries(value))
        {
            if(key === 'extras')
                continue
            if(/Texture$/.test(key) && child && Number.isInteger(child.index))
                slots.push({ holder: child, key: 'index', kind: 'textures' })
            textureSlots(child, slots)
        }
    }
    return slots
}

export const SLOTS = {
    nodes: (node) =>
    {
        if(node.skin !== undefined)
            throw new Error(`node ${node.name} has a skin, not handled by this tool`)
        return [ ...each(node.children, 'nodes'), ...one(node, 'mesh', 'meshes') ]
    },
    meshes: (mesh) => mesh.primitives.flatMap((primitive) => [
        ...each(primitive.attributes, 'accessors'),
        ...one(primitive, 'indices', 'accessors'),
        ...one(primitive, 'material', 'materials'),
        ...(primitive.targets || []).flatMap((target) => each(target, 'accessors')),
        ...one(primitive.extensions?.KHR_draco_mesh_compression, 'bufferView', 'bufferViews'),
    ]),
    materials: (material) => textureSlots(material),
    textures: (texture) => [
        ...one(texture, 'source', 'images'),
        ...one(texture, 'sampler', 'samplers'),
        ...Object.values(texture.extensions || {}).flatMap((extension) => one(extension, 'source', 'images')),
    ],
    images: (image) =>
    {
        if(image.uri !== undefined)
            throw new Error(`image ${image.name} is stored outside the file, not handled by this tool`)
        return one(image, 'bufferView', 'bufferViews')
    },
    samplers: () => [],
    accessors: (accessor) => [
        ...one(accessor, 'bufferView', 'bufferViews'),
        ...one(accessor.sparse?.indices, 'bufferView', 'bufferViews'),
        ...one(accessor.sparse?.values, 'bufferView', 'bufferViews'),
    ],
    bufferViews: () => [],
}

function mark(json, marks, kind, index)
{
    if(marks[kind].has(index))
        return
    const item = (json[kind] || [])[index]
    if(!item)
        throw new Error(`broken reference: ${kind}[${index}] does not exist`)
    marks[kind].add(index)
    for(const slot of SLOTS[kind](item))
        mark(json, marks, slot.kind, slot.holder[slot.key])
}

// Everything that can be reached from the scenes
export function reachable(json)
{
    const marks = Object.fromEntries(KINDS.map((kind) => [ kind, new Set() ]))
    for(const scene of json.scenes || [])
    {
        for(const index of scene.nodes || [])
            mark(json, marks, 'nodes', index)
    }
    return marks
}

// Remember what the untouched file looked like, so that compact() only drops what the edits made unused
export function snapshot(json)
{
    return {
        marks: reachable(json),
        counts: Object.fromEntries(KINDS.map((kind) => [ kind, (json[kind] || []).length ])),
    }
}

/**
 * Drop every element that was reachable from the scenes before the edits and no longer is
 * (and every element added by the edits that ended up unused), then re-number all references.
 * Elements that were already unreachable in the untouched file are left alone.
 */
export function compact(gltf, before)
{
    const { json } = gltf
    const keep = reachable(json)

    const orphans = {}
    for(const kind of KINDS)
    {
        orphans[kind] = []
        for(let index = 0; index < before.counts[kind]; index++)
        {
            if(!before.marks[kind].has(index))
                orphans[kind].push(index)
        }
    }
    for(const kind of KINDS)
    {
        for(const index of orphans[kind])
            mark(json, keep, kind, index)
    }

    const remap = {}
    const dropped = {}
    for(const kind of KINDS)
    {
        const list = json[kind] || []
        remap[kind] = new Array(list.length).fill(-1)
        dropped[kind] = []
        let next = 0
        list.forEach((item, index) =>
        {
            if(keep[kind].has(index))
                remap[kind][index] = next++
            else
                dropped[kind].push({ index, name: item.name })
        })
    }

    for(const kind of KINDS)
    {
        (json[kind] || []).forEach((item, index) =>
        {
            if(remap[kind][index] < 0)
                return
            for(const slot of SLOTS[kind](item))
                slot.holder[slot.key] = remap[slot.kind][slot.holder[slot.key]]
        })
    }
    for(const scene of json.scenes || [])
    {
        if(scene.nodes)
            scene.nodes = scene.nodes.map((index) => remap.nodes[index])
    }

    for(const kind of KINDS)
    {
        if(!json[kind])
            continue
        json[kind] = json[kind].filter((_, index) => remap[kind][index] >= 0)
        if(json[kind].length === 0)
            delete json[kind]
    }
    gltf.views = gltf.views.filter((_, index) => remap.bufferViews[index] >= 0)
    gltf.order = gltf.order.filter((_, index) => remap.bufferViews[index] >= 0)

    // Extension lists: keep only the names that still appear somewhere in the file
    const present = new Set()
    const collect = (value) =>
    {
        if(Array.isArray(value))
            value.forEach((item) => collect(item))
        else if(value && typeof value === 'object')
        {
            for(const [ key, child ] of Object.entries(value))
            {
                if(key === 'extras')
                    continue
                if(key === 'extensions' && child && typeof child === 'object')
                    Object.keys(child).forEach((name) => present.add(name))
                collect(child)
            }
        }
    }
    collect(json)
    for(const key of [ 'extensionsUsed', 'extensionsRequired' ])
    {
        if(!json[key])
            continue
        // KHR_mesh_quantization is declared without ever appearing in an "extensions" object, so it is kept as listed
        json[key] = json[key].filter((name) => present.has(name) || name === 'KHR_mesh_quantization')
        if(json[key].length === 0)
            delete json[key]
    }

    return { dropped, orphans }
}

/**
 * Node helpers
 */
export function findNodes(json, name)
{
    const found = []
    ;(json.nodes || []).forEach((node, index) =>
    {
        if(node.name === name)
            found.push(index)
    })
    return found
}

export function subtree(json, index, list = [])
{
    list.push(index)
    for(const child of json.nodes[index].children || [])
        subtree(json, child, list)
    return list
}

// Unhook a node from its parent or from the scenes. compact() then removes it with everything below it.
export function detachNode(json, index)
{
    let detached = false
    for(const node of json.nodes)
    {
        if(node.children && node.children.includes(index))
        {
            node.children = node.children.filter((child) => child !== index)
            if(node.children.length === 0)
                delete node.children
            detached = true
        }
    }
    for(const scene of json.scenes || [])
    {
        if(scene.nodes && scene.nodes.includes(index))
        {
            scene.nodes = scene.nodes.filter((child) => child !== index)
            detached = true
        }
    }
    return detached
}

/**
 * Accessor data (plain, uncompressed accessors only)
 */
const COMPONENTS = {
    5120: { size: 1, read: 'readInt8' },
    5121: { size: 1, read: 'readUInt8' },
    5122: { size: 2, read: 'readInt16LE' },
    5123: { size: 2, read: 'readUInt16LE' },
    5125: { size: 4, read: 'readUInt32LE' },
    5126: { size: 4, read: 'readFloatLE' },
}
const TYPE_SIZES = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }

export function readAccessor(gltf, index)
{
    const accessor = gltf.json.accessors[index]
    if(accessor.bufferView === undefined)
        throw new Error(`accessor ${index} has no bufferView (compressed data), it cannot be read directly`)
    if(accessor.sparse)
        throw new Error(`accessor ${index} is sparse, not handled by this tool`)

    const view = gltf.json.bufferViews[accessor.bufferView]
    const data = gltf.views[accessor.bufferView]
    const component = COMPONENTS[accessor.componentType]
    const width = TYPE_SIZES[accessor.type]
    const stride = view.byteStride || component.size * width
    const start = accessor.byteOffset || 0
    const values = new Array(accessor.count * width)

    for(let item = 0; item < accessor.count; item++)
    {
        for(let part = 0; part < width; part++)
            values[item * width + part] = data[component.read](start + item * stride + part * component.size)
    }
    return values
}
