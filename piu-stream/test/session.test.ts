import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server.ts';
import type { ControlMessage, ControlState, OverlayState, RequestState, Song } from '../src/domain.ts';

const server = createApp({ trustCloudflare: true });
let origin: string;
let song: Song;
let steamChart: { songId: number; mode: 'HDB'; level: 10 };
before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  origin = `http://127.0.0.1:${address.port}`;
  const catalog: Song[] = await (await fetch(`${origin}/api/catalog`)).json();
  const match = catalog.find(song => song.access === 'standard' &&
    song.charts.some(chart => chart.mode === 'S' && chart.level === 10 && !chart.requiresSteam && !chart.requiresPremium) &&
    song.charts.some(chart => chart.mode === 'D'));
  assert(match, 'PHOENIX 2 catalog must contain a song with Single and Double charts');
  song = match;
  const steamSong = catalog.find(song => song.access === 'standard' &&
    song.charts.some(chart => chart.mode === 'HDB' && chart.level === 10 && chart.requiresSteam));
  assert(steamSong, 'the catalog must preserve Steam restrictions on individual charts');
  steamChart = { songId: steamSong.id, mode: 'HDB', level: 10 };
});
after(() => { server.close(); server.closeAllConnections(); });

function api(path: string, method = 'GET', body?: unknown, key?: string, signal?: AbortSignal) {
  return fetch(`${origin}/api${path}`, {
    method, signal,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function readStream<T>(response: Response) {
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async () => {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (event.startsWith('event: end\n')) return null;
        if (event.startsWith('data: ')) return JSON.parse(event.slice(6)) as T;
      } else {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, 'stream ended without an end event');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    }
  };
}

async function open(slug: string) {
  const abort = new AbortController();
  const overlay = readStream<OverlayState>(await api('/overlay', 'GET', undefined, undefined, abort.signal));
  const first = await overlay();
  assert(first && 'otp' in first && /^\d{8}$/.test(first.otp));
  return { slug, path: `/sessions/${slug}`, overlay, abort, otp: first.otp };
}

async function pair(session: { slug: string; otp: string }) {
  const abort = new AbortController();
  const response = await api('/sessions', 'POST', { slug: session.slug, otp: session.otp }, undefined, abort.signal);
  const control = readStream<ControlState>(response);
  const key = response.headers.get('X-Control-Key');
  assert(key);
  return { control, key, abort };
}

test('valid requests appear immediately on OBS with stable requester numbers per IP', { timeout: 4000 }, async () => {
  const session = await open('scope-and-queue');
  const { path, otp, overlay } = session;
  assert.equal((await api(`${path}/events`)).status, 404);
  const wrong = otp === '00000000' ? '11111111' : '00000000';
  assert.equal((await api('/sessions', 'POST', { slug: session.slug, otp: wrong })).status, 403);
  assert.equal((await api(`${path}/events`)).status, 404);
  const { control, key } = await pair(session);
  const initial = await control();
  assert.deepEqual(initial?.queue, []);
  assert.deepEqual(await overlay(), { slug: session.slug, queue: [], layout: initial?.layout, grid: initial?.grid });
  const viewers = readStream<RequestState>(await api(`${path}/events`));
  assert.deepEqual(await viewers(), { scope: initial?.scope });
  assert.equal((await api('/sessions', 'POST', { slug: 'reused-code', otp })).status, 403);

  const scope = { modes: ['S', 'HDB'], minLevel: 10, maxLevel: 10, allowPremium: false, allowSteam: false };
  assert.equal((await api(`${path}/scope`, 'PUT', scope)).status, 403);
  assert.equal((await api(`${path}/scope`, 'PUT', scope, key)).status, 204);
  assert.deepEqual((await control())?.scope, scope);
  assert.deepEqual((await viewers())?.scope, scope);
  const double = song.charts.find(chart => chart.mode === 'D')!;
  assert.equal((await api(`${path}/requests`, 'POST', { songId: song.id, ...double })).status, 422);
  assert.equal((await api(`${path}/requests`, 'POST', steamChart)).status, 422);
  const request = { songId: song.id, mode: 'S', level: 10 };
  const submit = (ip: string) => fetch(`${origin}/api${path}/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify(request),
  });
  const firstIp = '2001:db8::23';
  const otherIp = '192.0.2.42';
  for (const [ip, requesterId, id] of [[firstIp, 1, 1], [otherIp, 2, 2], ['2001:0db8:0:0:0:0:0:23', 1, 3]] as const) {
    assert.equal((await submit(ip)).status, 204);
    if (id === 1) assert.equal((await submit(otherIp)).status, 409);
    const queue = [{ ...request, id, title: song.title, requesterId }];
    assert.deepEqual(await overlay(), { slug: session.slug, layout: initial?.layout, grid: initial?.grid, queue });
    assert.deepEqual((await control())?.queue, queue);
    assert.equal((await api(`${path}/queue/${id}`, 'DELETE', undefined, key)).status, 204);
    assert.deepEqual((await control())?.queue, []);
    assert.deepEqual(await overlay(), { slug: session.slug, queue: [], layout: initial?.layout, grid: initial?.grid });
  }
  assert.equal((await api(path, 'DELETE', undefined, key)).status, 204);
  assert.equal(await viewers(), null);
  assert.equal(await overlay(), null);
});

test('OBS can disconnect without deleting its session; closing the last controller releases the slug', { timeout: 4000 }, async () => {
  const a = await open('first-live');
  const b = await open('second-live');
  const directoryAbort = new AbortController();
  const directory = readStream<string[]>(await api('/sessions', 'GET', undefined, undefined, directoryAbort.signal));
  assert.deepEqual(await directory(), []);
  assert.notEqual(a.otp, b.otp);
  const controlA = await pair(a);
  assert.deepEqual(await directory(), [a.slug]);
  assert.equal((await api('/sessions', 'POST', { slug: a.slug, otp: b.otp })).status, 409);
  const controlB = await pair(b);
  assert.deepEqual(await directory(), [a.slug, b.slug]);
  const initialA = await controlA.control();
  const initialB = await controlB.control();
  assert.deepEqual(await a.overlay(), { slug: a.slug, queue: [], layout: initialA?.layout, grid: initialA?.grid });
  assert.deepEqual(await b.overlay(), { slug: b.slug, queue: [], layout: initialB?.layout, grid: initialB?.grid });
  assert.equal((await api(`${a.path}/scope`, 'PUT', {}, controlB.key)).status, 403);
  a.abort.abort();
  assert.equal((await controlA.control())?.overlayConnected, false);
  const stillLive = readStream<RequestState>(await api(`${a.path}/events`));
  assert.deepEqual(await stillLive(), { scope: initialA?.scope });
  controlA.abort.abort();
  assert.deepEqual(await directory(), [b.slug]);
  assert.equal(await stillLive(), null);
  assert.equal((await api(`${a.path}/events`)).status, 404);
  const reused = await open(a.slug);
  const replacement = await pair(reused);
  const restarted = await replacement.control();
  assert.deepEqual(await directory(), [b.slug, a.slug]);
  assert.deepEqual(await reused.overlay(), { slug: a.slug, queue: [], layout: restarted?.layout, grid: restarted?.grid });
  assert.equal((await api(a.path, 'DELETE', undefined, replacement.key)).status, 204);
  assert.deepEqual(await directory(), [b.slug]);
  const spectator = readStream<RequestState>(await api(`${b.path}/events`));
  assert.deepEqual(await spectator(), { scope: initialB?.scope });
  controlB.abort.abort();
  assert.equal(await b.overlay(), null);
  assert.equal(await spectator(), null);
  assert.deepEqual(await directory(), []);
  directoryAbort.abort();
  assert.equal((await api(`${b.path}/events`)).status, 404);
});

test('new managers wait for OTP approval and can reconnect OBS without losing the queue', { timeout: 4000 }, async () => {
  const session = await open('shared-live');
  const { path, overlay } = session;
  const owner = await pair(session);
  const initial = await owner.control();
  assert.deepEqual(await overlay(), { slug: session.slug, queue: [], layout: initial?.layout, grid: initial?.grid });

  assert.equal((await api(`${path}/join`, 'POST', {})).status, 403);
  assert.equal((await api(`${path}/join-code`, 'POST')).status, 403);
  assert.equal((await api(`${path}/requests`, 'POST', { songId: song.id, mode: 'S', level: 10 })).status, 204);
  const request = (await owner.control())?.queue[0];
  assert(request && request.title === song.title && request.requesterId === 1);
  assert.deepEqual(await overlay(), { slug: session.slug, queue: [request], layout: initial?.layout, grid: initial?.grid });

  assert.equal((await api(`${path}/join-code`, 'POST', undefined, owner.key)).status, 204);
  let invite = (await owner.control())?.join;
  assert(invite && !invite.waiting && /^\d{8}$/.test(invite.otp));
  const denied = readStream<ControlMessage>(await api(`${path}/join`, 'POST', { otp: invite.otp }));
  assert.deepEqual(await denied(), { waiting: true });
  assert.deepEqual((await owner.control())?.join, { otp: invite.otp, waiting: true });
  assert.equal((await api(`${path}/join`, 'PATCH', { otp: invite.otp, approve: false }, owner.key)).status, 204);
  assert.deepEqual(await denied(), { joinError: '관리자가 연결을 거절했어요.' });
  assert.equal(await denied(), null);
  assert.equal((await owner.control())?.join, undefined);

  assert.equal((await api(`${path}/join-code`, 'POST', undefined, owner.key)).status, 204);
  invite = (await owner.control())?.join;
  assert(invite);
  const abort = new AbortController();
  const response = await api(`${path}/join`, 'POST', { otp: invite.otp }, undefined, abort.signal);
  assert.equal(response.headers.get('X-Control-Key'), null);
  const guestControl = readStream<ControlMessage>(response);
  assert.deepEqual(await guestControl(), { waiting: true });
  assert.deepEqual((await owner.control())?.join, { otp: invite.otp, waiting: true });
  assert.equal((await api(`${path}/join`, 'PATCH', { otp: invite.otp, approve: true })).status, 403);
  assert.equal((await api(`${path}/join`, 'POST', { otp: invite.otp })).status, 403);
  assert.equal((await api(`${path}/join`, 'PATCH', { otp: invite.otp, approve: true }, owner.key)).status, 204);
  const granted = await guestControl();
  assert(granted && 'controlKey' in granted);
  const guest = { key: granted.controlKey, abort };
  assert.equal((await owner.control())?.join, undefined);
  const joined = await guestControl();
  assert(joined && 'queue' in joined);
  assert.deepEqual(joined?.queue, [request]);
  assert.equal(joined?.overlayConnected, true);

  const layout = { x: 300, y: 400, width: 650, height: 500 };
  assert.equal((await api(`${path}/layout`, 'PUT', layout)).status, 403);
  assert.equal((await api(`${path}/layout`, 'PUT', { ...layout, x: 400 }, guest.key)).status, 400);
  assert.equal((await api(`${path}/layout`, 'PUT', layout, guest.key)).status, 204);
  assert.deepEqual((await owner.control())?.layout, layout);
  const moved = await guestControl();
  assert(moved && 'layout' in moved);
  assert.deepEqual(moved.layout, layout);
  assert.deepEqual(await overlay(), { slug: session.slug, queue: [request], layout, grid: initial?.grid });

  const grid = { rows: 2, columns: 3 };
  assert.equal((await api(`${path}/grid`, 'PUT', grid)).status, 403);
  assert.equal((await api(`${path}/grid`, 'PUT', { ...grid, columns: 0 }, guest.key)).status, 400);
  assert.equal((await api(`${path}/grid`, 'PUT', grid, guest.key)).status, 204);
  assert.deepEqual((await owner.control())?.grid, grid);
  assert.deepEqual(await overlay(), { slug: session.slug, queue: [request], layout, grid });
  const resized = await guestControl();
  assert(resized && 'grid' in resized);
  assert.deepEqual(resized.grid, grid);

  owner.abort.abort();
  const replacement = await open(session.slug);
  assert.equal((await api(`${path}/overlay`, 'POST', { otp: replacement.otp })).status, 403);
  assert.equal((await api(`${path}/overlay`, 'POST', { otp: replacement.otp }, guest.key)).status, 204);
  assert.equal(await overlay(), null);
  assert.deepEqual(await replacement.overlay(), { slug: session.slug, queue: [request], layout, grid });
  const reconnected = await guestControl();
  assert(reconnected && 'overlayConnected' in reconnected && reconnected.overlayConnected);
  guest.abort.abort();
  assert.equal(await replacement.overlay(), null);
  assert.equal((await api(`${path}/events`)).status, 404);
});
