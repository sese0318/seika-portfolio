// Projects shown in the projects area
//
// Each entry is an object with these fields
//   title          Text of the main title, a string or a list of lines. It has to be unique (it is also the key of the "projects" achievement)
//   titleSmall     Text shown on the previous and next signs, a string or a list of lines
//   url            Address opened by the "open" action, shown without its https:// part. An empty string shows no address and opens nothing
//   attributes     Object with the optional keys role, at and with. Each value is a string or a list of lines
//   distinctions   List with 0 to 3 names among 'awwwards', 'cssda' and 'fwa' (award badges of the model). Keep it empty, the badges are removed from the model
//   images         List of 1 to 5 file names of static/projects/images/, extension included
//
// Pictures are 960 by 540 pixels (16 by 9). A name that ends with .ktx is loaded as a KTX2 texture, any other name (PNG, JPG, WebP) as a normal picture
// Use one kind and one size for all the pictures, they are copied into the same texture
//
// The text follows the plain page (site/index.html). Team members are not named.
export default [
    {
        title: 'StarLens',
        titleSmall: 'StarLens',
        url: 'https://starlens-neural-observatory.vercel.app',
        attributes: {
            role: [ 'Pitch visuals', 'and 3D viewers' ],
            at: [ 'East v West', 'AllStar Hack 2026' ],
            with: 'Team of three',
        },
        distinctions: [],
        images: [ 'starlens.webp' ]
    },
    {
        title: 'RIDGELINE',
        titleSmall: 'RIDGELINE',
        url: '',
        attributes: {
            role: [ 'Phone screens, 3D', 'terrain and slides' ],
            at: [ 'Code Metal', 'Forge Hackathon' ],
            with: 'Team of four',
        },
        distinctions: [],
        images: [ 'ridgeline.webp' ]
    },
    {
        title: 'Synapse Reflex',
        titleSmall: [ 'Synapse', 'Reflex' ],
        url: 'https://silver-verse-883.higgsfield.gg/',
        attributes: {
            role: 'Solo project',
            with: 'Higgsfield Games',
        },
        distinctions: [],
        images: [ 'synapse-reflex.webp' ]
    },
    {
        title: [ 'Retinal Vessel', 'Segmentation' ],
        titleSmall: [ 'Retinal', 'Vessels' ],
        url: '',
        attributes: {
            role: [ 'Research, slides', 'and final talk' ],
            at: [ 'MIT xPRO AI+X', 'Novo Nordisk' ],
            with: 'Team project',
        },
        distinctions: [],
        images: [ 'retina.webp' ]
    },
    {
        title: 'NEURONESE',
        titleSmall: 'NEURONESE',
        url: 'https://neuronese-proto.vercel.app',
        attributes: {
            role: 'Solo project',
            at: 'Sundai Hack 150',
        },
        distinctions: [],
        images: [ 'neuronese.webp' ]
    },
]
