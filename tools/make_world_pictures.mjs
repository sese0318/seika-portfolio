// Make the pictures of the 3D world and the retina picture of the plain page.
//
//   node tools/make_world_pictures.mjs <retina-results.png>
//
// <retina-results.png> is the three-panel result picture (original, ground truth, prediction)
// taken from the team's final slides of the MIT xPRO Novo Nordisk project. It is not kept in the repository.
//
// Writes
//   site/assets/work/retina-1280.webp, retina-640.webp      plain page card
//   static/projects/images/<name>.webp (960 by 540)         projects area of the 3D world
//   static/lab/images/aix-NN.webp (960 by 540) and aix-NN-mini.webp (240 by 136)   lab area (the MIT xPRO AI+X projects)
import sharp from 'sharp'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import aix from '../sources/data/aixProjects.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const retinaSource = process.argv[2]
if(!retinaSource)
{
    console.error('Give the path of the retina result picture')
    process.exit(1)
}

// Plain page: the result picture on the dark card background
const work = join(root, 'site', 'assets', 'work')
const retinaPanel = await sharp(retinaSource).resize({ width: 1200 }).png().toBuffer()
const retina1280 = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#FFFFFF' } })
    .composite([ { input: retinaPanel, gravity: 'center' } ])
    .webp({ quality: 86 }).toBuffer()
await sharp(retina1280).toFile(join(work, 'retina-1280.webp'))
await sharp(retina1280).resize(640, 360).webp({ quality: 86 }).toFile(join(work, 'retina-640.webp'))

// Projects area: the same pictures as the plain page, 960 by 540
const projects = join(root, 'static', 'projects', 'images')
mkdirSync(projects, { recursive: true })
for(const name of [ 'starlens', 'ridgeline', 'synapse-reflex', 'retina', 'neuronese' ])
    await sharp(join(work, `${name}-1280.webp`)).resize(960, 540).webp({ quality: 86 }).toFile(join(projects, `${name}.webp`))

// Lab area: one title card per MIT xPRO AI+X project
const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const lab = join(root, 'static', 'lab', 'images')
mkdirSync(lab, { recursive: true })
const font = `font-family="Nunito, 'Segoe UI', Arial, sans-serif"`
for(const [ index, project ] of aix.entries())
{
    const number = String(index + 1).padStart(2, '0')
    const lines = project.topic
    const topic = lines.map((line, i) => `<text x="64" y="${330 + i * 54}" ${font} font-size="44" font-weight="700" fill="#5F4B64">${escape(line)}</text>`).join('')
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540">
        <rect width="960" height="540" fill="#FFF0E1"/>
        <rect x="24" y="24" width="912" height="492" rx="16" fill="#FFFFFF" stroke="#2B1A2F" stroke-width="5"/>
        <text x="64" y="112" ${font} font-size="30" font-weight="800" letter-spacing="4" fill="#B93A16">MIT xPRO AI+X  ${number} / ${String(aix.length).padStart(2, '0')}</text>
        <text x="64" y="240" ${font} font-size="${project.partner.length > 14 ? 76 : 96}" font-weight="900" fill="#2B1A2F">${escape(project.partner)}</text>
        ${topic}
        <rect x="64" y="452" width="120" height="12" rx="6" fill="#F0613A"/>
    </svg>`
    const card = await sharp(Buffer.from(svg)).png().toBuffer()
    await sharp(card).webp({ quality: 90 }).toFile(join(lab, `aix-${number}.webp`))
    await sharp(card).resize(240, 136, { fit: 'fill' }).webp({ quality: 90 }).toFile(join(lab, `aix-${number}-mini.webp`))
}

console.log(`Wrote the retina pictures, 5 project pictures and ${aix.length} lab cards`)
