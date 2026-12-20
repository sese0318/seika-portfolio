import restart from 'vite-plugin-restart'
import wasm from 'vite-plugin-wasm'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { nodePolyfills } from 'vite-plugin-node-polyfills'

// Build time values. They are set here and not in an env file, so a build gives the same result on every computer.
// Each value reaches the code as a string. An empty string means "off" or "use the default".
const env = {
    VITE_COMPRESSED: '1', // Compressed models (-compressed.glb) and textures (.ktx)
    VITE_MUSIC: '1', // Music playlist starts with the world
    VITE_PLAYER_SPAWN: 'landing', // Name of the respawn where the player starts
    VITE_DAY_CYCLE_PROGRESS: '', // Number from 0 to 1 to freeze the time of the day, empty for the normal cycle
    VITE_YEAR_CYCLE_PROGRESS: '', // Number from 0 to 1 to freeze the season, empty for the normal cycle
    VITE_GAME_PUBLIC: '', // Not empty exposes the game as window.game (for debugging only)
    VITE_LOG: '', // Not empty prints the console banner
}

const define = {}
for(const name in env)
    define[`import.meta.env.${name}`] = JSON.stringify(env[name])

export default {
    root: 'sources/', // Sources files (typically where index.html is)
    envDir: false, // No env file is read, see the values above
    publicDir: '../static/', // Path from "root" to static assets (files that are served as they are)
    base: './', // Public path (what's after the domain)
    define,
    server:
    {
        // https: true,
        host: true, // Open to local network and display URL
        open: false // Do not open a browser
    },
    build:
    {
        outDir: '../dist', // Output in the dist/ folder
        emptyOutDir: true, // Empty the folder first
        sourcemap: false // Add sourcemap
    },
    plugins:
    [
        wasm(),
        restart({ restart: [ '../static/**', ] }), // Restart server on static file change
        nodePolyfills(),
        // basicSsl()
    ]
}
