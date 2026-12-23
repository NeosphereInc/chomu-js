// Run with node --test test/chomu.test.mjs. All connections are mocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as sdk from '../chomu.js';

const grant = {
  url: 'https://host.test', ticket: '', player: '18446744073709551615', session: '1:1',
};
const allocator = 'https://api.chomu.ai';

// Players' tokens are kept per project key for the module's life, so each
// test uses its own project key.
let projects = 0;
const projectKey = () => `pk_test_${++projects}`;

// The join answer and first presence frame arrive in the same chunk.
function installHost(...answers) {
  const frames = [];
  const inputs = [];
  globalThis.WebTransport = class {
    ready = Promise.resolve();
    closed = new Promise((resolve) => { this.close = resolve; });
    datagrams = {
      readable: new ReadableStream({ start: (c) => c.enqueue(Uint8Array.of(3, 4)) }),
      writable: new WritableStream({ write: (bytes) => inputs.push([...bytes]) }),
    };
    async createBidirectionalStream() {
      const answer = answers.shift() ?? 0;
      if (answer !== 0) this.close({ closeCode: answer });
      return {
        readable: new ReadableStream({ start: (c) => c.enqueue(Uint8Array.of(answer, 2, 0, 0, 0, 255, 7)) }),
        writable: new WritableStream({ write: (bytes) => frames.push([...bytes]) }),
      };
    }
  };
  return { frames, inputs };
}

// The mock Chomu API. Each registration gets the next token. Ticket and room
// calls get the given answers in order and are recorded with their token.
function mockAllocator(t, ...answers) {
  const requests = [];
  const registrations = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const headers = new Headers(options.headers);
    assert.equal(options.method, 'POST');
    assert.equal(headers.get('product'), 'chomu');
    if (url.endsWith('/chomu/player')) {
      assert.equal(headers.get('authorization'), null);
      registrations.push(JSON.parse(options.body));
      return Response.json({ token: `guest-${registrations.length}` }, { status: 201 });
    }
    const next = answers[requests.length];
    assert.notEqual(next, undefined, 'unexpected request');
    requests.push({
      url, body: JSON.parse(options.body), zone: headers.get('X-Chomu-Time-Zone'), token: headers.get('authorization'),
    });
    if (next === null) return new Response(null, { status: 204 });
    if (next instanceof Response) return next;
    return Response.json(next);
  });
  return Object.assign(requests, { registrations });
}

test('onFrame hears a frame that arrives with the join answer', async (t) => {
  installHost();
  mockAllocator(t, grant);
  const frames = [];
  await sdk.join({ allocator, projectKey: projectKey(), onFrame: (channel, payload) => frames.push([channel, [...payload]]) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(frames, [[255, [7]]]);
});

test('a browser with only createWritable, like Safari, joins and sends datagrams', async (t) => {
  const { inputs } = installHost();
  const Transport = globalThis.WebTransport;
  globalThis.WebTransport = class extends Transport {
    constructor() {
      super();
      const { readable, writable } = this.datagrams;
      this.datagrams = { readable, createWritable: () => writable };
    }
  };
  mockAllocator(t, grant);
  const room = await new sdk.Chomu({ projectKey: projectKey() }).createRoom();
  await room.input(1, Uint8Array.of(8));
  assert.deepEqual(inputs, [[1, 0, 0, 0, 8]]);
});

test('an error in a game handler is reported and later messages still arrive', async (t) => {
  const reported = [];
  globalThis.reportError = (error) => reported.push(error.message);
  t.after(() => delete globalThis.reportError);
  globalThis.WebTransport = class {
    ready = Promise.resolve();
    closed = new Promise(() => {});
    datagrams = {
      readable: new ReadableStream({ start: (c) => [1, 2, 3].forEach((n) => c.enqueue(Uint8Array.of(4, n))) }),
      writable: new WritableStream(),
    };
    async createBidirectionalStream() {
      return {
        readable: new ReadableStream({
          start: (c) => c.enqueue(Uint8Array.of(0, ...[1, 2, 3].flatMap((n) => [2, 0, 0, 0, 5, n]))),
        }),
        writable: new WritableStream(),
      };
    }
  };
  const heard = { frame: [], datagram: [] };
  const failOnFirst = (kind) => (channel, payload) => {
    heard[kind].push([channel, payload[0]]);
    if (payload[0] === 1) throw new Error(`bug in ${kind} handler`);
  };
  await sdk.connect(grant, { onFrame: failOnFirst('frame'), onDatagram: failOnFirst('datagram') });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(heard, { frame: [[5, 1], [5, 2], [5, 3]], datagram: [[4, 1], [4, 2], [4, 3]] });
  assert.deepEqual(reported.sort(), ['bug in datagram handler', 'bug in frame handler']);
});

test('a message must be bytes, on a channel the game may use', async () => {
  const host = installHost();
  const room = await sdk.connect(grant);
  await new Promise((resolve) => setImmediate(resolve));
  host.frames.length = 0;
  for (const payload of ['Hi', Float32Array.of(1.5), new ArrayBuffer(2), [1, 2], undefined]) {
    await assert.rejects(room.send(1, payload), TypeError);
    await assert.rejects(room.input(1, payload), TypeError);
  }
  for (const channel of [-1, 255, 300, 1.5, '1', undefined]) {
    await assert.rejects(room.send(channel, Uint8Array.of(7)), TypeError);
  }
  assert.deepEqual([host.frames, host.inputs], [[], []]);
  await room.send(0, Uint8Array.of(7));
  await room.send(254, new Uint8Array(0));
  assert.deepEqual(host.frames, [[2, 0, 0, 0, 0, 7], [1, 0, 0, 0, 254]]);
});

test('a project key is required', () => {
  for (const options of [undefined, {}, { projectKey: '' }, { projectKey: 7 }]) {
    assert.throws(() => new sdk.Chomu(options), TypeError);
  }
});

test('a room keeps its ID, player and early event handlers across reconnects', async (t) => {
  const host = installHost();
  const requests = mockAllocator(t, grant, grant, grant);
  t.mock.method(Intl, 'DateTimeFormat', () => ({ resolvedOptions: () => ({ timeZone: 'America/Los_Angeles' }) }));
  const key = projectKey();
  const client = new sdk.Chomu({ projectKey: key });
  const frames = [];
  const datagrams = [];
  const options = {
    onFrame: (channel, payload) => frames.push([channel, [...payload]]),
    onDatagram: (channel, payload) => datagrams.push([channel, [...payload]]),
    projectKey: 'another-project', allocator: 'https://other.test', session: '2:2',
  };
  const first = await client.createRoom(options);
  const second = await first.reconnect();
  const third = await second.reconnect();
  for (const room of [first, second, third]) {
    assert.equal(room.id, grant.session);
    assert.equal(room.player, BigInt(grant.player));
  }
  const url = 'https://api.chomu.ai/chomu/ticket';
  const token = 'Bearer guest-1';
  assert.deepEqual(requests.registrations, [{ project_key: key }]);
  assert.deepEqual([...requests], [
    { url, body: {}, zone: 'America/Los_Angeles', token },
    { url, body: { session: grant.session }, zone: null, token },
    { url, body: { session: grant.session }, zone: null, token },
  ]);
  await third.send(5, Uint8Array.of(9));
  await third.input(257, Uint8Array.of(8));
  assert.deepEqual(host.frames.at(-1), [2, 0, 0, 0, 5, 9]);
  assert.deepEqual(host.inputs, [[1, 1, 0, 0, 8]]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(frames, [[255, [7]], [255, [7]], [255, [7]]]);
  assert.deepEqual(datagrams, [[3, [4]], [3, [4]], [3, [4]]]);
  third.close();
  assert.deepEqual(await third.closed, { code: 0, reason: '' });
});

test('a creator cannot select a host and another player joins by room ID alone', async (t) => {
  installHost();
  const requests = mockAllocator(t, grant, { ...grant, player: '2' });
  t.mock.method(Intl, 'DateTimeFormat', () => { throw new Error('unavailable'); });
  const endpoint = 'https://api.example.test';
  const client = new sdk.Chomu({ projectKey: projectKey(), allocator: endpoint });
  const room = await client.createRoom({ host: 'west.example.test' });
  const peer = await client.joinRoom(room.id, {
    host: 'east.example.test', projectKey: 'other', allocator: 'https://other.test', session: '2:2',
  });
  const url = endpoint + '/chomu/ticket';
  assert.deepEqual(requests.map(({ url, body, zone }) => ({ url, body, zone })), [
    { url, body: {}, zone: null },
    { url, body: { session: room.id }, zone: null },
  ]);
  assert.equal(peer.id, room.id);
  assert.equal(peer.player, 2n);
});

test('a low-level ticket request ignores the supplied host and sends the creation time zone', async (t) => {
  const requests = mockAllocator(t, grant);
  t.mock.method(Intl, 'DateTimeFormat', () => ({ resolvedOptions: () => ({ timeZone: 'Europe/Paris' }) }));
  await sdk.requestTicket({ allocator, projectKey: projectKey(), host: 'west.example.test' });
  assert.deepEqual(requests[0].body, {});
  assert.equal(requests[0].zone, 'Europe/Paris');
});

test('an absent or blank room ID cannot open a new room', async (t) => {
  const requests = mockAllocator(t);
  const client = new sdk.Chomu({ projectKey: projectKey() });
  for (const id of [undefined, null, '', '  ', 7]) {
    await assert.rejects(client.joinRoom(id), /room ID/i);
  }
  assert.deepEqual([...requests], []);
  assert.deepEqual(requests.registrations, []);
});

test('only a public create sends a room limit', async (t) => {
  installHost();
  const requests = mockAllocator(t, grant, grant, grant, grant);
  const client = new sdk.Chomu({ projectKey: projectKey() });
  for (const maxPlayers of [undefined, 0, -1, 1.5, '8', null]) {
    await assert.rejects(client.createRoom({ visibility: 'public', maxPlayers }), RangeError);
  }
  await assert.rejects(client.createRoom({ maxPlayers: 8 }), TypeError);
  await assert.rejects(client.createRoom({ visibility: 'typo' }), TypeError);
  for (const maxPlayers of [1, 1_000_000]) {
    await client.createRoom({ visibility: 'public', maxPlayers });
  }
  const publicRoom = await client.createRoom({ visibility: 'public', maxPlayers: 8, host: 'west.test' });
  await publicRoom.reconnect();
  assert.deepEqual(requests.map((r) => r.body), [
    { max_players: 1 }, { max_players: 1_000_000 }, { max_players: 8 }, { session: grant.session },
  ]);
});

test('room discovery returns only shareable fields and follows the opaque cursor', async (t) => {
  const id = '7:18446744073709551615';
  const requests = mockAllocator(t, {
    rooms: [
      { id, name: 'Team: Red', players: 1, max_players: 8, extra: 'private' },
      { id: '7:2', name: null, players: 2, max_players: 4 },
    ],
    cursor: 'page/2',
  }, { rooms: [], cursor: null });
  const client = new sdk.Chomu({ projectKey: projectKey() });
  const first = await client.listRooms();
  const rooms = [
    { id, name: 'Team: Red', players: 1, maxPlayers: 8 }, { id: '7:2', name: null, players: 2, maxPlayers: 4 },
  ];
  assert.deepEqual(first, { rooms, cursor: 'page/2' });
  assert.deepEqual(await client.listRooms({ cursor: first.cursor }), { rooms: [], cursor: null });
  const url = 'https://api.chomu.ai/chomu/rooms';
  const token = 'Bearer guest-1';
  assert.deepEqual([...requests], [
    { url, body: {}, zone: null, token },
    { url, body: { cursor: 'page/2' }, zone: null, token },
  ]);
});

test('names are sent only when applicable, and a reconnect sends the name again', async (t) => {
  installHost();
  const requests = mockAllocator(t, grant, grant, grant, grant);
  const client = new sdk.Chomu({ projectKey: projectKey() });
  await assert.rejects(client.createRoom({ roomName: 'Lobby' }), TypeError);
  const room = await client.createRoom({ visibility: 'public', maxPlayers: 8, roomName: 'Team: Red', playerName: 'Ann' });
  await room.reconnect();
  await client.joinRoom(room.id, { playerName: 'Bo', roomName: 'ignored' });
  await client.matchRoom({ playerName: 'Cy' });
  assert.deepEqual(requests.map((r) => r.body), [
    { max_players: 8, room_name: 'Team: Red', player_name: 'Ann' },
    { session: room.id, player_name: 'Ann' },
    { session: room.id, player_name: 'Bo' },
    { match: true, player_name: 'Cy' },
  ]);
});

test('a player registers once per project key and a new page reuses the token from localStorage', async (t) => {
  installHost();
  const stored = new Map();
  globalThis.localStorage = { getItem: (name) => stored.get(name) ?? null, setItem: (name, value) => stored.set(name, value) };
  t.after(() => delete globalThis.localStorage);
  const requests = mockAllocator(t, grant, { rooms: [], cursor: null }, grant, grant);
  const key = projectKey();
  const other = projectKey();
  const client = new sdk.Chomu({ projectKey: key });
  // Two first calls at once still register only once.
  await Promise.all([client.createRoom(), client.listRooms()]);
  assert.deepEqual([...stored], [[`chomu:player:${key}`, 'guest-1']]);
  // A new page loads the SDK afresh and finds the stored token.
  const page = await import(`../chomu.js?page=${key}`);
  await new page.Chomu({ projectKey: key }).joinRoom(grant.session);
  // Another game is another player.
  await new sdk.Chomu({ projectKey: other }).joinRoom(grant.session);
  assert.deepEqual(requests.registrations, [{ project_key: key }, { project_key: other }]);
  assert.deepEqual(requests.map((r) => r.token), ['Bearer guest-1', 'Bearer guest-1', 'Bearer guest-1', 'Bearer guest-2']);
});

test('each tab keeps its own player across reconnects and reloads', async (t) => {
  installHost();
  const store = () => {
    const items = new Map();
    return { items, getItem: (name) => items.get(name) ?? null, setItem: (name, value) => items.set(name, value) };
  };
  const [one, two] = [store(), store()];
  const requests = mockAllocator(t, grant, grant, grant, grant, grant);
  const key = projectKey();
  await new sdk.Chomu({ projectKey: key, storage: one }).createRoom();
  const room = await new sdk.Chomu({ projectKey: key, storage: two }).joinRoom(grant.session);
  const reconnected = await room.reconnect();
  await reconnected.reconnect();
  // A reloaded tab loads the SDK afresh and finds its own stored token.
  const page = await import(`../chomu.js?tab=${key}`);
  await new page.Chomu({ projectKey: key, storage: one }).joinRoom(grant.session);
  assert.deepEqual(requests.registrations, [{ project_key: key }, { project_key: key }]);
  assert.deepEqual(requests.map((r) => r.token), [
    'Bearer guest-1', 'Bearer guest-2', 'Bearer guest-2', 'Bearer guest-2', 'Bearer guest-1',
  ]);
  assert.deepEqual([...one.items.values(), ...two.items.values()], ['guest-1', 'guest-2']);
  assert.throws(() => new sdk.Chomu({ projectKey: key, storage: {} }), TypeError);
});

test('without storage the token lasts only as long as the page', async (t) => {
  installHost();
  globalThis.localStorage = {
    getItem: () => { throw new Error('SecurityError'); }, setItem: () => { throw new Error('SecurityError'); },
  };
  t.after(() => delete globalThis.localStorage);
  const requests = mockAllocator(t, grant, grant, grant);
  const key = projectKey();
  const client = new sdk.Chomu({ projectKey: key });
  await client.createRoom();
  await new sdk.Chomu({ projectKey: key }).joinRoom(grant.session);
  const page = await import(`../chomu.js?page=${key}`);
  await new page.Chomu({ projectKey: key }).joinRoom(grant.session);
  assert.equal(requests.registrations.length, 2);
  assert.deepEqual(requests.map((r) => r.token), ['Bearer guest-1', 'Bearer guest-1', 'Bearer guest-2']);
});

test('a refused token is replaced by one new registration and a second refusal reaches the game', async (t) => {
  installHost();
  const refusal = () => new Response('Unauthorized', { status: 401 });
  const requests = mockAllocator(t, grant, refusal(), grant, refusal(), refusal());
  const client = new sdk.Chomu({ projectKey: projectKey() });
  await client.createRoom();
  const room = await client.joinRoom(grant.session);
  await assert.rejects(room.reconnect(), { status: 401 });
  assert.equal(requests.registrations.length, 3);
  assert.deepEqual(requests.map((r) => r.token),
    ['Bearer guest-1', 'Bearer guest-1', 'Bearer guest-2', 'Bearer guest-2', 'Bearer guest-3']);
});

test('a refused token gives way to a newer one another tab stored, without a new registration', async (t) => {
  installHost();
  const stored = new Map();
  globalThis.localStorage = { getItem: (name) => stored.get(name) ?? null, setItem: (name, value) => stored.set(name, value) };
  t.after(() => delete globalThis.localStorage);
  const refusal = () => new Response('Unauthorized', { status: 401 });
  const requests = mockAllocator(t, grant, refusal(), grant);
  const key = projectKey();
  const client = new sdk.Chomu({ projectKey: key });
  await client.createRoom();
  // Another tab registered again and stored its token.
  stored.set(`chomu:player:${key}`, 'guest-from-another-tab');
  await client.joinRoom(grant.session);
  assert.equal(requests.registrations.length, 1);
  assert.deepEqual(requests.map((r) => r.token), ['Bearer guest-1', 'Bearer guest-1', 'Bearer guest-from-another-tab']);
});

test('a failed registration reaches the game, and the next call registers again', async (t) => {
  installHost();
  let refuse = true;
  const tickets = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/chomu/player')) {
      if (refuse) return new Response('Unknown project', { status: 404 });
      return Response.json({ token: 'guest-1' }, { status: 201 });
    }
    tickets.push(new Headers(options.headers).get('authorization'));
    return Response.json(grant);
  });
  const client = new sdk.Chomu({ projectKey: projectKey() });
  await assert.rejects(client.createRoom(), { status: 404 });
  refuse = false;
  await client.createRoom();
  assert.deepEqual(tickets, ['Bearer guest-1']);
});

test('presence reads each record with its name, or null for none', () => {
  const record = (player, kind, arg, name = '') => {
    const bytes = new Uint8Array(14 + name.length);
    const view = new DataView(bytes.buffer);
    view.setBigUint64(0, player, true);
    view.setUint8(8, kind);
    view.setUint32(9, arg, true);
    view.setUint8(13, name.length);
    bytes.set(new TextEncoder().encode(name), 14);
    return [...bytes];
  };
  const frame = Uint8Array.from([
    ...record(2n ** 64n - 1n, sdk.JOIN, 3, 'Ann, the 1st!'), ...record(7n, sdk.JOIN, 0), ...record(9n, sdk.LEAVE, 5),
  ]);
  assert.deepEqual(sdk.presence(frame), [
    { player: 2n ** 64n - 1n, kind: sdk.JOIN, arg: 0, name: 'Ann, the 1st!' },
    { player: 7n, kind: sdk.JOIN, arg: 0, name: null },
    { player: 9n, kind: sdk.LEAVE, arg: 5, name: null },
  ]);
});

test('a match retries a full room once, delivers early frames and reconnects to the result', async (t) => {
  installHost(5, 0, 0);
  const joined = { ...grant, session: '3:9' };
  const requests = mockAllocator(t, grant, joined, joined);
  const frames = [];
  const client = new sdk.Chomu({ projectKey: projectKey() });
  const room = await client.matchRoom({ onFrame: (ch) => frames.push(ch) });
  assert.equal(room.id, joined.session);
  assert.equal((await room.reconnect()).id, joined.session);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(frames, [255, 255]);
  assert.deepEqual(requests.map((r) => r.body), [
    { match: true }, { match: true, exclude_session: grant.session }, { session: joined.session },
  ]);
  assert.ok(requests.every((r) => r.zone === null));
});

test('no match or two stale matches hand control back without creating a room', async (t) => {
  installHost(6, 5);
  const requests = mockAllocator(t, null, grant, grant);
  const client = new sdk.Chomu({ projectKey: projectKey() });
  assert.equal(await client.matchRoom(), null);
  assert.equal(await client.matchRoom(), null);
  assert.equal(requests.length, 3);
  assert.ok(requests.every((r) => r.body.match === true));
});

test('an allocator failure, a full game, another host refusal or malformed ticket propagates without a retry', async (t) => {
  installHost(4, 10);
  const requests = mockAllocator(t, new Response('rate limited', { status: 429 }), grant, grant, { ...grant, ticket: '!' });
  const client = new sdk.Chomu({ projectKey: projectKey() });
  await assert.rejects(client.matchRoom(), { status: 429 });
  await assert.rejects(client.matchRoom(), { code: 4 });
  // Another room of a full game is full too.
  await assert.rejects(client.matchRoom(), { code: 10 });
  // Malformed connection data is never a retryable room refusal.
  await assert.rejects(client.matchRoom(), { message: 'Could not connect to the room.' });
  assert.equal(requests.length, 4);
  // Only a refused token registers the player again.
  assert.equal(requests.registrations.length, 1);
});

test('HTTP failures expose the status without copying response text', async (t) => {
  const client = new sdk.Chomu({ projectKey: projectKey() });
  mockAllocator(t, new Response('private test detail', { status: 503 }));
  await assert.rejects(client.listRooms(), (error) =>
    error.status === 503 && !error.message.includes('private test detail'));
});

test('network failures hide request and transport details', async (t) => {
  t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('private request detail')));
  const client = new sdk.Chomu({ projectKey: projectKey() });
  await assert.rejects(client.listRooms(), { message: 'Could not reach Chomu.' });
  globalThis.WebTransport = class {
    constructor() { throw new Error('private transport detail'); }
  };
  await assert.rejects(sdk.connect(grant), { message: 'Could not connect to the room.' });
});

test('room closure does not expose transport diagnostics', async () => {
  installHost();
  const Transport = globalThis.WebTransport;
  for (const failed of [false, true]) {
    globalThis.WebTransport = class extends Transport {
      closed = failed ? Promise.reject(new Error('private diagnostic'))
        : Promise.resolve({ closeCode: 7, reason: 'private diagnostic' });
    };
    const room = await sdk.connect(grant);
    const info = await room.closed;
    assert.equal(info.code, failed ? null : 7);
    assert.doesNotMatch(info.reason, /private diagnostic/);
  }
});

test('games receive actionable HTTP messages only for their matching status', async (t) => {
  const unavailable = 'This game is unavailable. Check the game link or try again later.';
  const roomSize = 'A room in this game can have at most 10 players.';
  const requests = [
    [403, unavailable, unavailable], [404, unavailable, unavailable],
    [429, unavailable, 'Chomu request failed (HTTP 429).'],
    [422, roomSize, roomSize], [422, `${roomSize} test detail`, 'Chomu request failed (HTTP 422).'],
    [422, [{ msg: 'test detail' }], 'Chomu request failed (HTTP 422).'], [404, roomSize, 'Chomu request failed (HTTP 404).'],
    [404, { internal: 'test detail' }, 'Chomu request failed (HTTP 404).'],
  ];
  mockAllocator(t, ...requests.map(([status, detail]) => Response.json({ detail }, { status })));
  const client = new sdk.Chomu({ projectKey: projectKey() });
  for (const [status, , message] of requests) {
    await assert.rejects(client.joinRoom('1:2'), (error) => {
      assert.deepEqual({ ...error, message: error.message }, { status, message });
      return true;
    });
  }
});

test('a room that has ended gives one error, whether the request or the join finds out', async (t) => {
  installHost(6);
  const message = 'This room is unavailable. Create or join another room.';
  mockAllocator(t, Response.json({ detail: message }, { status: 404 }), grant);
  const client = new sdk.Chomu({ projectKey: projectKey() });
  const [byRequest, byJoin] = [await client.joinRoom('1:2').catch((e) => e), await client.joinRoom('1:2').catch((e) => e)];
  for (const error of [byRequest, byJoin]) {
    assert.deepEqual({ ...error, message: error.message }, { status: 404, code: 6, message });
  }
  assert.equal(byRequest.constructor, byJoin.constructor);
});

test('a refused join reports its code without waiting for closure', { timeout: 1000 }, async () => {
  for (const [code, message] of [[5, 'This room is full. Create or join another room.'],
    [6, 'This room is unavailable. Create or join another room.'], [10, 'This game is full. Try again later.']]) {
    globalThis.WebTransport = class {
      ready = Promise.resolve();
      closed = new Promise(() => {});
      close() {}
      async createBidirectionalStream() {
        return {
          writable: new WritableStream(),
          readable: new ReadableStream({ start: (reader) => reader.enqueue(Uint8Array.of(code)) }),
        };
      }
    };
    await assert.rejects(sdk.connect(grant), { code, message });
  }
});

test('unreadable HTTP success responses hide the response text', async (t) => {
  mockAllocator(t, new Response('private test detail', { status: 200 }));
  const client = new sdk.Chomu({ projectKey: projectKey() });
  await assert.rejects(client.listRooms(), { message: 'Invalid response from Chomu.' });
});

test('writes after a connection failure expose only a game-facing message', async () => {
  installHost();
  const Transport = globalThis.WebTransport;
  const failing = () => new WritableStream({ write() { throw new Error('private write detail'); } });
  globalThis.WebTransport = class extends Transport {
    constructor() {
      super();
      this.datagrams.writable = failing();
    }
    async createBidirectionalStream() {
      const stream = await super.createBidirectionalStream();
      return { ...stream, writable: failing() };
    }
  };
  const room = await sdk.connect(grant);
  for (const operation of [room.send, room.input]) {
    await assert.rejects(operation(1, Uint8Array.of(3)), { message: 'Could not send the message.' });
  }
});
