// Rebuild the world model files from the pristine originals.
//
//   node tools/glb/rebuild.mjs [--config tools/glb/config.json]
//
// Reads the four pristine GLB files from config.sourceDir, applies the edits listed in the config and writes
// the results to config.outputDir, with a report in rebuild-report.json. Nothing outside outputDir is written.
//
// Edits, all done on the raw GLB container (see glb-raw.mjs), so untouched meshes and images keep their bytes:
//   removeNodes      delete the named nodes with everything below them
//   replaceLetters   swap the old name letters for the meshes made by make_letters.py
//   neutralImages    swap the named embedded images for a flat colour with a white star
// Afterwards every mesh, material, texture, image, sampler, accessor and bufferView that the edits left
// without a user is dropped.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { dracoDecode, dracoEncode, dracoSettings, loadDraco } from './draco.mjs'
import { compact, detachNode, findNodes, KINDS, readAccessor, readGlb, SLOTS, snapshot, subtree, writeGlb } from './glb-raw.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repository = path.resolve(here, '..', '..')
const fromRepository = (target) => (path.isAbsolute(target) ? target : path.join(repository, target))

const SIZES = { POSITION: 3, NORMAL: 3, TEXCOORD_0: 2 }
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')
const round = (value, digits = 5) => Math.round(value * 10 ** digits) / 10 ** digits

/**
 * Small vector helpers
 */
const add = (a, b) => a.map((value, index) => value + b[index])
const sub = (a, b) => a.map((value, index) => value - b[index])
const mul = (a, factor) => a.map((value) => value * factor)
const dot = (a, b) => a.reduce((sum, value, index) => sum + value * b[index], 0)

function rotate(quaternion, vector)
{
    const [ x, y, z, w ] = quaternion
    const [ vx, vy, vz ] = vector
    const tx = 2 * (y * vz - z * vy)
    const ty = 2 * (z * vx - x * vz)
    const tz = 2 * (x * vy - y * vx)
    return [
        vx + w * tx + (y * tz - z * ty),
        vy + w * ty + (z * tx - x * tz),
        vz + w * tz + (x * ty - y * tx),
    ]
}

// New object with the key order of an existing one, so added elements look like their neighbours in the file
function shaped(template, values)
{
    const result = {}
    for(const key of Object.keys(template))
    {
        if(values[key] !== undefined)
            result[key] = values[key]
    }
    for(const key of Object.keys(values))
    {
        if(values[key] !== undefined && !(key in result))
            result[key] = values[key]
    }
    return result
}

const pad3 = (number) => String(number).padStart(3, '0')

/**
 * removeNodes
 */
function removeNodes(gltf, names, report)
{
    for(const name of names)
    {
        const found = findNodes(gltf.json, name)
        if(found.length !== 1)
            throw new Error(`${gltf.file}: expected exactly one node named "${name}", found ${found.length}`)

        const size = subtree(gltf.json, found[0]).length
        if(!detachNode(gltf.json, found[0]))
            throw new Error(`${gltf.file}: node "${name}" is not attached to anything`)
        report.removedNodes.push({ name, nodesRemoved: size })
    }
}

/**
 * replaceLetters, part 1: measure the old letters
 */
function measureOldLetters(gltf, settings, draco)
{
    const { json } = gltf
    const parents = findNodes(json, settings.parent)
    if(parents.length !== 1)
        throw new Error(`${gltf.file}: expected exactly one node named "${settings.parent}", found ${parents.length}`)

    const parentIndex = parents[0]
    const parent = json.nodes[parentIndex]
    const pattern = new RegExp(settings.oldNodePattern)
    const oldIndices = (parent.children || []).filter((index) => pattern.test(json.nodes[index].name))
    if(oldIndices.length === 0)
        throw new Error(`${gltf.file}: no child of "${settings.parent}" matches ${settings.oldNodePattern}`)
    if(json.nodes.some((node, index) => pattern.test(node.name) && !oldIndices.includes(index)))
        throw new Error(`${gltf.file}: a node outside "${settings.parent}" also matches ${settings.oldNodePattern}`)

    const isIdentity = (values, identity) => !values || values.every((value, index) => Math.abs(value - identity[index]) < 1e-6)
    if(!isIdentity(parent.rotation, [ 0, 0, 0, 1 ]) || !isIdentity(parent.scale, [ 1, 1, 1 ]))
        throw new Error(`${gltf.file}: "${settings.parent}" is rotated or scaled, the game adds only its translation`)

    const first = json.nodes[oldIndices[0]]
    const rotation = [ ...(first.rotation || [ 0, 0, 0, 1 ]) ]
    const origin = [ ...(first.translation || [ 0, 0, 0 ]) ]
    const ex = rotate(rotation, [ 1, 0, 0 ])
    const ey = rotate(rotation, [ 0, 1, 0 ])
    const ez = rotate(rotation, [ 0, 0, 1 ])
    if(Math.abs(ey[1] - 1) > 1e-6)
        throw new Error(`${gltf.file}: the letters are not upright (local +Y is ${ey})`)

    const letters = oldIndices.map((index) =>
    {
        const node = json.nodes[index]
        const fail = (message) => { throw new Error(`${gltf.file}: old letter "${node.name}" ${message}`) }

        if(!isIdentity(node.scale, [ 1, 1, 1 ]))
            fail('is scaled')
        if(!isIdentity(node.rotation || [ 0, 0, 0, 1 ], rotation))
            fail('has a different rotation than the others')

        const mesh = json.meshes[node.mesh]
        if(!mesh || mesh.primitives.length !== 1)
            fail('does not have exactly one primitive')
        const primitive = mesh.primitives[0]
        if(Object.keys(primitive.attributes).sort().join() !== 'NORMAL,POSITION,TEXCOORD_0' || (primitive.mode ?? 4) !== 4 || primitive.indices === undefined)
            fail('is not an indexed triangle mesh with POSITION, NORMAL and TEXCOORD_0')

        const children = node.children || []
        const collider = children.length === 1 ? json.nodes[children[0]] : null
        if(!collider || !collider.name.startsWith(settings.colliderPrefix) || collider.mesh !== undefined || collider.children || !collider.scale || !isIdentity(collider.rotation, [ 0, 0, 0, 1 ]))
            fail(`does not have exactly one plain "${settings.colliderPrefix}" child`)

        const bounds = json.accessors[primitive.attributes.POSITION]
        const relative = sub(node.translation || [ 0, 0, 0 ], origin)
        const s = dot(relative, ex)
        const h = dot(relative, ey)
        const p = dot(relative, ez)

        return {
            index, node, mesh, primitive, collider,
            name: node.name,
            vertices: bounds.count,
            triangles: json.accessors[primitive.indices].count / 3,
            s, h, p,
            left: s + bounds.min[0], right: s + bounds.max[0],
            bottom: h + bounds.min[1], top: h + bounds.max[1],
            back: p + bounds.min[2], front: p + bounds.max[2],
        }
    })

    // The line the letters stand on
    const offLine = Math.max(...letters.map((letter) => Math.abs(letter.p)))
    if(offLine > 1e-4)
        throw new Error(`${gltf.file}: the old letters are not on one line (off by ${offLine})`)

    const spanStart = Math.min(...letters.map((letter) => letter.left))
    const spanEnd = Math.max(...letters.map((letter) => letter.right))
    // Flat letters stand on the baseline and end at the cap height, round ones overshoot both
    const baseline = Math.max(...letters.map((letter) => letter.bottom))
    const capHeight = Math.min(...letters.map((letter) => letter.top)) - baseline
    const depth = letters[0].front - letters[0].back
    if(letters.some((letter) => Math.abs(letter.front - letter.back - depth) > 1e-4 || Math.abs(letter.front + letter.back) > 1e-4))
        throw new Error(`${gltf.file}: the old letters do not share one depth centred on the line`)

    // Colour: the palette material reads it from the UV, every vertex of every letter has the same one
    const compressed = !!letters[0].primitive.extensions?.KHR_draco_mesh_compression
    let uv = null
    for(const letter of letters)
    {
        const extension = letter.primitive.extensions?.KHR_draco_mesh_compression
        if(!!extension !== compressed)
            throw new Error(`${gltf.file}: some old letters are Draco compressed and some are not`)
        const values = extension
            ? dracoDecode(draco.decoder, gltf.views[extension.bufferView], extension.attributes, SIZES).attributes.TEXCOORD_0
            : readAccessor(gltf, letter.primitive.attributes.TEXCOORD_0)
        uv = uv || [ values[0], values[1] ]
        for(let index = 0; index < values.length; index += 2)
        {
            if(Math.abs(values[index] - uv[0]) > 1e-6 || Math.abs(values[index + 1] - uv[1]) > 1e-6)
                throw new Error(`${gltf.file}: old letter "${letter.name}" uses more than one UV, a single colour was expected`)
        }
    }

    const material = letters[0].primitive.material
    const extras = JSON.stringify(first.extras)
    if(letters.some((letter) => letter.primitive.material !== material || JSON.stringify(letter.node.extras) !== extras))
        throw new Error(`${gltf.file}: the old letters do not share one material and one set of extras`)

    // Collider proportions of the originals
    const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length
    const spread = (values) => Math.max(...values) - Math.min(...values)
    const widthRatios = letters.map((letter) => letter.collider.scale[0] / (letter.right - letter.left))
    const heightRatios = letters.map((letter) => letter.collider.scale[1] / capHeight)
    const depthRatios = letters.map((letter) => letter.collider.scale[2] / depth)
    if(spread(heightRatios) > 1e-3 || spread(depthRatios) > 1e-3)
        throw new Error(`${gltf.file}: the old colliders do not share one height and one depth`)

    const firstExtension = letters[0].primitive.extensions?.KHR_draco_mesh_compression
    const position = letters[0].primitive.attributes.POSITION
    const accessors = json.accessors
    const colliderTemplate = letters.map((letter) => letter.collider).sort((a, b) => Object.keys(b).length - Object.keys(a).length)[0]

    return {
        parentIndex, oldIndices, letters,
        origin, rotation, ex, ey, ez,
        spanStart, spanEnd, baseline, capHeight, depth,
        uv, material, extras: first.extras,
        compressed,
        draco: compressed ? dracoSettings(draco.decoder, gltf.views[firstExtension.bufferView], firstExtension.attributes) : null,
        colliderFactors: { width: mean(widthRatios), height: mean(heightRatios), depth: mean(depthRatios) },
        colliderNames: letters.map((letter) => letter.collider.name).sort(),
        templates: {
            node: first,
            collider: colliderTemplate,
            mesh: letters[0].mesh,
            primitive: letters[0].primitive,
            indicesFirst: letters[0].primitive.indices < position,
            accessors: {
                POSITION: accessors[position],
                NORMAL: accessors[letters[0].primitive.attributes.NORMAL],
                TEXCOORD_0: accessors[letters[0].primitive.attributes.TEXCOORD_0],
                indices: accessors[letters[0].primitive.indices],
            },
            views: compressed
                ? { draco: json.bufferViews[firstExtension.bufferView] }
                : { attribute: json.bufferViews[accessors[position].bufferView], index: json.bufferViews[accessors[letters[0].primitive.indices].bufferView] },
        },
    }
}

/**
 * replaceLetters, part 2: place the new letters on the line of the old ones
 */
function layoutLetters(gltf, measure, data, settings)
{
    const { json } = gltf
    const sequence = data.letters
    const glyphOf = (letter) => data.glyphs[letter.char]

    // Ink span of the whole text in font units, from the outer edge of the first letter to the outer edge of the last
    const inkStart = sequence[0].penX + glyphOf(sequence[0]).bounds[0]
    const inkEnd = sequence[sequence.length - 1].penX + glyphOf(sequence[sequence.length - 1]).bounds[2]
    const span = measure.spanEnd - measure.spanStart
    const spanFactor = settings.spanFactor ?? 1
    if(!(spanFactor > 0 && spanFactor <= 1))
        throw new Error('letters.spanFactor must be above 0 and at most 1')

    const unit = spanFactor * span / (inkEnd - inkStart)       // model units per font unit, the same for x and y
    const margin = (1 - spanFactor) * span / 2
    const capHeight = data.font.capHeight * unit
    const depth = measure.depth * capHeight / measure.capHeight // same depth to cap height ratio as the originals

    const pick = (value, automatic) => (typeof value === 'number' ? value : automatic)
    const factors = {
        width: pick(settings.collider?.widthFactor, measure.colliderFactors.width),
        height: pick(settings.collider?.heightFactor, measure.colliderFactors.height),
        depth: pick(settings.collider?.depthFactor, measure.colliderFactors.depth),
    }

    // Collider names: reuse the old ones, then continue after the highest number in the file
    const colliderPattern = new RegExp(`^${settings.colliderPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`)
    const highest = Math.max(0, ...json.nodes.map((node) => Number(colliderPattern.exec(node.name)?.[1] ?? 0)))
    const colliderName = (position) => (position < measure.colliderNames.length
        ? measure.colliderNames[position]
        : `${settings.colliderPrefix}${pad3(highest + 1 + position - measure.colliderNames.length)}`)

    const letters = sequence.map((letter, position) =>
    {
        const glyph = glyphOf(letter)
        const [ x0, y0, x1, y1 ] = glyph.bounds
        const cx = (x0 + x1) / 2
        const cy = (y0 + y1) / 2
        const number = settings.firstNumber + position

        // Node origin at the centre of the mesh bounds, like the originals
        const s = measure.spanStart + margin + (letter.penX + cx - inkStart) * unit
        const h = measure.baseline + cy * unit
        const translation = add(measure.origin, add(mul(measure.ex, s), mul(measure.ey, h))).map(Math.fround)

        const count = glyph.positions.length / 3
        if(count > 65535)
            throw new Error(`letter ${letter.char} has too many vertices for 16 bit indices`)
        const positions = new Float32Array(count * 3)
        const uvs = new Float32Array(count * 2)
        for(let index = 0; index < count; index++)
        {
            positions[index * 3 + 0] = (glyph.positions[index * 3 + 0] - cx) * unit
            positions[index * 3 + 1] = (glyph.positions[index * 3 + 1] - cy) * unit
            positions[index * 3 + 2] = glyph.positions[index * 3 + 2] * depth
            uvs[index * 2 + 0] = measure.uv[0]
            uvs[index * 2 + 1] = measure.uv[1]
        }

        // Box collider: ink width, cap height and depth, each times the factor measured on the originals.
        // It spans baseline to cap height for every letter, so letters with a round bottom rest like the others.
        const width = (x1 - x0) * unit
        const lift = (data.font.capHeight / 2 - cy) * unit
        const colliderScale = [ width * factors.width, capHeight * factors.height, depth * factors.depth ].map(Math.fround)

        return {
            char: letter.char,
            number,
            nodeName: `${settings.nodePrefix}${pad3(number)}`,
            colliderName: colliderName(position),
            meshName: `${settings.meshPrefix}${pad3(number)}`,
            translation,
            colliderScale,
            colliderTranslation: Math.abs(lift) > 1e-9 ? [ 0, Math.fround(lift), 0 ] : null,
            geometry: { POSITION: positions, NORMAL: Float32Array.from(glyph.normals), TEXCOORD_0: uvs, indices: Uint32Array.from(glyph.indices) },
            s, h,
            inkLeft: s - width / 2, inkRight: s + width / 2,
            inkBottom: measure.baseline + y0 * unit, inkTop: measure.baseline + y1 * unit,
            colliderLeft: s - width * factors.width / 2, colliderRight: s + width * factors.width / 2,
            colliderBottom: h + lift - capHeight * factors.height / 2,
        }
    })

    // Sanity checks on the row
    const gaps = letters.slice(1).map((letter, index) => ({
        pair: letters[index].char + letter.char,
        ink: letter.inkLeft - letters[index].inkRight,
        collider: letter.colliderLeft - letters[index].colliderRight,
    }))
    const bad = gaps.find((gap) => gap.ink <= 0 || gap.collider <= 0)
    if(bad)
        throw new Error(`letters ${bad.pair} overlap (ink gap ${bad.ink}, collider gap ${bad.collider})`)
    if(letters[0].inkLeft < measure.spanStart - 1e-6 || letters[letters.length - 1].inkRight > measure.spanEnd + 1e-6)
        throw new Error('the new text does not fit inside the span of the old letters')

    const taken = new Set(json.nodes.filter((_, index) => !measure.oldIndices.includes(index) && !measure.letters.some((old) => old.node.children[0] === index)).map((node) => node.name))
    for(const letter of letters)
    {
        for(const name of [ letter.nodeName, letter.colliderName ])
        {
            if(taken.has(name))
                throw new Error(`node name "${name}" is already used in ${gltf.file}`)
            taken.add(name)
        }
    }

    return { letters, gaps, unit, capHeight, depth, factors, inkSpanFontUnits: inkEnd - inkStart, spanFactor }
}

/**
 * replaceLetters, part 3: write the new nodes and meshes into the file
 */
function addView(gltf, template, data, target)
{
    gltf.json.bufferViews.push(shaped(template, { buffer: 0, byteLength: data.length, byteOffset: 0, target }))
    gltf.views.push(data)
    gltf.order.push(Infinity)
    return gltf.json.bufferViews.length - 1
}

function bounds(values, width)
{
    const min = new Array(width).fill(Infinity)
    const max = new Array(width).fill(-Infinity)
    for(let index = 0; index < values.length; index++)
    {
        min[index % width] = Math.min(min[index % width], values[index])
        max[index % width] = Math.max(max[index % width], values[index])
    }
    return { min, max }
}

function addGeometry(gltf, measure, letter, draco)
{
    const { json } = gltf
    const { templates } = measure
    const geometry = letter.geometry
    const accessor = (key, values) =>
    {
        json.accessors.push(shaped(templates.accessors[key], values))
        return json.accessors.length - 1
    }
    const vertexType = { POSITION: 'VEC3', NORMAL: 'VEC3', TEXCOORD_0: 'VEC2' }
    let attributes = {}
    let indices = null
    let extensions

    if(measure.compressed)
    {
        // Draco, with the settings the old letters were written with. Counts and bounds come from the decoded result.
        const encoded = dracoEncode(draco.encoder, geometry, measure.draco)
        const decoded = dracoDecode(draco.decoder, encoded.data, encoded.ids, SIZES)
        if(decoded.triangleCount !== geometry.indices.length / 3)
            throw new Error(`Draco changed the triangle count of letter ${letter.char}`)

        const view = addView(gltf, templates.views.draco, encoded.data, undefined)
        const make = () =>
        {
            for(const key of [ 'POSITION', 'NORMAL', 'TEXCOORD_0' ])
            {
                attributes[key] = accessor(key, {
                    type: vertexType[key], componentType: 5126, count: decoded.vertexCount,
                    ...(key === 'POSITION' ? bounds(decoded.attributes.POSITION, 3) : {}),
                })
            }
        }
        const makeIndices = () => { indices = accessor('indices', { type: 'SCALAR', componentType: 5123, count: decoded.triangleCount * 3 }) }
        if(templates.indicesFirst) { makeIndices(); make() }
        else { make(); makeIndices() }

        extensions = { KHR_draco_mesh_compression: { bufferView: view, attributes: encoded.ids } }
        letter.encoded = { bytes: encoded.data.length, vertices: decoded.vertexCount, triangles: decoded.triangleCount, decoded }
    }
    else
    {
        const make = () =>
        {
            for(const key of [ 'POSITION', 'NORMAL', 'TEXCOORD_0' ])
            {
                const values = geometry[key]
                const view = addView(gltf, templates.views.attribute, Buffer.from(values.buffer, values.byteOffset, values.byteLength), 34962)
                attributes[key] = accessor(key, {
                    bufferView: view, componentType: 5126, count: values.length / SIZES[key], type: vertexType[key],
                    ...(key === 'POSITION' ? bounds(values, 3) : {}),
                })
            }
        }
        const makeIndices = () =>
        {
            const values = Uint16Array.from(geometry.indices)
            const view = addView(gltf, templates.views.index, Buffer.from(values.buffer, values.byteOffset, values.byteLength), 34963)
            indices = accessor('indices', { bufferView: view, componentType: 5123, count: values.length, type: 'SCALAR' })
        }
        if(templates.indicesFirst) { makeIndices(); make() }
        else { make(); makeIndices() }
    }

    const primitive = shaped(templates.primitive, { attributes, indices, material: measure.material, mode: templates.primitive.mode, extensions })
    json.meshes.push(shaped(templates.mesh, { name: letter.meshName, primitives: [ primitive ] }))
    return json.meshes.length - 1
}

function replaceLetters(gltf, settings, data, draco, report)
{
    const { json } = gltf
    const measure = measureOldLetters(gltf, settings, draco)
    const layout = layoutLetters(gltf, measure, data, settings)

    const added = []
    for(const letter of layout.letters)
    {
        const mesh = addGeometry(gltf, measure, letter, draco)

        json.nodes.push(shaped(measure.templates.collider, {
            name: letter.colliderName,
            scale: letter.colliderScale,
            translation: letter.colliderTranslation ?? undefined,
        }))
        const collider = json.nodes.length - 1

        json.nodes.push(shaped(measure.templates.node, {
            children: [ collider ],
            extras: structuredClone(measure.extras),
            mesh,
            name: letter.nodeName,
            rotation: [ ...measure.rotation ],
            translation: letter.translation,
        }))
        added.push(json.nodes.length - 1)
    }

    // Put the new letters where the old ones were in the list of children. The old nodes are now unreferenced
    // and compact() removes them together with their colliders, meshes and data.
    const parent = json.nodes[measure.parentIndex]
    const position = Math.min(...measure.oldIndices.map((index) => parent.children.indexOf(index)))
    const others = parent.children.filter((index) => !measure.oldIndices.includes(index))
    const before = parent.children.slice(0, position).filter((index) => !measure.oldIndices.includes(index)).length
    parent.children = [ ...others.slice(0, before), ...added, ...others.slice(before) ]

    const parentTranslation = parent.translation || [ 0, 0, 0 ]
    const world = (s, h) => add(parentTranslation, add(measure.origin, add(mul(measure.ex, s), mul(measure.ey, h))))

    report.letters = {
        old: {
            count: measure.letters.length,
            names: measure.letters.map((letter) => letter.name),
            vertices: measure.letters.reduce((sum, letter) => sum + letter.vertices, 0),
            triangles: measure.letters.reduce((sum, letter) => sum + letter.triangles, 0),
            rotation: measure.rotation,
            readingDirection: measure.ex.map((value) => round(value)),
            front: measure.ez.map((value) => round(value)),
            span: round(measure.spanEnd - measure.spanStart),
            capHeight: round(measure.capHeight),
            depth: round(measure.depth),
            depthToCapHeight: round(measure.depth / measure.capHeight),
            baselineWorldY: round(world(0, measure.baseline)[1]),
            colliderBottomWorldY: round(world(0, measure.baseline + measure.capHeight / 2 - measure.capHeight * measure.colliderFactors.height / 2)[1], 6),
            uv: measure.uv,
            material: json.materials[measure.material].name,
            extras: measure.extras,
            colliderFactors: Object.fromEntries(Object.entries(measure.colliderFactors).map(([ key, value ]) => [ key, round(value) ])),
            draco: measure.draco,
        },
        new: {
            text: data.text,
            font: data.font.name,
            count: layout.letters.length,
            vertices: layout.letters.reduce((sum, letter) => sum + letter.geometry.POSITION.length / 3, 0),
            triangles: layout.letters.reduce((sum, letter) => sum + letter.geometry.indices.length / 3, 0),
            modelUnitsPerFontUnit: layout.unit,
            fontSize: round(layout.unit * data.font.unitsPerEm),
            scaleAgainstOldLetters: round(layout.capHeight / measure.capHeight),
            spanFactor: layout.spanFactor,
            inkSpanFontUnits: round(layout.inkSpanFontUnits, 3),
            span: round(layout.letters[layout.letters.length - 1].inkRight - layout.letters[0].inkLeft),
            capHeight: round(layout.capHeight),
            depth: round(layout.depth),
            depthToCapHeight: round(layout.depth / layout.capHeight),
            baselineWorldY: round(world(0, measure.baseline)[1]),
            colliderFactors: Object.fromEntries(Object.entries(layout.factors).map(([ key, value ]) => [ key, round(value) ])),
            smallestInkGap: layout.gaps.reduce((best, gap) => (gap.ink < best.ink ? gap : best)),
            smallestColliderGap: layout.gaps.reduce((best, gap) => (gap.collider < best.collider ? gap : best)),
            wordGap: round(Math.max(...layout.gaps.map((gap) => gap.ink))),
            letters: layout.letters.map((letter) =>
            {
                const centre = world(letter.s, letter.h)
                return {
                    char: letter.char,
                    node: letter.nodeName,
                    collider: letter.colliderName,
                    mesh: letter.meshName,
                    worldCentre: centre.map((value) => round(value, 3)),
                    inkWidth: round(letter.inkRight - letter.inkLeft, 4),
                    inkBottomWorldY: round(world(0, letter.inkBottom)[1], 4),
                    inkTopWorldY: round(world(0, letter.inkTop)[1], 4),
                    colliderScale: letter.colliderScale.map((value) => round(value, 4)),
                    colliderOffsetY: letter.colliderTranslation ? round(letter.colliderTranslation[1], 5) : 0,
                    colliderBottomWorldY: round(world(0, letter.colliderBottom)[1], 5),
                    vertices: letter.geometry.POSITION.length / 3,
                    triangles: letter.geometry.indices.length / 3,
                    ...(letter.encoded ? { dracoBytes: letter.encoded.bytes, dracoVertices: letter.encoded.vertices } : {}),
                }
            }),
        },
    }
}

/**
 * neutralImages
 */
const KTX2_IDENTIFIER = Buffer.from([ 0xAB, 0x4B, 0x54, 0x58, 0x20, 0x32, 0x30, 0xBB, 0x0D, 0x0A, 0x1A, 0x0A ])

async function imageSize(image, data)
{
    if(image.mimeType === 'image/ktx2')
    {
        if(!data.subarray(0, 12).equals(KTX2_IDENTIFIER))
            throw new Error(`image ${image.name} is not a KTX2 file`)
        return { width: data.readUInt32LE(20), height: data.readUInt32LE(24) }
    }
    const metadata = await sharp(data).metadata()
    return { width: metadata.width, height: metadata.height }
}

// Most common fully opaque colour of a PNG or JPEG
async function commonColour(data)
{
    const { data: pixels } = await sharp(data).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const histogram = new Map()
    for(let offset = 0; offset < pixels.length; offset += 4)
    {
        if(pixels[offset + 3] !== 255)
            continue
        const key = (pixels[offset] << 16) | (pixels[offset + 1] << 8) | pixels[offset + 2]
        histogram.set(key, (histogram.get(key) || 0) + 1)
    }
    if(histogram.size === 0)
        throw new Error('the image has no opaque pixel')

    let best = -1
    let bestCount = -1
    for(const [ key, count ] of histogram)
    {
        if(count > bestCount || (count === bestCount && key < best))
        {
            best = key
            bestCount = count
        }
    }
    return { colour: `#${best.toString(16).padStart(6, '0')}`, share: bestCount / (pixels.length / 4) }
}

// Flat fill with a white five-point star in the middle, opaque RGBA PNG
const neutralCache = new Map()
async function neutralPng(width, height, colour)
{
    const cacheKey = `${width}x${height}:${colour}`
    if(neutralCache.has(cacheKey))
        return neutralCache.get(cacheKey)

    const outer = Math.min(width, height) * 0.34
    const inner = outer * 0.381966
    const points = []
    for(let corner = 0; corner < 10; corner++)
    {
        const radius = corner % 2 === 0 ? outer : inner
        const angle = -Math.PI / 2 + corner * Math.PI / 5
        points.push(`${(width / 2 + radius * Math.cos(angle)).toFixed(3)},${(height / 2 + radius * Math.sin(angle)).toFixed(3)}`)
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
        + `<rect width="${width}" height="${height}" fill="${colour}"/><polygon points="${points.join(' ')}" fill="#ffffff"/></svg>`

    const { data: pixels, info } = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    if(info.width !== width || info.height !== height || info.channels !== 4)
        throw new Error(`the star image came out as ${info.width}x${info.height} with ${info.channels} channels`)
    for(let offset = 3; offset < pixels.length; offset += 4)
        pixels[offset] = 255

    const png = await sharp(pixels, { raw: { width, height, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer()
    neutralCache.set(cacheKey, png)
    return png
}

// The fill colour is read from a PNG copy of the image, because KTX2 cannot be decoded here
async function collectColours(files, names)
{
    const colours = new Map()
    for(const file of files)
    {
        const gltf = readGlb(file)
        for(const image of gltf.json.images || [])
        {
            if(!names.includes(image.name) || colours.has(image.name) || image.mimeType === 'image/ktx2')
                continue
            colours.set(image.name, { ...(await commonColour(gltf.views[image.bufferView])), from: path.basename(file) })
        }
    }
    for(const name of names)
    {
        if(!colours.has(name))
            throw new Error(`no PNG copy of the image "${name}" was found in ${files.map((file) => path.basename(file)).join(', ')}, the fill colour cannot be determined`)
    }
    return colours
}

async function neutralImages(gltf, names, colours, report)
{
    const { json } = gltf
    for(const name of names)
    {
        const found = (json.images || []).map((image, index) => (image.name === name ? index : -1)).filter((index) => index >= 0)
        if(found.length !== 1)
            throw new Error(`${gltf.file}: expected exactly one image named "${name}", found ${found.length}`)

        const index = found[0]
        const image = json.images[index]
        const view = image.bufferView
        const sharedBy = json.images.filter((other) => other.bufferView === view).length + (json.accessors || []).filter((accessor) => accessor.bufferView === view).length
        if(sharedBy !== 1)
            throw new Error(`${gltf.file}: the data of image "${name}" is shared, it cannot be replaced on its own`)

        const before = gltf.views[view]
        const size = await imageSize(image, before)
        const { colour, from } = colours.get(name)
        const png = await neutralPng(size.width, size.height, colour)

        const textures = []
        ;(json.textures || []).forEach((texture, textureIndex) =>
        {
            let uses = texture.source === index
            for(const [ extensionName, extension ] of Object.entries(texture.extensions || {}))
            {
                if(extension.source !== index)
                    continue
                // The image is a PNG now, so the texture points to it the plain way
                delete texture.extensions[extensionName]
                if(Object.keys(texture.extensions).length === 0)
                    delete texture.extensions
                texture.source = index
                uses = true
            }
            if(uses)
                textures.push(textureIndex)
        })
        const materials = json.materials.filter((material) => SLOTS.materials(material).some((slot) => textures.includes(slot.holder[slot.key]))).map((material) => material.name)

        report.images.push({
            name, index, textures, materials,
            width: size.width, height: size.height,
            before: { mimeType: image.mimeType, bytes: before.length, sha256: sha256(before).slice(0, 16) },
            after: { mimeType: 'image/png', bytes: png.length, sha256: sha256(png).slice(0, 16) },
            fill: colour, fillFrom: from,
        })

        gltf.views[view] = png
        image.mimeType = 'image/png'
    }
}

/**
 * Main
 */
function counts(json)
{
    return Object.fromEntries([ 'scenes', ...KINDS ].map((kind) => [ kind, (json[kind] || []).length ]))
}

async function rebuildFile(name, group, config, shared)
{
    const source = path.join(shared.sourceDir, name)
    const target = path.join(shared.outputDir, name)
    const gltf = readGlb(source)
    const before = snapshot(gltf.json)
    const report = {
        file: name,
        input: { bytes: gltf.byteLength, sha256: sha256(fs.readFileSync(source)), counts: counts(gltf.json), extensionsUsed: gltf.json.extensionsUsed || [], extensionsRequired: gltf.json.extensionsRequired || [] },
        removedNodes: [],
        images: [],
    }

    if(group.removeNodes?.length)
        removeNodes(gltf, group.removeNodes, report)
    if(group.replaceLetters)
        replaceLetters(gltf, config.letters, shared.letters, shared.draco, report)
    if(group.neutralImages?.length)
        await neutralImages(gltf, group.neutralImages, shared.colours.get(group), report)

    const { dropped, orphans } = compact(gltf, before)
    report.dropped = {
        nodes: dropped.nodes.length,
        meshes: dropped.meshes.length,
        materials: dropped.materials.map((item) => item.name),
        textures: dropped.textures.length,
        images: dropped.images.map((item) => item.name),
        samplers: dropped.samplers.length,
        accessors: dropped.accessors.length,
        bufferViews: dropped.bufferViews.length,
    }
    report.alreadyUnusedInSourceAndKept = Object.fromEntries(KINDS.map((kind) => [ kind, orphans[kind].length ]))

    // Optional note in the file that it was edited after export (config.assetNote, leave it out or set false for none)
    if(typeof config.assetNote === 'string' && config.assetNote)
        gltf.json.asset = { ...gltf.json.asset, extras: { ...(gltf.json.asset?.extras || {}), modifiedBy: config.assetNote } }

    const bytes = writeGlb(target, gltf)
    report.output = { bytes, sha256: sha256(fs.readFileSync(target)), counts: counts(gltf.json), extensionsUsed: gltf.json.extensionsUsed || [], extensionsRequired: gltf.json.extensionsRequired || [] }
    return report
}

async function main()
{
    const argument = process.argv.indexOf('--config')
    const configPath = argument >= 0 ? path.resolve(process.argv[argument + 1]) : path.join(here, 'config.json')
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))

    const shared = {
        sourceDir: fromRepository(config.sourceDir),
        outputDir: fromRepository(config.outputDir),
        draco: await loadDraco(),
        colours: new Map(),
        letters: null,
    }
    fs.mkdirSync(shared.outputDir, { recursive: true })

    const groups = Object.entries(config).filter(([ , value ]) => value && Array.isArray(value.files))
    for(const [ , group ] of groups)
    {
        for(const name of group.files)
        {
            if(!fs.existsSync(path.join(shared.sourceDir, name)))
                throw new Error(`source file missing: ${path.join(shared.sourceDir, name)} (see tools/glb/README.md for the git command that creates it)`)
        }
        if(group.replaceLetters && !shared.letters)
        {
            const lettersPath = fromRepository(config.letters.meshes)
            if(!fs.existsSync(lettersPath))
                throw new Error(`letter meshes missing: ${lettersPath} (run make_letters.py first)`)
            shared.letters = JSON.parse(fs.readFileSync(lettersPath, 'utf8'))
            const stale = [
                [ 'text', shared.letters.text, config.letters.text ],
                [ 'font', shared.letters.font.file, config.letters.font.replaceAll('\\', '/') ],
                [ 'curveResolution', shared.letters.curveResolution, config.letters.curveResolution ],
                [ 'smoothAngle', shared.letters.smoothAngle, config.letters.smoothAngle ],
            ].filter(([ , made, wanted ]) => wanted !== undefined && made !== wanted)
            if(stale.length)
                throw new Error(`letter meshes are out of date (${stale.map(([ key, made, wanted ]) => `${key}: made with ${JSON.stringify(made)}, config says ${JSON.stringify(wanted)}`).join('; ')}), run make_letters.py again`)
        }
        if(group.neutralImages?.length)
            shared.colours.set(group, await collectColours(group.files.map((name) => path.join(shared.sourceDir, name)), group.neutralImages))
    }

    const reports = []
    for(const [ groupName, group ] of groups)
    {
        for(const name of group.files)
        {
            const report = await rebuildFile(name, group, config, shared)
            report.group = groupName
            reports.push(report)

            console.log(`\n${name}: ${report.input.bytes} -> ${report.output.bytes} bytes, nodes ${report.input.counts.nodes} -> ${report.output.counts.nodes}, meshes ${report.input.counts.meshes} -> ${report.output.counts.meshes}, materials ${report.input.counts.materials} -> ${report.output.counts.materials}, textures ${report.input.counts.textures} -> ${report.output.counts.textures}, accessors ${report.input.counts.accessors} -> ${report.output.counts.accessors}, bufferViews ${report.input.counts.bufferViews} -> ${report.output.counts.bufferViews}`)
            for(const removed of report.removedNodes)
                console.log(`  removed node ${removed.name} (${removed.nodesRemoved} nodes with descendants)`)
            if(report.letters)
            {
                const fresh = report.letters.new
                console.log(`  letters: ${report.letters.old.count} old (${report.letters.old.vertices} vertices) -> ${fresh.count} new "${fresh.text}" (${fresh.vertices} vertices, ${fresh.triangles} triangles)`)
                console.log(`  letters: old span ${report.letters.old.span}, new span ${fresh.span}, scale against old letters ${fresh.scaleAgainstOldLetters}, cap height ${report.letters.old.capHeight} -> ${fresh.capHeight}, depth ${report.letters.old.depth} -> ${fresh.depth}`)
                console.log(`  letters: smallest ink gap ${round(fresh.smallestInkGap.ink, 4)} (${fresh.smallestInkGap.pair}), smallest collider gap ${round(fresh.smallestColliderGap.collider, 4)} (${fresh.smallestColliderGap.pair}), word gap ${fresh.wordGap}`)
                if(report.letters.old.draco)
                    console.log(`  letters: Draco ${report.letters.old.draco.method}, bits ${JSON.stringify(report.letters.old.draco.bits)}`)
            }
            for(const image of report.images)
                console.log(`  image ${image.name} ${image.width}x${image.height}: ${image.before.mimeType} ${image.before.bytes} bytes -> ${image.after.mimeType} ${image.after.bytes} bytes, fill ${image.fill}`)
            console.log(`  dropped: ${report.dropped.nodes} nodes, ${report.dropped.meshes} meshes, ${report.dropped.materials.length} materials, ${report.dropped.textures} textures, ${report.dropped.images.length} images, ${report.dropped.samplers} samplers, ${report.dropped.accessors} accessors, ${report.dropped.bufferViews} bufferViews`)
            if(report.dropped.materials.length)
                console.log(`  dropped materials: ${report.dropped.materials.join(', ')}`)
            if(report.dropped.images.length)
                console.log(`  dropped images: ${report.dropped.images.join(', ')}`)
        }
    }

    const reportPath = path.join(shared.outputDir, 'rebuild-report.json')
    fs.writeFileSync(reportPath, JSON.stringify({ config: path.relative(repository, configPath).replaceAll('\\', '/'), files: reports }, null, 1) + '\n')
    console.log(`\nwrote ${reports.length} files and rebuild-report.json to ${shared.outputDir}`)
}

main().catch((error) =>
{
    console.error(`rebuild: ERROR ${error.message}`)
    process.exit(1)
})
