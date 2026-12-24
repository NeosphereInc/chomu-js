// Chomu multiplayer SDK for browser games and AI agents.

/** The channel for player joins and leaves. See `presence`. */
export const PRESENCE = 255;
/** Presence kinds. A join may include a player name; a leave includes its close code. */
export const JOIN = 1;
export const LEAVE = 2;
// The kind of a player list record. See `listPlayers`.
const LISTED = 3;

const FULL = 5;
const ROOM_UNAVAILABLE = 6;
const NO_SEAT = 10;
class JoinRefused extends Error {}
const decoder = new TextDecoder();
// Each store's player tokens while this page runs, by project key: a promise
// of it, and the token itself (`issued`) once known. LOCAL stands for localStorage.
const tokens = new Map();
const LOCAL = {};
const STORED = 'chomu:player:';

/** One game's browser client. Each room uses its own WebTransport connection.
 * A store keeps one player per project key. The default, localStorage, makes
 * every tab of a browser the same player. `storage: sessionStorage` makes each
 * tab its own player, which suits testing several players in one browser. */
export class Chomu {
  #config;

  constructor({ projectKey, allocator = 'https://api.chomu.ai', storage } = {}) {
    if (typeof projectKey !== 'string' || !projectKey) throw new TypeError('A project key is required');
    if (storage !== undefined && (typeof storage?.getItem !== 'function' || typeof storage?.setItem !== 'function')) {
      throw new TypeError('storage needs getItem and setItem, like sessionStorage');
    }
    this.#config = { allocator, projectKey, storage };
  }

  /** Create and connect. Share the returned room's `code` or `id` with other
   * players. The code is six characters and works while the room is open.
   * It is null for the rare room without one, and the ID still works.
   * A public room may have a `roomName` for the room list. Any player may
   * have a `playerName`, which other players see when it joins. */
  async createRoom({ visibility, maxPlayers, roomName, playerName, onFrame, onDatagram } = {}) {
    const options = { visibility, maxPlayers, roomName, playerName, onFrame, onDatagram };
    return asRoom(await join({ ...this.#config, ...options }));
  }

  /** Connect a new player to the shared room. `roomId` is the room's ID or
   * its code, as a player typed it. A room that has ended, or a code that
   * leads to no open room, rejects with `status` 404 and `code` 6, and a
   * full room with `code` 5. */
  async joinRoom(roomId, { playerName, onFrame, onDatagram } = {}) {
    if (typeof roomId !== 'string' || !roomId.trim()) throw new TypeError('A room ID or a room code is required');
    return asRoom(await join({ ...this.#config, session: roomId, playerName, onFrame, onDatagram }));
  }

  /** Read one page of the project's public rooms. Pass the returned cursor for the next page. */
  async listRooms({ cursor } = {}) {
    const response = await call(this.#config, 'rooms', { cursor });
    const page = await readJson(response);
    if (!Array.isArray(page?.rooms)) throw new Error('Invalid response from Chomu.');
    return {
      rooms: page.rooms.map(({ id, name, players, max_players }) => ({ id, name, players, maxPlayers: max_players })),
      cursor: page.cursor,
    };
  }

  /** Join an available public room. Try one other room if the first filled up or ended. */
  async matchRoom({ playerName, onFrame, onDatagram } = {}) {
    const options = { ...this.#config, match: true, playerName, onFrame, onDatagram };
    for (let attempt = 0; attempt < 2; attempt++) {
      const grant = await requestTicket(options);
      if (grant === null) return null;
      try {
        return asRoom(await connect(grant, options));
      } catch (error) {
        if (!(error instanceof JoinRefused) || (error.code !== FULL && error.code !== ROOM_UNAVAILABLE)) throw error;
        options.excludeSession = grant.session;
      }
    }
    return null;
  }
}

function asRoom({ session: id, code, player, send, input, listPlayers, close, closed, reconnect }) {
  const again = async () => asRoom(await reconnect());
  return { id, code, player, send, input, listPlayers, close, closed, reconnect: again };
}

/** Request a connection to a new or existing room. Set `session` to join
 * by ID, or `match` for an available public room. A match returns null
 * when there is no available room. */
export async function requestTicket({
  allocator, projectKey, storage, session, match, excludeSession, visibility = 'unlisted', maxPlayers, roomName,
  playerName,
}) {
  const headers = {};
  const body = { session, player_name: playerName };
  if (match) {
    Object.assign(body, { match: true, exclude_session: excludeSession });
  } else if (session == null) {
    if (visibility === 'public') {
      if (!Number.isInteger(maxPlayers) || maxPlayers < 1) {
        throw new RangeError('A public room needs a positive integer maxPlayers');
      }
      body.max_players = maxPlayers;
      body.room_name = roomName;
    } else if (visibility !== 'unlisted' || maxPlayers !== undefined || roomName !== undefined) {
      throw new TypeError('Use unlisted visibility alone, or public visibility with maxPlayers and an optional roomName');
    }
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (zone) headers['X-Chomu-Time-Zone'] = zone;
    } catch {
      // A time zone is optional.
    }
  }
  const response = await call({ allocator, projectKey, storage }, 'ticket', body, headers);
  return response.status === 204 ? null : readJson(response);
}

/** Make a request as the player. A refused token, such as
 * one that expired, is replaced by a new token once. */
async function call({ allocator, projectKey, storage }, path, body, headers = {}) {
  let token = await playerToken(allocator, projectKey, storage);
  let response = await post(allocator, path, body, { ...headers, authorization: `Bearer ${token}` });
  if (response.status === 401) {
    token = await playerToken(allocator, projectKey, storage, token);
    response = await post(allocator, path, body, { ...headers, authorization: `Bearer ${token}` });
  }
  if (!response.ok) throw await requestError(response);
  return response;
}

/** The player's token for a project. The first need gets a new token;
 * the token is then kept in the store (localStorage by default) where the
 * browser allows it, and otherwise only for this page. Pass the token that was
 * `refused` to get a new one, unless another call or tab already has. */
function playerToken(allocator, projectKey, storage, refused) {
  if (!tokens.has(storage ?? LOCAL)) tokens.set(storage ?? LOCAL, new Map());
  const store = tokens.get(storage ?? LOCAL);
  let token = store.get(projectKey);
  if (token === undefined || (refused !== undefined && token.issued === refused)) {
    // Another tab may already have stored a token in place of the refused one.
    const stored = load(storage, projectKey);
    token = stored && stored !== refused
      ? { promise: Promise.resolve(stored), issued: stored }
      : newToken(allocator, projectKey, storage, store);
    store.set(projectKey, token);
  }
  return token.promise;
}

function newToken(allocator, projectKey, storage, store) {
  const token = {};
  token.promise = post(allocator, 'player', { project_key: projectKey }).then(async (response) => {
    if (!response.ok) throw await requestError(response);
    const { token: issued } = await readJson(response);
    save(storage, projectKey, issued);
    return (token.issued = issued);
  });
  token.promise.catch(() => store.get(projectKey) === token && store.delete(projectKey));
  return token;
}

function load(storage, projectKey) {
  try {
    return (storage ?? globalThis.localStorage)?.getItem(STORED + projectKey) ?? null;
  } catch {
    return null;
  }
}

function save(storage, projectKey, token) {
  try {
    (storage ?? globalThis.localStorage)?.setItem(STORED + projectKey, token);
  } catch {
    // Storage is off, so the token lasts only as long as this page.
  }
}

const gameUnavailable = 'This game is unavailable. Check the game link or try again later.';
const roomUnavailable = 'This room is unavailable. Create or join another room.';
const publicErrors = {
  403: [gameUnavailable],
  404: [roomUnavailable, gameUnavailable],
  422: [/^A room in this game can have at most \d+ players\.$/],
  429: ['Too many new players. Try again later.', 'Too many wrong codes. Try again in a minute.'],
  503: ['Unable to connect to this game. Try again later.'],
};

async function requestError(response) {
  const messages = publicErrors[response.status];
  const detail = messages && (await response.json().catch(() => null))?.detail;
  const known = messages?.some((message) => message === detail || message.test?.(detail));
  const message = known ? detail : `Chomu request failed (HTTP ${response.status}).`;
  if (message === roomUnavailable) return roomError();
  return Object.assign(new Error(message), { status: response.status });
}

/** The one error for a room that has ended, whether the request or the join finds out. */
function roomError() {
  return Object.assign(new JoinRefused(roomUnavailable), { status: 404, code: ROOM_UNAVAILABLE });
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    throw new Error('Invalid response from Chomu.');
  }
}

async function post(allocator, path, body, headers = {}) {
  try {
    return await fetch(`${allocator}/chomu/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', product: 'chomu', ...headers },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach Chomu.');
  }
}

/** Gets a ticket and joins its session. */
export async function join(options) {
  return connect(await requestTicket(options), options);
}

/** Connect with a ticket. A refused room join rejects with its numeric code,
 * or null if the connection ended before an answer. Supply handlers here
 * to receive messages from the moment the player joins. */
export async function connect(grant, options = {}) {
  let transport;
  try {
    const transportOptions = grant.cert_sha256
      ? { serverCertificateHashes: [{ algorithm: 'sha-256', value: fromHex(grant.cert_sha256) }] }
      : {};
    const ticket = fromBase64(grant.ticket);
    transport = new WebTransport(grant.url, transportOptions);
    return await openRoom(transport, ticket, grant, options);
  } catch (error) {
    try {
      transport?.close();
    } catch {
      // The connection may already have failed.
    }
    if (error instanceof JoinRefused) throw error;
    throw new Error('Could not connect to the room.');
  }
}

async function openRoom(transport, ticket, grant, { allocator, projectKey, storage, playerName, onFrame = () => {}, onDatagram = () => {} }) {
  let closeInfo = { code: null, reason: '' };
  const closed = transport.closed.then(
    (info) => (closeInfo = { code: info?.closeCode ?? null, reason: '' }),
    () => (closeInfo = { code: null, reason: 'Connection lost.' }),
  );
  await transport.ready;
  const stream = await transport.createBidirectionalStream();
  const writer = stream.writable.getWriter();
  writer.write(concat(u32(ticket.length), ticket)).catch(() => {});
  const frames = frameReader(stream.readable.getReader());
  const answer = await frames.answer();
  if (answer === ROOM_UNAVAILABLE) throw roomError();
  if (answer !== 0) {
    let message = 'Could not join the room.';
    if (answer === FULL) message = 'This room is full. Create or join another room.';
    if (answer === NO_SEAT) message = 'This game is full. Try again later.';
    const error = new JoinRefused(message);
    error.code = answer;
    error.closed = closeInfo;
    throw error;
  }

  // Safari has only createWritable. Older Chrome and Firefox have only writable.
  const datagrams = (transport.datagrams.createWritable?.() ?? transport.datagrams.writable).getWriter();
  // The running `listPlayers` call and the records of its answer so far.
  // `owed` counts the requests not yet answered, so a late answer to a call
  // that gave up is never taken for the next call's.
  let listing = null;
  let listed = [];
  let owed = 0;
  const endListing = (error, players) => {
    if (!listing) return;
    const { resolve, reject, timer } = listing;
    listing = null;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(players);
  };
  const noList = () => endListing(new Error('The connection closed before the player list arrived.'));
  closed.then(noList);
  // The server lists this player last, which ends an answer.
  const readList = (payload) => {
    listed.push(...presence(payload));
    if (listed.at(-1)?.player !== player.player) return;
    const players = listed.map(({ player: id, name, arg: ping }) => ({ id, name, ping }));
    listed = [];
    if (--owed === 0) endListing(null, players);
  };
  const player = {
    player: BigInt(grant.player),
    session: grant.session,
    code: grant.code,
    closed,
    /** An event: reliable and in order. */
    send: async (channel, payload) => {
      if (!Number.isInteger(channel) || channel < 0 || channel >= PRESENCE) {
        throw new TypeError('A channel is a whole number from 0 to 254');
      }
      requireBytes(payload);
      return writeMessage(writer, concat(u32(1 + payload.length), [channel], payload));
    },
    /** An input: a datagram that may arrive late, out of order or not at all. */
    input: async (seq, payload) => {
      requireBytes(payload);
      return writeMessage(datagrams, concat(u32(seq), payload));
    },
    /** Everyone in the room, this player included, as `{ id, name, ping }`.
     * `ping` is that player's round trip to the Chomu server in whole
     * milliseconds. It is not the delay between two players. Rejects if the
     * connection closes first or no answer comes within 5 seconds. */
    listPlayers: () => {
      if (!listing) {
        listing = {};
        listing.promise = new Promise((resolve, reject) => Object.assign(listing, { resolve, reject }));
        listing.timer = setTimeout(() => endListing(new Error('The player list did not arrive in time.')), 5000);
        owed++;
        writer.write(concat(u32(1), [PRESENCE])).catch(noList);
      }
      return listing.promise;
    },
    close: () => transport.close({ closeCode: 0, reason: '' }),
    /** Joins the same room again as this player, with the same name. If this
     * connection is still open, the new connection replaces it. Resolves to
     * the new player. */
    reconnect: () => join({ allocator, projectKey, storage, playerName, onFrame, onDatagram, session: grant.session }),
  };
  (async () => {
    for (let frame; (frame = await frames.next()); ) {
      if (owed && frame[0] === PRESENCE && frame[9] === LISTED) readList(frame.subarray(1));
      else deliver(onFrame, frame);
    }
  })();
  (async () => {
    const reader = transport.datagrams.readable.getReader();
    try {
      for (let read; !(read = await reader.read()).done; ) {
        deliver(onDatagram, read.value);
      }
    } catch {
      // The connection closed. `closed` says how.
    }
  })();
  return player;
}

/** Call the game's handler. The browser reports its error as uncaught, and later messages still arrive. */
function deliver(handler, message) {
  try {
    handler(message[0], message.subarray(1));
  } catch (error) {
    reportError(error);
  }
}

function requireBytes(payload) {
  if (!(payload instanceof Uint8Array)) throw new TypeError('A message must be a Uint8Array');
}

async function writeMessage(writer, bytes) {
  try {
    await writer.write(bytes);
  } catch {
    throw new Error('Could not send the message.');
  }
}

/** Read presence records: player joins and leaves, and the records of a
 * player list. arg is zero on join, the close code on leave and the ping in
 * a player list. A join or a player list record can include a player name. */
export function presence(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const records = [];
  for (let at = 0; at + 14 <= payload.length; ) {
    const length = view.getUint8(at + 13);
    if (at + 14 + length > payload.length) break;
    const kind = view.getUint8(at + 8);
    records.push({
      player: view.getBigUint64(at, true),
      kind,
      arg: kind === JOIN ? 0 : view.getUint32(at + 9, true),
      name: length ? decoder.decode(payload.subarray(at + 14, at + 14 + length)) : null,
    });
    at += 14 + length;
  }
  return records;
}

/** A relayed event: the relay puts the sender's u64 id in front. */
export function relayed(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return { player: view.getBigUint64(0, true), payload: payload.subarray(8) };
}

/** Reads the join answer byte, then [u32 len][body] frames, from the stream. */
function frameReader(reader) {
  let buffer = new Uint8Array(0);
  const fill = async (n) => {
    while (buffer.length < n) {
      let read;
      try {
        read = await reader.read();
      } catch {
        return false;
      }
      if (read.done) return false;
      buffer = concat(buffer, read.value);
    }
    return true;
  };
  const take = (n) => {
    const out = buffer.slice(0, n);
    buffer = buffer.subarray(n);
    return out;
  };
  return {
    answer: async () => ((await fill(1)) ? take(1)[0] : null),
    next: async () => {
      if (!(await fill(4))) return null;
      const length = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0, true);
      if (!(await fill(4 + length))) return null;
      take(4);
      return take(length);
    },
  };
}

function u32(value) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function fromHex(hex) {
  return Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}
