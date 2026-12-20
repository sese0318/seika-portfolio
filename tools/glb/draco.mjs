// Draco helpers on top of draco3dgltf: read the settings of an existing buffer, decode, encode.
import draco3d from 'draco3dgltf'

let modules = null

export async function loadDraco()
{
    if(!modules)
    {
        modules = {
            decoder: await draco3d.createDecoderModule({}),
            encoder: await draco3d.createEncoderModule({}),
        }
    }
    return modules
}

function openMesh(decoderModule, data, skipTransforms)
{
    const decoder = new decoderModule.Decoder()
    const buffer = new decoderModule.DecoderBuffer()
    buffer.Init(new Int8Array(data.buffer, data.byteOffset, data.byteLength), data.byteLength)

    if(decoder.GetEncodedGeometryType(buffer) !== decoderModule.TRIANGULAR_MESH)
        throw new Error('Draco buffer is not a triangle mesh')

    if(skipTransforms)
    {
        decoder.SkipAttributeTransform(decoderModule.POSITION)
        decoder.SkipAttributeTransform(decoderModule.NORMAL)
        decoder.SkipAttributeTransform(decoderModule.TEX_COORD)
    }

    const mesh = new decoderModule.Mesh()
    const status = decoder.DecodeBufferToMesh(buffer, mesh)
    if(!status.ok())
        throw new Error(`Draco decoding failed: ${status.error_msg()}`)

    const close = () =>
    {
        decoderModule.destroy(mesh)
        decoderModule.destroy(buffer)
        decoderModule.destroy(decoder)
    }
    return { decoder, mesh, close }
}

/**
 * Settings a Draco buffer was written with.
 * ids is the attribute map of the glTF extension, for example { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }.
 * Returns { method, bits: { POSITION: 12, NORMAL: 6, TEXCOORD_0: 6 } } (bits is null for an attribute that is not quantized).
 */
export function dracoSettings(decoderModule, data, ids)
{
    // Byte 7 is the geometry type, byte 8 the method: 0 sequential, 1 edgebreaker
    const header = { version: `${data[5]}.${data[6]}`, method: data[8] === 1 ? 'edgebreaker' : 'sequential' }
    const { decoder, mesh, close } = openMesh(decoderModule, data, true)
    const bits = {}

    for(const [ semantic, id ] of Object.entries(ids))
    {
        const attribute = decoder.GetAttributeByUniqueId(mesh, id)
        const quantization = new decoderModule.AttributeQuantizationTransform()
        const octahedron = new decoderModule.AttributeOctahedronTransform()
        if(quantization.InitFromAttribute(attribute))
            bits[semantic] = quantization.quantization_bits()
        else if(octahedron.InitFromAttribute(attribute))
            bits[semantic] = octahedron.quantization_bits()
        else
            bits[semantic] = null
        decoderModule.destroy(quantization)
        decoderModule.destroy(octahedron)
    }

    close()
    return { ...header, bits }
}

/**
 * Decode a Draco buffer. Returns { indices: Uint32Array, attributes: { POSITION: Float32Array, ... }, itemSizes, vertexCount, triangleCount }.
 * sizes is optional: the expected number of components per attribute, for example { POSITION: 3, NORMAL: 3, TEXCOORD_0: 2 }.
 */
export function dracoDecode(decoderModule, data, ids, sizes)
{
    const { decoder, mesh, close } = openMesh(decoderModule, data, false)
    const vertexCount = mesh.num_points()
    const triangleCount = mesh.num_faces()

    const indexBytes = triangleCount * 3 * 4
    const indexPointer = decoderModule._malloc(indexBytes)
    decoder.GetTrianglesUInt32Array(mesh, indexBytes, indexPointer)
    const indices = new Uint32Array(decoderModule.HEAPU32.buffer, indexPointer, triangleCount * 3).slice()
    decoderModule._free(indexPointer)

    const attributes = {}
    const itemSizes = {}
    for(const [ semantic, id ] of Object.entries(ids))
    {
        const attribute = decoder.GetAttributeByUniqueId(mesh, id)
        const size = sizes?.[semantic] ?? attribute.num_components()
        if(attribute.num_components() !== size)
            throw new Error(`Draco attribute ${semantic} has ${attribute.num_components()} components, expected ${size}`)
        itemSizes[semantic] = size
        const bytes = vertexCount * size * 4
        const pointer = decoderModule._malloc(bytes)
        decoder.GetAttributeDataArrayForAllPoints(mesh, attribute, decoderModule.DT_FLOAT32, bytes, pointer)
        attributes[semantic] = new Float32Array(decoderModule.HEAPF32.buffer, pointer, vertexCount * size).slice()
        decoderModule._free(pointer)
    }

    close()
    return { indices, attributes, itemSizes, vertexCount, triangleCount }
}

/**
 * Encode a triangle mesh with POSITION, NORMAL and TEXCOORD_0 (Float32Array each) and Uint32Array indices.
 * bits: { POSITION, NORMAL, TEXCOORD_0 }. Returns { data: Buffer, ids } with the attribute ids for the glTF extension.
 */
export function dracoEncode(encoderModule, geometry, settings)
{
    const encoder = new encoderModule.Encoder()
    const builder = new encoderModule.MeshBuilder()
    const mesh = new encoderModule.Mesh()

    const vertexCount = geometry.POSITION.length / 3
    builder.AddFacesToMesh(mesh, geometry.indices.length / 3, geometry.indices)

    const ids = {
        POSITION: builder.AddFloatAttribute(mesh, encoderModule.POSITION, vertexCount, 3, geometry.POSITION),
        NORMAL: builder.AddFloatAttribute(mesh, encoderModule.NORMAL, vertexCount, 3, geometry.NORMAL),
        TEXCOORD_0: builder.AddFloatAttribute(mesh, encoderModule.TEX_COORD, vertexCount, 2, geometry.TEXCOORD_0),
    }
    if(Object.values(ids).some((id) => id < 0))
        throw new Error('Draco refused an attribute')

    encoder.SetAttributeQuantization(encoderModule.POSITION, settings.bits.POSITION)
    encoder.SetAttributeQuantization(encoderModule.NORMAL, settings.bits.NORMAL)
    encoder.SetAttributeQuantization(encoderModule.TEX_COORD, settings.bits.TEXCOORD_0)
    encoder.SetSpeedOptions(settings.encodeSpeed ?? 5, settings.decodeSpeed ?? 5)
    encoder.SetEncodingMethod(settings.method === 'sequential' ? encoderModule.MESH_SEQUENTIAL_ENCODING : encoderModule.MESH_EDGEBREAKER_ENCODING)

    const output = new encoderModule.DracoInt8Array()
    const length = encoder.EncodeMeshToDracoBuffer(mesh, output)
    if(length <= 0)
        throw new Error('Draco encoding failed')

    const data = Buffer.alloc(length)
    for(let index = 0; index < length; index++)
        data[index] = output.GetValue(index) & 0xFF

    encoderModule.destroy(output)
    encoderModule.destroy(mesh)
    encoderModule.destroy(builder)
    encoderModule.destroy(encoder)

    return { data, ids }
}
