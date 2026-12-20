// Load the rebuilt files with the three.js GLTFLoader (the loader the site uses) in Node, then replay what
// the game code does with the result and compare with the pristine files.
//
//   node tools/glb/three_check.mjs [--config tools/glb/config.json]
//
// Node has no DOM, GPU or web workers, so three small stand-ins are used:
//   images    createImageBitmap is replaced by a function that only reads the picture size (with sharp)
//   Draco     a stand-in DRACOLoader that decodes with draco3dgltf in-process, same attribute ids as the file gives
//   KTX2      a stand-in KTX2Loader that returns an empty texture with the size from the KTX2 header
// This proves that three.js can parse the files and what the game code will find in them. It does not run the
// renderer or the physics engine.
//
// The replayed logic is copied from the pristine sources (git bf2e356): World/Areas/Areas.js (area roots by name
// prefix), World/Areas/Area.js setObjects, Objects.js getFromModel, References.js parse, Respawns.js setItems.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { dracoDecode, loadDraco } from './draco.mjs'

globalThis.self = globalThis
globalThis.createImageBitmap = async (blob) =>
{
    const metadata = await sharp(Buffer.from(await blob.arrayBuffer())).metadata()
    return { width: metadata.width, height: metadata.height, close() {} }
}

const THREE = await import('three')
const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js')

const here = path.dirname(fileURLToPath(import.meta.url))
const repository = path.resolve(here, '..', '..')
const fromRepository = (target) => (path.isAbsolute(target) ? target : path.join(repository, target))
const argument = process.argv.indexOf('--config')
const config = JSON.parse(fs.readFileSync(argument >= 0 ? path.resolve(process.argv[argument + 1]) : path.join(here, 'config.json'), 'utf8'))

let failures = 0
let passes = 0
const check = (condition, message, detail = '') =>
{
    if(condition)
    {
        passes++
        console.log(`PASS  ${message}`)
    }
    else
    {
        failures++
        console.log(`FAIL  ${message}${detail ? ` (${detail})` : ''}`)
    }
}
const info = (message) => console.log(`INFO  ${message}`)
const round = (value, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits

/**
 * Loader with stand-ins
 */
const draco = await loadDraco()
function createLoader()
{
    const loader = new GLTFLoader()
    loader.setDRACOLoader({
        preload() {},
        decodeDracoFile(buffer, callback, attributeIds, attributeTypes, vertexColorSpace, onError)
        {
            try
            {
                const decoded = dracoDecode(draco.decoder, Buffer.from(buffer), attributeIds)
                const geometry = new THREE.BufferGeometry()
                geometry.setIndex(new THREE.BufferAttribute(decoded.indices, 1))
                for(const [ name, array ] of Object.entries(decoded.attributes))
                    geometry.setAttribute(name, new THREE.BufferAttribute(array, decoded.itemSizes[name]))
                callback(geometry)
            }
            catch(error)
            {
                onError(error)
            }
        },
    })
    loader.setKTX2Loader({
        load(url, onLoad, onProgress, onError)
        {
            fetch(url).then((response) => response.arrayBuffer()).then((data) =>
            {
                const bytes = Buffer.from(data)
                const texture = new THREE.CompressedTexture([], bytes.readUInt32LE(20), bytes.readUInt32LE(24))
                texture.userData.standIn = 'ktx2'
                onLoad(texture)
            }).catch(onError)
        },
    })
    return loader
}

async function load(file)
{
    const data = fs.readFileSync(file)
    const arrayBuffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
    return new Promise((resolve, reject) => createLoader().parse(arrayBuffer, '', resolve, reject))
}

/**
 * The game's own handling of a loaded model
 */
const AREA_NAMES = [ 'achievements', 'altar', 'behindTheScene', 'bowling', 'career', 'circuit', 'cookie', 'lab', 'landing', 'projects', 'social', 'toilet', 'timeMachine' ]

// Objects.js getFromModel
function getFromModel(model, physicalDescription)
{
    const name = model.name
    const physical = !!name.match(/physical/i)
    const cleanUpRegexp = /physical|fixed|dynamic|kinematicPositionBased/gi
    const colliders = []

    if(physical)
    {
        physicalDescription.type = 'fixed'
        if(model.name.match(/dynamic/i))
            physicalDescription.type = 'dynamic'
        else if(model.name.match(/kinematicPositionBased/i))
            physicalDescription.type = 'kinematicPositionBased'

        model.name = name.replaceAll(cleanUpRegexp, '')

        const children = [ ...model.children ]
        for(const child of children)
        {
            const collider = { position: child.position, quaternion: child.quaternion }
            if(child.name.match(/^trimesh/i))
            {
                collider.shape = 'trimesh'
                collider.parameters = [ child.geometry.attributes.position.array, child.geometry.index.array ]
            }
            else if(child.name.match(/^hull/i))
            {
                collider.shape = 'hull'
                collider.parameters = [ child.geometry.attributes.position.array, child.geometry.index.array ]
            }
            else if(child.name.match(/^cuboid/i))
            {
                collider.shape = 'cuboid'
                collider.parameters = [ child.scale.x * 0.5, child.scale.y * 0.5, child.scale.z * 0.5 ]
            }
            else if(child.name.match(/^tube/i))
            {
                collider.shape = 'cylinder'
                collider.parameters = [ child.scale.y * 0.5, child.scale.x * 0.5 ]
            }
            else if(child.name.match(/^ball/i))
            {
                collider.shape = 'ball'
                collider.parameters = [ child.scale.y * 0.5 ]
            }

            if(collider.shape)
            {
                colliders.push(collider)
                child.removeFromParent()
            }
        }
    }
    return physical ? { ...physicalDescription, colliders } : null
}

// References.js parse
function parseReferences(items, object)
{
    object.traverse((child) =>
    {
        const matches = child.name.match(/^ref(?:erence)?([^0-9]+)([0-9]+)?$/)
        if(matches)
        {
            const referenceName = matches[1].charAt(0).toLowerCase() + matches[1].slice(1)
            if(!items.has(referenceName))
                items.set(referenceName, [ child ])
            else
                items.get(referenceName).push(child)
        }
    })
}

// Areas.js and Area.js setObjects
function replayAreas(gltf)
{
    const areas = new Map()
    for(const model of [ ...gltf.scene.children ])
    {
        for(const areaName of AREA_NAMES)
        {
            if(!model.name.startsWith(areaName))
                continue

            const references = new Map()
            const objects = []
            for(const child of [ ...model.children ])
            {
                if(typeof child.userData.preventAutoAdd === 'undefined' || child.userData.preventAutoAdd === false)
                {
                    const physical = getFromModel(child, {
                        position: child.position.add(model.position),
                        rotation: child.quaternion,
                        sleeping: true,
                        mass: child.userData.mass,
                    })
                    child.userData.replayPhysical = physical
                    objects.push({ child, physical })
                }
                parseReferences(references, child)
            }
            areas.set(areaName, { model, references, objects })
        }
    }
    return areas
}

function areaSummary(area)
{
    const bodies = {}
    const shapes = {}
    for(const { physical } of area.objects)
    {
        if(!physical)
            continue
        bodies[physical.type] = (bodies[physical.type] || 0) + 1
        for(const collider of physical.colliders)
            shapes[collider.shape] = (shapes[collider.shape] || 0) + 1
    }
    const references = Object.fromEntries([ ...area.references.entries() ].map(([ name, list ]) => [ name, list.length ]).sort((a, b) => a[0].localeCompare(b[0])))
    return { objects: area.objects.length, bodies, shapes, references }
}

// Respawns.js setItems
function replayRespawns(gltf)
{
    const items = new Map()
    for(const child of gltf.scene.children)
    {
        child.rotation.reorder('YXZ')
        let name = child.name.replace(/^respawn(.+)$/i, '$1')
        name = name.charAt(0).toLowerCase() + name.slice(1)
        items.set(name, { name, position: [ child.position.x, 4, child.position.z ], rotation: child.rotation.y })
    }
    return items
}

/**
 * Run
 */
const sourceDir = fromRepository(config.sourceDir)
const outputDir = fromRepository(config.outputDir)

for(const name of config.areas.files)
{
    console.log(`\n== ${name}`)
    let before = null
    let after = null
    try
    {
        before = await load(path.join(sourceDir, name))
        after = await load(path.join(outputDir, name))
        check(true, 'three.js GLTFLoader parses the rebuilt file (and the pristine one) without error')
    }
    catch(error)
    {
        check(false, 'three.js GLTFLoader parses the file', error.message)
        continue
    }

    // What the materials look like to three.js
    const materials = new Map()
    let meshCount = 0
    after.scene.traverse((object) =>
    {
        if(object.isMesh)
        {
            meshCount++
            materials.set(object.material.name, object.material)
        }
    })
    const brand = materials.get('circuitBrand')
    check(!!brand && !!brand.map && brand.map.image?.width === 512 && brand.map.image?.height === 128, `material "circuitBrand" exists and has a map of 512x128 (${brand?.map?.userData?.standIn === 'ktx2' ? 'KTX2 stand-in' : 'decoded as a normal picture'})`)
    info(`${meshCount} mesh objects, materials seen on meshes: ${[ ...materials.keys() ].join(', ')}`)
    const mapKinds = [ ...materials.values() ].filter((material) => material.map).map((material) => `${material.name}:${material.map.userData.standIn === 'ktx2' ? 'ktx2' : 'picture'} ${material.map.image?.width}x${material.map.image?.height}`)
    info(`maps: ${mapKinds.join(', ')}`)

    info(`scene children (after three.js name clean-up): ${after.scene.children.map((child) => child.name).join(', ')}`)

    const beforeAreas = replayAreas(before)
    const afterAreas = replayAreas(after)
    const removed = config.areas.removeNodes
    check(removed.every((area) => !afterAreas.has(area)) && [ ...beforeAreas.keys() ].filter((area) => !removed.includes(area)).every((area) => afterAreas.has(area)), `areas the game would create: ${[ ...afterAreas.keys() ].join(', ')} (gone: ${removed.join(', ')})`)

    // Every surviving area gives the game the same references, bodies and colliders as before, apart from the letters
    const differences = []
    for(const [ areaName, area ] of afterAreas)
    {
        const now = areaSummary(area)
        const then = areaSummary(beforeAreas.get(areaName))
        if(areaName === config.letters.parent)
        {
            const newCount = [ ...config.letters.text ].filter((char) => char !== ' ').length
            const oldCount = then.references.letters
            then.references.letters = newCount
            then.objects += newCount - oldCount
            then.bodies.dynamic += newCount - oldCount
            then.shapes.cuboid += newCount - oldCount
        }
        if(JSON.stringify(now) !== JSON.stringify(then))
            differences.push(`${areaName}: ${JSON.stringify(then)} became ${JSON.stringify(now)}`)
        info(`${areaName}: ${now.objects} objects, bodies ${JSON.stringify(now.bodies)}, colliders ${JSON.stringify(now.shapes)}, references ${JSON.stringify(now.references)}`)
    }
    check(differences.length === 0, 'every surviving area yields the same reference lists, physics bodies and collider shapes as in the pristine file (the letters list grows to the new count)', differences.join(' | '))

    // The letters as LandingArea.setLetters gets them
    const landing = afterAreas.get(config.letters.parent)
    const letters = landing.references.get('letters') || []
    const expected = [ ...config.letters.text ].filter((char) => char !== ' ').length
    const problems = []
    for(const letter of letters)
    {
        const physical = letter.userData.replayPhysical
        if(!physical || physical.type !== 'dynamic' || physical.colliders.length !== 1 || physical.colliders[0].shape !== 'cuboid' || physical.mass !== 0.20000000298023224 || !letter.isMesh || letter.children.length !== 0)
            problems.push(letter.name)
    }
    check(letters.length === expected && problems.length === 0, `reference list "letters" has ${letters.length} meshes (expected ${expected}), each a dynamic body of mass 0.2 with exactly one cuboid collider, and no child left on the mesh`, problems.join(', '))
    const sorted = [ ...letters ].sort((a, b) => a.userData.replayPhysical.position.x - b.userData.replayPhysical.position.x)
    for(const letter of sorted)
    {
        const physical = letter.userData.replayPhysical
        const collider = physical.colliders[0]
        info(`  ${letter.name}: body at (${round(physical.position.x, 3)}, ${round(physical.position.y, 3)}, ${round(physical.position.z, 3)}), collider half extents (${collider.parameters.map((value) => round(value, 4)).join(', ')}), collider offset (${[ collider.position.x, collider.position.y, collider.position.z ].map((value) => round(value, 5)).join(', ')}), box bottom at y ${round(physical.position.y + collider.position.y - collider.parameters[1], 5)}, ${letter.geometry.attributes.position.count} vertices, material ${letter.material.name}, attributes ${Object.keys(letter.geometry.attributes).join(' ')}`)
    }
    const oldLetters = beforeAreas.get(config.letters.parent).references.get('letters')
    info(`  pristine file for comparison: ${oldLetters.length} letters, first body at y ${round(oldLetters[0].userData.replayPhysical.position.y, 3)}, box bottom at y ${round(oldLetters[0].userData.replayPhysical.position.y + oldLetters[0].userData.replayPhysical.colliders[0].position.y - oldLetters[0].userData.replayPhysical.colliders[0].parameters[1], 5)}`)
}

for(const name of config.respawns.files)
{
    console.log(`\n== ${name}`)
    try
    {
        const before = replayRespawns(await load(path.join(sourceDir, name)))
        const after = replayRespawns(await load(path.join(outputDir, name)))
        check(true, 'three.js GLTFLoader parses the rebuilt file without error')
        const removed = config.respawns.removeNodes.map((node) => node.replace(/^respawn(.+)$/i, '$1')).map((key) => key.charAt(0).toLowerCase() + key.slice(1))
        const kept = [ ...before.keys() ].filter((key) => !removed.includes(key))
        check(JSON.stringify([ ...after.keys() ]) === JSON.stringify(kept) && kept.every((key) => JSON.stringify(before.get(key)) === JSON.stringify(after.get(key))), `respawn keys the game would register: ${[ ...after.keys() ].join(', ')} (gone: ${removed.join(', ')}), positions and rotations unchanged`)
        check(after.has('landing'), 'the default respawn "landing" is still there')
    }
    catch(error)
    {
        check(false, 'three.js GLTFLoader parses the file', error.message)
    }
}

console.log(`\n${passes} passed, ${failures} failed`)
process.exit(failures ? 1 : 0)
