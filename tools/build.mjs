// Build the site into dist/.
//
//   node tools/build.mjs            the plain page only (dist/index.html)
//   node tools/build.mjs --world    the plain page plus the 3D world under dist/world/
//
// The plain page is copied as it is. The 3D world is a separate Vite build,
// so the plain page never loads any of its code.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const withWorld = process.argv.includes('--world')

// "--out <folder>" builds somewhere else than dist/ (handy for a quick check next to a running preview).
const outIndex = process.argv.indexOf('--out')
const dist = outIndex > 0 ? resolve(root, process.argv[outIndex + 1]) : join(root, 'dist')

rmSync(dist, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })
cpSync(join(root, 'site'), dist, { recursive: true })

// The page shows the door to the 3D world only when this flag is true.
const configPath = join(dist, 'config.js')
writeFileSync(configPath, readFileSync(configPath, 'utf8').replace(/world:\s*(true|false)/, `world: ${withWorld}`))

if (withWorld) {
    const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js')
    const result = spawnSync(process.execPath, [ vite, 'build', '--mode', 'production', '--outDir', join(dist, 'world'), '--emptyOutDir' ], { cwd: root, stdio: 'inherit' })
    if (result.status !== 0)
        process.exit(result.status ?? 1)
}

console.log(`Built ${withWorld ? 'the plain page and the 3D world' : 'the plain page only'} into ${dist}`)
