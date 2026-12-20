import * as THREE from 'three/webgpu'
import { Howl, Howler } from 'howler'
import { Game } from './Game.js'
import { remap, remapClamp, clamp } from './utilities/maths.js'
import gsap from 'gsap'
import { Events } from './Events.js'

// Groups of sounds by name
// A group that was never registered is created empty on the first request, so playing it does nothing instead of throwing
class Groups extends Map
{
    get(name)
    {
        if(!this.has(name))
            this.set(name, this.create())

        return super.get(name)
    }

    create()
    {
        const group = {}
        group.items = []
        group.lastPlayedId = -1
        group.playRandomNext = (...parameters) =>
        {
            if(!group.items.length)
                return

            const delta = 1 + Math.floor(Math.random() * (group.items.length - 2))
            const id = (group.lastPlayedId + delta) % group.items.length

            const item = group.items[id]
            item.play(...parameters)
        }
        group.play = (...parameters) =>
        {
            if(!group.items.length)
                return

            const id = (group.lastPlayedId + 1) % group.items.length

            const item = group.items[id]
            item.play(...parameters)
        }

        return group
    }
}

export class Audio
{
    constructor()
    {
        this.game = Game.getInstance()

        this.initiated = false
        this.groups = new Groups()
        this.events = new Events()

        this.setMute()

        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        }, 14)
    }

    init()
    {
        this.initiated = true

        this.setPlaylist()
        this.setAmbiants()
        this.setOneOffs()

        // Play all autoplays that didn't start because not initated
        this.groups.forEach((group, name) =>
        {
            for(const item of group.items)
            {
                if(item.autoplay && !item.playing)
                    item.play()
            }
        })
    }

    // Registers a sound effect
    // The sound effects of the original project are not in this repository, so every effect is registered without a path for now
    // Without a path the sound is silent (nothing is loaded and nothing is played), with a path (a file of static/) it plays as before
    register(options = {})
    {
        // Group
        const groupName = options.group ?? 'all'
        const group = this.groups.get(groupName)

        const item = {}
        item.howl = null

        if(options.path)
        {
            item.howl = new Howl({
                src: [ options.path ],
                pool: 2,
                autoplay: (this.initiated && options.autoplay) ?? false,
                loop: options.loop ?? false,
                volume: options.volume ?? 0.5,
                preload: options.preload ?? true,
                onloaderror: () =>
                {
                    console.error(`Audio > Load error > ${options.path}`, options)
                },
                onend: () =>
                {
                    item.playing = false
                }
            })
        }
        item.positions = options.positions ?? null
        if(item.positions !== null && !(item.positions instanceof Array))
            item.positions = [ item.positions ]
        item.distanceFade = options.distanceFade ?? null
        item.rate = options.rate ?? 1
        item.volume = options.volume ?? 0.5
        item.antiSpam = options.antiSpam ?? 0.1
        item.lastPlay = -Infinity
        item.onPlaying = options.onPlaying ?? null
        item.onPlay = options.onPlay ?? null
        item.loaded = options.preload ?? true
        item.autoplay = options.autoplay ?? false
        item.playing = (this.initiated && options.autoplay) ?? false
        item.id = group.items.length

        item.play = (...parameters) =>
        {
            if(!this.initiated)
            {
                return
            }

            // Silent
            if(!item.howl)
                return

            // Load
            if(!item.loaded)
            {
                item.loaded = true
                item.howl.load()
            }

            // Anti spam
            if(item.antiSpam)
            {
                if(this.game.ticker.elapsed - item.lastPlay < item.antiSpam)
                    return
            }

            // Play binding
            if(typeof item.onPlay === 'function')
                item.onPlay(item, ...parameters)
                
            // Play
            item.howl.play()

            // Save last play for anti spam
            item.lastPlay = this.game.ticker.elapsed
            item.playing = true

            // Save for group
            group.lastPlayedId = item.id
        }

        group.items.push(item)

        return item
    }

    setPlaylist()
    {
        this.playlist = {}
        this.playlist.songs = [
            {
                path: 'sounds/musics/track-1.mp3',
                name: 'Track 1'
            },
            {
                path: 'sounds/musics/track-2.mp3',
                name: 'Track 2'
            },
            {
                path: 'sounds/musics/track-3.mp3',
                name: 'Track 3'
            },
        ]
        this.playlist.index = (Math.floor(Date.now() / 1000 / 60 / 3) % this.playlist.songs.length) // Different music every X minutes
        // this.playlist.index = -1 // Different music every X minutes
        this.playlist.current = null
        this.playlist.switching = false

        for(const song of this.playlist.songs)
        {
            song.loaded = false
            song.sound = new Howl({
                src: [ song.path ],
                pool: 0,
                autoplay: false,
                loop: false,
                preload: false,
                volume: 0.2,
                onend: () =>
                {
                    this.playlist.next()
                }
            })
        }

        this.playlist.next = () =>
        {
            if(this.playlist.switching)
                return

            this.playlist.switching = true

            // Disc change sound
            this.game.audio.groups.get('discChange').play()

            // Old one
            if(this.playlist.current)
            {
                this.playlist.current.sound.stop()
            }
            
            gsap.delayedCall(3, () =>
            {
                this.playlist.index++

                if(this.playlist.index >= this.playlist.songs.length)
                    this.playlist.index = 0

                // New one
                this.playlist.current = this.playlist.songs[this.playlist.index]

                if(!this.playlist.current.loaded)
                {
                    this.playlist.current.sound.load()
                }

                this.playlist.current.sound.play()

                // Notification
                const html = /* html */`
                    <div class="top">
                        <div class="title">Now playing<br /><span class="song-name">${this.playlist.current.name}</span></div>
                        <div class="music-note-icon"></div>
                    </div>
                `

                this.game.notifications.show(
                    html,
                    'song',
                    5,
                    // () => {
                    // }
                )
                
                this.playlist.switching = false
            })
        }

        this.playlist.play = () =>
        {
            this.playlist.current = this.playlist.songs[this.playlist.index]

            if(!this.playlist.current.loaded)
            {
                this.playlist.current.sound.load()
            }

            this.playlist.current.sound.play()
        }

        if(import.meta.env.VITE_MUSIC)
        {
            this.playlist.play()
        }
    }

    setAmbiants()
    {
        const getRandomDirection = (distance = 30) =>
        {
            return new THREE.Vector3(
                this.game.view.focusPoint.position.x + ((Math.random() < 0.5) ? distance : - distance),
                this.game.view.focusPoint.position.y,
                this.game.view.focusPoint.position.z + ((Math.random() < 0.5) ? distance : - distance)
            )
        }
        
        // Birds tweets
        {
            // Paths of the sound files (none for now)
            const tweetsPaths = []

            const tweets = []
            for(const path of tweetsPaths)
                tweets.push(
                    this.register({
                        group: 'birdTweet',
                        path: path,
                        autoplay: false,
                        loop: false,
                        volume: 0.3,
                        positions: new THREE.Vector3(),
                        onPlay: (item) =>
                        {
                            item.volume = 0.2 + Math.random() * 0.3
                            item.rate = 1 + Math.random() * 0.7
                            item.positions[0].copy(getRandomDirection())
                        }
                    })
                )


            const tryPlay = () =>
            {
                // Chance to trigger
                if(!this.game.dayCycles.intervalEvents.get('night').inInterval && Math.random() < 0.5)
                {
                    const sound = tweets[Math.floor(Math.random() * tweets.length)]
                    sound.play()
                }

                // Wait before trying again
                gsap.delayedCall(0.5 + Math.random() * 5, tryPlay)
            }

            if(tweets.length)
                tryPlay()
        }
        
        // Owl
        {
            const sound = this.register({
                group: 'owl',
                autoplay: false,
                loop: false,
                volume: 0.3,
                positions: new THREE.Vector3(),
                onPlay: (item) =>
                {
                    item.volume = 0.2 + Math.random() * 0.25
                    item.rate = 1 + Math.random() * 0.3
                    item.positions[0].copy(getRandomDirection())
                }
            })

            const tryPlay = () =>
            {
                // Chance to trigger
                if(this.game.dayCycles.intervalEvents.get('night').inInterval && Math.random() < 0.5)
                {
                    sound.play()
                }

                // Wait before trying again
                gsap.delayedCall(30 + Math.random() * 60, tryPlay)
            }
            gsap.delayedCall(30 + Math.random() * 60, tryPlay)
        }

        // Rooster
        {
            const sound = this.register({
                group: 'rooster',
                autoplay: false,
                loop: false,
                volume: 0.1,
                positions: new THREE.Vector3(),
                onPlay: (item) =>
                {   
                    item.volume = 0.1 + Math.random() * 0.2
                    item.positions[0].copy(getRandomDirection())
                }
            })

            this.game.dayCycles.events.on('night', (inInterval) =>
            {
                if(!inInterval)
                    sound.play()
            })
        }

        // Wolf
        {
            const sound = this.register({
                group: 'wolf',
                autoplay: false,
                loop: false,
                volume: 0.1,
                positions: new THREE.Vector3(),
                onPlay: (item) =>
                {   
                    item.volume = 0.1 + Math.random() * 0.2
                    item.positions[0].copy(getRandomDirection())
                }
            })

            this.game.dayCycles.events.on('deepNight', (inInterval) =>
            {
                if(inInterval)
                    sound.play()
            })
        }

        // Crickets
        {
            const sound = this.register({
                group: 'crickets',
                autoplay: true,
                loop: true,
                volume: this.game.dayCycles.intervalEvents.get('night').inInterval ? 0.65 : 0
            })

            this.game.dayCycles.events.on('night', (inInterval) =>
            {
                gsap.to(sound, { volume: inInterval ? 0.65 : 0, duration: 15, overwrite: true })
            })
        }

        // Jingle bells
        this.register({
            group: 'jingleBells',
            autoplay: true,
            loop: true,
            volume: 0,
            onPlaying: (item) =>
            {
                const sine = Math.sin(this.game.ticker.elapsedScaled * 0.1) * 0.5 + 0.5
                const targetVolume = Math.max(0, this.game.weather.snow.value) * 0.35 * sine

                const easing = targetVolume > item.volume ? 0.005 : 0.05
                item.volume += (targetVolume - item.volume) * this.game.ticker.deltaScaled * easing
            }
        })

        // Rain
        this.register({
            group: 'rain',
            autoplay: true,
            loop: true,
            volume: 0,
            onPlaying: (item) =>
            {
                const snowAttenuation = remapClamp(this.game.weather.snow.value, 0, 0.6, 1, 0)
                const rainVolume = remapClamp(this.game.weather.rain.value, 0.1, 0.6, 0, 1)
                item.volume = rainVolume * snowAttenuation
            }
        })

        // Wind
        this.register({
            group: 'wind',
            autoplay: true,
            loop: true,
            volume: 0,
            onPlaying: (item) =>
            {
                item.volume = Math.pow(remapClamp(this.game.weather.wind.value, 0.3, 1, 0, 1), 3) * 0.7
            }
        })

        // Waves
        this.register({
            group: 'waves',
            autoplay: true,
            loop: true,
            volume: 0,
            onPlaying: (item) =>
            {
                const distanceToSide = Math.min(
                    this.game.terrain.size / 2 - Math.abs(this.game.player.position.x),
                    this.game.terrain.size / 2 - Math.abs(this.game.player.position.z)
                )
                item.volume = Math.pow(remapClamp(distanceToSide, 0, 40, 1, 0.1), 2) * 0.7
            }
        })

        // Oven fire (Project Area + Cookie Area)
        {
            const positions = []
            const cookieSpawner = this.game.world.areas?.cookie?.references.items.get('spawner')?.[0]
            const projectsOven = this.game.world.areas?.projects?.references.items.get('oven')?.[0]

            if(cookieSpawner)
                positions.push(cookieSpawner.position)
            if(projectsOven)
                positions.push(projectsOven.position)

            if(positions.length)
            {
                this.game.audio.register({
                    group: 'ovenFire',
                    autoplay: true,
                    loop: true,
                    volume: 0.8,
                    positions: positions,
                    distanceFade: 13,
                })
            }
        }

        // Campfire (Lab Area + Bonfire Area)
        {
            const positions = []
            const labFire = this.game.world.areas?.lab?.references.items.get('fire')?.[0]

            if(labFire)
                positions.push(labFire.position)

            if(positions.length)
            {
                this.game.audio.register({
                    group: 'campfire',
                    autoplay: true,
                    loop: true,
                    volume: 1,
                    positions: positions,
                    distanceFade: 13,
                })
            }
        }
    }

    setOneOffs()
    {
        this.register({
            group: 'discChange',
            autoplay: false,
            loop: false,
            volume: 0.3,
        })
        
        this.register({
            group: 'slide',
            autoplay: false,
            volume: 0.18
        })

        this.register({
            group: 'click',
            autoplay: false,
            volume: 0.25,
            onPlay: (item, isOpen = true) =>
            {
                item.rate = isOpen ? 1 : 0.6
            }
        })

        this.register({
            group: 'assemble',
            autoplay: false,
            volume: 0.3
        })

        // Hits default
        {
            // Sound files and their base volume, as [ path, volume ] (none for now)
            const paths = []

            for(const [path, baseVolume] of paths)
            {
                this.register({
                    group: 'hitDefault',
                    path: path,
                    autoplay: false,
                    volume: baseVolume,
                    antiSpam: 0.1,
                    positions: new THREE.Vector3(),
                    distanceFade: 20,
                    onPlay: (item, force, position) =>
                    {
                        item.positions[0].copy(position)
                        const forceVolume = remapClamp(force, 0, 200, 0, 1)
                        item.volume = baseVolume * forceVolume
                        item.rate = 0.9 + Math.random() * 0.2
                    }
                })
            }
        }

        // Hits bricks
        {
            // Sound files and their base volume, as [ path, volume ] (none for now)
            const paths = []

            for(const [path, baseVolume] of paths)
            {
                this.register({
                    group: 'hitBrick',
                    path: path,
                    autoplay: false,
                    volume: baseVolume,
                    antiSpam: 0.1,
                    positions: new THREE.Vector3(),
                    distanceFade: 20,
                    onPlay: (item, force, position) =>
                    {
                        item.positions[0].copy(position)
                        item.volume = baseVolume * Math.pow(remapClamp(force, 5, 20, 0, 1), 2)
                        item.rate = 0.9 + Math.random() * 0.2
                    }
                })
            }
        }

        // Hits metal
        {
            // Sound files and their base volume, as [ path, volume ] (none for now)
            const paths = []

            for(const [path, baseVolume] of paths)
            {
                this.register({
                    group: 'hitMetal',
                    path: path,
                    autoplay: false,
                    volume: baseVolume,
                    antiSpam: 0.1,
                    positions: new THREE.Vector3(),
                    distanceFade: 20,
                    onPlay: (item, force, position) =>
                    {
                        item.positions[0].copy(position)
                        item.volume = baseVolume * Math.pow(remapClamp(force, 5, 20, 0, 1), 2)
                        item.rate = 0.9 + Math.random() * 0.2
                    }
                })
            }
        }
    }

    setMute()
    {
        this.mute = {}

        this.mute.active = false

        this.mute.toggle = () =>
        {
            if(this.mute.active)
                this.mute.deactivate()
            else
                this.mute.activate()
        }

        this.mute.activate = () =>
        {
            if(this.mute.active)
                return
            
            Howler.mute(true)
            this.mute.active = true
            localStorage.setItem('soundToggle', '1')
            document.documentElement.classList.add('is-audio-muted')
            this.events.trigger('muteChange', [ true ])
        }

        this.mute.deactivate = () =>
        {
            if(!this.mute.active)
                return
            
            Howler.mute(false)
            this.mute.active = false
            localStorage.setItem('soundToggle', '0')
            document.documentElement.classList.remove('is-audio-muted')
            this.events.trigger('muteChange', [ false ])
        }

        // From local storage
        const soundToggleLocal = localStorage.getItem('soundToggle')
        if(soundToggleLocal !== null && soundToggleLocal === '1')
            this.mute.activate()

        // Inputs keyboard
        this.game.inputs.addActions([
            { name: 'mute', categories: [ 'intro', 'modal', 'menu', 'racing', 'cinematic', 'wandering' ], keys: [ 'Keyboard.l' ] },
        ])
        this.game.inputs.events.on('mute', (action) =>
        {
            if(action.active)
                this.mute.toggle()
        })

        // Tab focus / blur
        window.addEventListener('blur', () =>
        {
            Howler.mute(true)

            if(this.playlist?.current)
                this.playlist.current.sound.pause()
        })

        window.addEventListener('focus', () =>
        {
            if(!this.mute.active)
            {
                Howler.mute(false)

                if(this.playlist?.current)
                    this.playlist.current.sound.play()
            }
        })

    }

    update()
    {
        this.globalRate = this.game.time.scale / this.game.time.defaultScale
        this.groups.forEach((group) =>
        {
            for(const item of group.items)
            {
                // Silent
                if(!item.howl)
                    continue

                // Apply tick binding
                if(typeof item.onPlaying === 'function')
                {
                    item.onPlaying(item)
                }

                // Positional and distance fade
                let distanceFadeMultiplier = 1
                if(item.positions && item.howl.playing())
                {
                    let closestDistance = Infinity
                    let closestPosition = null

                    for(const position of item.positions)
                    {
                        const distance = position.distanceTo(this.game.view.focusPoint.position)

                        if(distance < closestDistance)
                        {
                            closestDistance = distance
                            closestPosition = position
                        }
                    }

                    const cameraRelativePosition = closestPosition.clone()
                    cameraRelativePosition.applyMatrix4(this.game.view.camera.matrixWorldInverse)
                    cameraRelativePosition.normalize()
                    cameraRelativePosition.z *= 0.1

                    if(item.distanceFade)
                    {
                        distanceFadeMultiplier = remapClamp(closestDistance, 0, item.distanceFade, 1, 0)
                    }

                    if(distanceFadeMultiplier > 0)
                        item.howl.pos(cameraRelativePosition.x, cameraRelativePosition.y, cameraRelativePosition.z)
                }

                // Rate (apply global too)
                item.howl.rate(clamp(item.rate * this.globalRate, 0.5, 4))

                // Volume
                const volume = item.volume * distanceFadeMultiplier
                item.howl.volume(item.volume * distanceFadeMultiplier)

                item.howl.mute(volume < 0.01)
            }
        })
    }
}
