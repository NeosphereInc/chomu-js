# chomu

[Chomu](https://chomu.ai) is low-latency multiplayer infrastructure for games and AI agents. Create rooms, connect players and exchange real-time game data at scale.

Use the JavaScript SDK in the browser to create a room and invite a second player by room ID. Chomu relays each message to the other players in the room. Your game decides what the message means.

## Import the SDK

Import it straight from chomu.ai in a module script. No build step is needed.

```js
import { Chomu, relayed } from 'https://chomu.ai/sdk/chomu-0.3.2.js';
```

## Example

Sign in at [chomu.ai](https://chomu.ai) and copy your project key from the Keys panel.

```js
import { Chomu, relayed } from 'https://chomu.ai/sdk/chomu-0.3.2.js';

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

The first request registers the browser as one player of your game. The SDK keeps that player's token in the browser's storage, so every tab of one browser is the same player. To test several players in one browser, pass `storage: sessionStorage` to `new Chomu`, so each tab is its own player and keeps it across a reload.

`joinRoom` rejects when the player cannot join. A room that has ended gives `error.status` 404 and `error.code` 6. A full room gives `error.code` 5.

The JavaScript SDK requires a browser with WebTransport support. Use Chrome, Edge, Firefox, or Safari 26.4 or later. The [quickstart](https://chomu.ai/home/quickstart/) covers presence, reconnecting and leaving.
