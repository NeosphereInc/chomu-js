# chomu

[Chomu](https://chomu.ai) is low-latency multiplayer infrastructure for games and AI agents. Create rooms, connect players and exchange real-time game data at scale.

Use the JavaScript SDK in the browser to create a room and invite a second player by room ID or by a short room code. Chomu relays each message to the other players in the room. Your game decides what the message means.

## Links

- [Home page](https://chomu.ai/home/): sign in, create a project and copy its key.
- [Demo](https://chomu.ai/home/demo/): Tugshot, an online arena game made with Godot. It runs in the browser.
- [Two-player demo](https://chomu.ai/home/demo/dots/): two dots in one room, with its source in the page.
- [Quickstart](https://chomu.ai/home/quickstart/): your first room, step by step.
- [llms.txt](https://chomu.ai/llms.txt): a guide to every Chomu page, for AI agents.
- [skill.md](https://chomu.ai/skill.md): teaches a coding agent to add Chomu to a game.

## Import the SDK

Import it straight from chomu.ai in a module script. No build step is needed.

```js
import { Chomu, relayed } from 'https://chomu.ai/sdk/chomu-0.4.0.js';
```

## Example

Sign in at [chomu.ai](https://chomu.ai) and copy your project key from the Keys panel.

```js
import { Chomu, relayed } from 'https://chomu.ai/sdk/chomu-0.4.0.js';

const chomu = new Chomu({ projectKey: 'pk_your_project_key' });
const invite = new URL(location.href);
const roomId = invite.searchParams.get('room');

function onFrame(channel, bytes) {
  if (channel === 1) {
    const { player, payload } = relayed(bytes);
    console.log(`Player ${player} says`, new TextDecoder().decode(payload));
  }
}

const room = roomId ? await chomu.joinRoom(roomId, { onFrame }) : await chomu.createRoom({ onFrame });
invite.searchParams.set('room', room.id);
console.log('Open this link in a private window or another browser:', invite.href);
await room.send(1, new TextEncoder().encode('Hello!'));
```

The first request gets the browser a player token, which makes it one player of your game. The SDK keeps that player's token in the browser's storage, so every tab of one browser is the same player. To test several players in one browser, pass `storage: sessionStorage` to `new Chomu`, so each tab is its own player and keeps it across a reload.

Every room has a code for friends, such as `K7R 4MX`. `room.code` is its six characters. A code works while its room is open, and is easy to read out. Show it in two groups of three. In the rare case that a room has no code, `room.code` is null and `room.id` still works. `joinRoom` takes a room ID or a code, as the player typed it: capitals, spaces and dashes don't matter. A code belongs to one game.

```js
if (room.code) console.log('Room code:', `${room.code.slice(0, 3)} ${room.code.slice(3)}`);
const friend = await chomu.joinRoom('k7r 4mx', { onFrame });
```

`joinRoom` rejects when the player cannot join. A room that has ended gives `error.status` 404 and `error.code` 6, and so does a code that leads to no open room. A full room gives `error.code` 5. An address that tries many wrong codes has to wait a minute: a join by code then gives `error.status` 429 and a message the player can read. A join by room ID is not affected.

`room.listPlayers()` lists everyone in the room, this player included, with each player's `id`, `name` (null without one) and `ping`. The ping is that player's round trip to the Chomu server in whole milliseconds, not the delay between two players. The call rejects if the connection closes or no answer comes within 5 seconds.

```js
for (const { id, name, ping } of await room.listPlayers()) {
  console.log(name ?? id, `${ping} ms`);
}
```

The JavaScript SDK requires a browser with WebTransport support. Use Chrome, Edge, Firefox, or Safari 26.4 or later. The [quickstart](https://chomu.ai/home/quickstart/) covers presence, reconnecting and leaving.
