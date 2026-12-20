// Entries shown in the lab area
//
// Each entry is an object with these fields
//   title       Text of the title, a string or a list of lines. It has to be unique (it is also the key of the "lab" achievement)
//   url         Address opened by the "open" action, shown without its https:// part. An empty string shows no address and opens nothing
//   image       File name of static/lab/images/, extension included, 960 by 540 pixels (16 by 9)
//   imageMini   File name of static/lab/images/, extension included, 240 by 136 pixels (small picture of the scroller)
//
// A name that ends with .ktx is loaded as a KTX2 texture, any other name (PNG, JPG, WebP) as a normal picture
// Use one kind and one size for all the main pictures, they are copied into the same texture
//
// The lab holds the eleven MIT xPRO AI+X industry projects. The title cards are made by tools/make_world_pictures.mjs
import aix from './aixProjects.js'

export default aix.map((project, index) =>
{
    const number = String(index + 1).padStart(2, '0')
    return {
        title: project.partner,
        url: '',
        image: `aix-${number}.webp`,
        imageMini: `aix-${number}-mini.webp`
    }
})
