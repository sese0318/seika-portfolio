import { Events } from './Events.js'

// There is no server behind this site
// This class only keeps the interface of the original one, so the code that listens to a server keeps working
// It never connects, never sends anything and never marks the page as offline
export class Server
{
    constructor()
    {
        this.connected = false
        this.initData = null
        this.events = new Events()
    }

    start()
    {
    }

    send()
    {
        return false
    }
}
