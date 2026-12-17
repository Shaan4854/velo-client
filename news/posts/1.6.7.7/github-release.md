## Velo Client 1.6.7.7

This update fixes cosmetics that did not show up for other players. A cape, bodywear or emote equipped in the Locker now reaches the game and the people around you, name styles that were being dropped now come through, and the client talks to the server far less, so a long session no longer eats through the daily allowance.

**Fixed**
- A cape, bodywear or an emote you equip in the Locker now shows up for the players around you.
- Name styles that were being dropped on the way now come through.
- The client asks the server for far less: with the live connection open the timer poll is only a safety net, and when the connection is down it slows down instead of hammering a server that is already struggling.
- Shared notes no longer retry every tick on a server that has no notes route; they wait between tries, then settle to every five minutes.
- The launcher backs off when a connection fails instead of retrying at a fixed pace.

Downloads: https://velo-client.com
