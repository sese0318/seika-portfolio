// A tiny static file server for looking at the result on this computer.
//
//   node tools/serve.mjs site 4173     the plain page while editing it
//   node tools/serve.mjs dist 4173     the built site (plain page at /, 3D world at /world/)
import { createServer } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const base = resolve(root, process.argv[2] || 'dist')
const port = Number(process.argv[3] || 4173)

const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif',
    '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.wasm': 'application/wasm',
    '.glb': 'model/gltf-binary', '.ktx': 'image/ktx', '.ktx2': 'image/ktx2', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8'
}

createServer((request, response) =>
{
    let path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    let file = normalize(join(base, path))

    // Stay inside the served folder
    if(file !== base && !file.startsWith(base + sep))
    {
        response.writeHead(403).end('Forbidden')
        return
    }

    if(existsSync(file) && statSync(file).isDirectory())
    {
        // Relative links only work when a folder address ends with a slash
        if(!path.endsWith('/'))
        {
            response.writeHead(301, { Location: path + '/' }).end()
            return
        }
        file = join(file, 'index.html')
    }

    if(!existsSync(file))
    {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found')
        return
    }

    response.writeHead(200, {
        'Content-Type': types[extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': statSync(file).size,
        'Cache-Control': 'no-store'
    })
    createReadStream(file).pipe(response)
}).listen(port, '127.0.0.1', () =>
{
    console.log(`Serving ${base} at http://127.0.0.1:${port}/`)
})
