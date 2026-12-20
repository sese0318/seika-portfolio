// Publish the site to Vercel.
//
//   node tools/deploy.mjs                    build the plain page and publish it to the production address
//   node tools/deploy.mjs --world            build the plain page and the 3D world (under /world/) and publish both
//   add --preview to either one              publish to a preview address only
//
// Only the built output (dist/) is uploaded, as a prebuilt output. The sources and the model
// sources never leave this computer. The Vercel project is the one linked in .vercel/project.json
// (made once with "npx vercel link"), and the login is the one of the Vercel CLI on this computer.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const preview = process.argv.includes('--preview')
const world = process.argv.includes('--world')

if (!existsSync(join(root, '.vercel', 'project.json'))) {
    console.error('No Vercel project is linked. Run "npx vercel link" in the repository root first.')
    process.exit(1)
}

// 1. Build. The 3D world is built and published only with --world.
const build = spawnSync(process.execPath, [ join(root, 'tools', 'build.mjs'), ...(world ? [ '--world' ] : []) ], { cwd: root, stdio: 'inherit' })
if (build.status !== 0)
    process.exit(build.status ?? 1)

const dist = join(root, 'dist')
const hasWorld = existsSync(join(dist, 'world', 'index.html')) && /world:\s*true/.test(readFileSync(join(dist, 'config.js'), 'utf8'))
const noWorld = !existsSync(join(dist, 'world')) && /world:\s*false/.test(readFileSync(join(dist, 'config.js'), 'utf8'))
if (world ? !hasWorld : !noWorld) {
    console.error(world ? 'dist/ does not hold a complete 3D world build.' : 'dist/ contains the 3D world. Add --world to publish it.')
    process.exit(1)
}

// 2. Lay the files out the way "vercel deploy --prebuilt" expects them.
const output = join(root, '.vercel', 'output')
rmSync(output, { recursive: true, force: true })
mkdirSync(output, { recursive: true })
cpSync(dist, join(output, 'static'), { recursive: true })
writeFileSync(join(output, 'config.json'), JSON.stringify({ version: 3 }, null, 4))

// 3. Upload.
const args = [ '--yes', 'vercel@latest', 'deploy', '--prebuilt', '--yes' ]
if (!preview)
    args.push('--prod')
const deploy = spawnSync('npx', args, { cwd: root, stdio: 'inherit', shell: true })
process.exit(deploy.status ?? 1)
