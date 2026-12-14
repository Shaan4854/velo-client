## Velo Client 1.6.7.6

A small fix for the shared notes.

**Fixed**
- When a server could not answer the notes request (a server with no notes route, for example), the client asked again on every tick, about once a second, for as long as the game stayed on that server. It now waits between tries: 5 s, 10 s, 20 s, 40 s, 80 s, 160 s, then every 5 minutes. One successful answer clears it, and the normal 90 s refresh is unchanged.

Downloads: https://velo-client.com
