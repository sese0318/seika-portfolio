// Take screenshots of pages with the Chrome that is installed on this computer.
//
//   node tools/capture.mjs <shots.json> <output folder>
//
// shots.json is a list of { name, url, width, height, wait, steps }.
// url is an address, or the path of a file counted from the folder the command is run in (tools/share.html).
// steps is an optional list of { click: "css selector" } | { clickAt: [x, y] } | { key: "Enter" } | { wait: ms } | { shot: "suffix" }.
// One picture <name>.png is saved at the end of each entry, plus one per "shot" step.
import { chromium } from 'playwright-core'
import { mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const shots = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const out = process.argv[3]
mkdirSync(out, { recursive: true })

const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: [ '--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11', '--enable-unsafe-webgpu', '--mute-audio', '--hide-scrollbars' ]
})

for(const shot of shots)
{
    const context = await browser.newContext({
        viewport: { width: shot.width || 1600, height: shot.height || 900 },
        deviceScaleFactor: shot.scale || 1,
        isMobile: !!shot.mobile,
        hasTouch: !!shot.mobile,
        colorScheme: 'light'
    })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (error) => errors.push(String(error).slice(0, 200)))
    page.on('console', (message) => { if(message.type() === 'error') errors.push(message.text().slice(0, 200)) })

    try
    {
        const url = /^[a-z][a-z0-9+.-]+:/i.test(shot.url) ? shot.url : pathToFileURL(resolve(shot.url)).href
        await page.goto(url, { waitUntil: 'load', timeout: 60000 })
        await page.waitForTimeout(shot.wait ?? 3000)

        for(const step of shot.steps || [])
        {
            if(step.click) await page.click(step.click, { timeout: 15000 })
            if(step.clickAt) await page.mouse.click(step.clickAt[0], step.clickAt[1])
            if(step.key) await page.keyboard.press(step.key)
            if(step.eval) await page.evaluate(step.eval)
            if(step.wait) await page.waitForTimeout(step.wait)
            if(step.shot) await page.screenshot({ path: join(out, `${shot.name}-${step.shot}.png`), fullPage: !!step.full })
        }

        await page.screenshot({ path: join(out, `${shot.name}.png`), fullPage: !!shot.full })
        console.log(`ok  ${shot.name}${errors.length ? `  (${errors.length} console errors, first: ${errors[0]})` : ''}`)
    }
    catch(error)
    {
        console.log(`FAIL ${shot.name}: ${String(error).slice(0, 300)}`)
    }
    await context.close()
}

await browser.close()
