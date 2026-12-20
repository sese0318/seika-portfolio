# Seika Karamatsu portfolio

Two things live in this repository.

| Part | Folder | What it is |
|---|---|---|
| Plain page | `site/` | One static HTML page with the work, research, experience and contact links. It loads none of the 3D code, so it opens in seconds on any device. |
| 3D world | `sources/`, `static/` | A small world you drive through, built on [folio-2025 by Bruno Simon](https://github.com/brunosimon/folio-2025) (MIT). It is served under `/world/` and reached from a button on the plain page. |

The plain page is the front door. Browsers that cannot draw the 3D world never see the button.

## Commands

```
npm run site         look at the plain page while editing it   http://127.0.0.1:4173/
npm run dev          the 3D world with the Vite dev server
npm run build:site   build only the plain page into dist/
npm run build        build the plain page and the 3D world (dist/ and dist/world/)
npm run serve        look at the built result                  http://127.0.0.1:4174/
```

The site is published at https://seika-karamatsu.vercel.app/ (Vercel project `seika-karamatsu`), with the 3D world under `/world/`. To publish it again after a change:

```
node tools/deploy.mjs            build the plain page and publish it
node tools/deploy.mjs --world    build the plain page and the 3D world and publish both
add --preview to either one     publish to a preview address only
```

Without `--world` only the built plain page is uploaded, and `tools/deploy.mjs` refuses to upload a build that contains the 3D world.

`site/config.js` holds two switches. `world` is set by the build. `contactEndpoint` is the form service address, and the contact form stays hidden while it is empty.

## Where to change things

| To change | Edit |
|---|---|
| Text, order and links on the plain page | `site/index.html` |
| Work pictures on the plain page | `site/assets/work/` (WebP, 1280 by 720 and 640 by 360) |
| The picture shown when the link is shared | `tools/share.html`, then `node tools/capture.mjs tools/share.shots.json site/assets` |
| Projects, research entries and links inside the 3D world | `sources/data/` |

## Credits and licences

- The 3D world is built on folio-2025 by Bruno Simon. His code is under the MIT License, see `license.md`, which keeps his copyright line. The models and the world design are his as well.
- Music by Kounine, released under CC0 (`static/sounds/musics/license.md`).
- Fonts are Nunito and Amatic SC under the SIL Open Font License (licence texts sit next to the font files).
- Text and pictures about Seika Karamatsu's own work belong to her and are not covered by the MIT License.

## What was left out of the import on purpose

`tools/import_upstream.py` is the record. In short: the `resources` folder, every sound effect and WAV master, the Pally font, the original author's project and lab pictures, his share image, favicons and career labels, flag pictures, seasonal promotion assets and the time machine screens. None of these may be added back.
