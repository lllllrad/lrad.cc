import { randomBytes, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowsChart, MAX_OVERLAY_COLUMNS, MAX_OVERLAY_ROWS, MIN_OVERLAY_HEIGHT, MIN_OVERLAY_WIDTH, MODES, OVERLAY_GRID } from './domain.ts';
import type { ControlMessage, ControlState, OverlayGrid, OverlayLayout, OverlayState, QueueEntry, RequestState, Scope, Song } from './domain.ts';
import catalog from './phoenix2.json' with { type: 'json' };

const songs: Song[] = catalog as Song[];
const songById = new Map(songs.map(song => [song.id, song]));
const catalogBody = JSON.stringify(songs);
const defaultScope: Scope = { modes: ['S', 'D'], minLevel: 1, maxLevel: 29, allowPremium: false, allowSteam: false };
const defaultLayout: OverlayLayout = { x: 20, y: 640, width: 450, height: 340 };
const defaultGrid: OverlayGrid = { rows: 5, columns: 1 };
const slugPattern = /^(?=.{2,32}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const otpLifetime = 5 * 60_000;
const endFrame = 'event: end\ndata: {}\n\n';
const dist = new URL('../dist/', import.meta.url);

interface Session {
  slug: string;
  scope: Scope;
  queue: QueueEntry[];
  requesterIds: Map<string, number>;
  nextId: number;
  layout: OverlayLayout;
  grid: OverlayGrid;
  controls: Map<string, ServerResponse>;
  join?: { otp: string; timer: NodeJS.Timeout; stream?: ServerResponse };
  overlay?: ServerResponse;
  viewers: Set<ServerResponse>;
}

interface WaitingOverlay {
  stream: ServerResponse;
  otp: string;
  stop: () => void;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

async function objectBody(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
    throw new HttpError(415, 'JSON 요청이 필요합니다.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024) {
      req.resume();
      throw new HttpError(413, '요청이 너무 큽니다.');
    }
    chunks.push(chunk);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); } catch { /* handled below */ }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '잘못된 요청입니다.');
  return value as Record<string, unknown>;
}

function openStream(res: ServerResponse, extra?: Record<string, string>) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store, no-transform', ...extra });
  res.flushHeaders();
}

function stateFrame(state: ControlMessage | OverlayState | RequestState | string[]) {
  return `data: ${JSON.stringify(state)}\n\n`;
}

function frame(res: ServerResponse, state: ControlMessage | OverlayState | RequestState | string[]) {
  send(res, stateFrame(state));
}

function send(res: ServerResponse, text: string) {
  if (res.destroyed || res.writableEnded) return;
  if (res.writableLength > 64 * 1024) res.destroy();
  else res.write(text);
}

function overlayState(session: Session): OverlayState {
  return { slug: session.slug, queue: session.queue, layout: session.layout, grid: session.grid };
}

function controlState(session: Session): ControlState {
  return {
    scope: session.scope, queue: session.queue, layout: session.layout, grid: session.grid,
    overlayConnected: Boolean(session.overlay),
    join: session.join && { otp: session.join.otp, waiting: Boolean(session.join.stream) },
  };
}

function publishControl(session: Session) {
  const update = stateFrame(controlState(session));
  for (const control of session.controls.values()) send(control, update);
}

function publishQueue(session: Session) {
  publishControl(session);
  if (session.overlay) frame(session.overlay, overlayState(session));
}

function publishScope(session: Session) {
  publishControl(session);
  if (session.viewers.size) {
    const update = stateFrame({ scope: session.scope });
    for (const viewer of session.viewers) send(viewer, update);
  }
}

function parseScope(body: Record<string, unknown>): Scope {
  const { modes, minLevel, maxLevel, allowPremium, allowSteam } = body;
  if (!Array.isArray(modes) || !modes.length || modes.length > MODES.length || modes.some(mode => !MODES.includes(mode)) ||
      typeof minLevel !== 'number' || !Number.isInteger(minLevel) || minLevel < 1 ||
      typeof maxLevel !== 'number' || !Number.isInteger(maxLevel) || maxLevel > 29 || minLevel > maxLevel ||
      typeof allowPremium !== 'boolean' || typeof allowSteam !== 'boolean') {
    throw new HttpError(400, '플레이 모드와 레벨 범위를 확인하세요.');
  }
  return { modes: MODES.filter(mode => modes.includes(mode)), minLevel, maxLevel, allowPremium, allowSteam };
}

function isLayoutValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= OVERLAY_GRID;
}

function parseLayout({ x, y, width, height }: Record<string, unknown>): OverlayLayout {
  if (!isLayoutValue(x) || !isLayoutValue(y) || !isLayoutValue(width) || !isLayoutValue(height) ||
      width < MIN_OVERLAY_WIDTH || height < MIN_OVERLAY_HEIGHT ||
      x + width > OVERLAY_GRID || y + height > OVERLAY_GRID) {
    throw new HttpError(400, '대기열을 미리보기 화면 안에 배치하세요.');
  }
  return { x, y, width, height };
}

function parseGrid({ rows, columns }: Record<string, unknown>): OverlayGrid {
  if (!isLayoutValue(rows) || rows < 1 || rows > MAX_OVERLAY_ROWS ||
      !isLayoutValue(columns) || columns < 1 || columns > MAX_OVERLAY_COLUMNS) {
    throw new HttpError(400, `행은 1~${MAX_OVERLAY_ROWS}, 열은 1~${MAX_OVERLAY_COLUMNS} 사이여야 합니다.`);
  }
  return { rows, columns };
}

function randomOtp() {
  return String(randomInt(100_000_000)).padStart(8, '0');
}

function requireControl(req: IncomingMessage, session: Session) {
  const authorization = req.headers.authorization;
  const control = authorization?.startsWith('Bearer ') ? session.controls.get(authorization.slice(7)) : undefined;
  if (!control || control.destroyed || control.writableEnded) {
    throw new HttpError(403, '연결된 관리 화면에서만 할 수 있습니다.');
  }
}

function finishStream(res: ServerResponse) {
  if (!res.destroyed && !res.writableEnded) res.end(endFrame);
}

export function createApp({ trustCloudflare = false } = {}) {
  const sessions = new Map<string, Session>();
  const waiting = new Map<string, WaitingOverlay>();
  const rates = new Map<string, { count: number; until: number }>();
  const directory = new Set<ServerResponse>();

  function publishDirectory() {
    if (!directory.size) return;
    const update = stateFrame([...sessions.keys()]);
    for (const stream of directory) send(stream, update);
  }

  function endSession(session: Session) {
    if (sessions.get(session.slug) !== session) return;
    sessions.delete(session.slug);
    publishDirectory();
    clearTimeout(session.join?.timer);
    if (session.join?.stream) finishStream(session.join.stream);
    for (const control of session.controls.values()) finishStream(control);
    session.controls.clear();
    if (session.overlay) finishStream(session.overlay);
    for (const viewer of session.viewers) finishStream(viewer);
  }

  function connectControl(session: Session, res: ServerResponse, joining = false) {
    const key = randomBytes(24).toString('base64url');
    session.controls.set(key, res);
    res.once('close', () => {
      if (session.controls.delete(key) && !session.controls.size) endSession(session);
    });
    if (joining) frame(res, { controlKey: key });
    else openStream(res, { 'X-Control-Key': key });
  }

  function clearJoin(session: Session) {
    const join = session.join;
    if (!join) return;
    clearTimeout(join.timer);
    session.join = undefined;
    return join.stream;
  }

  function offerJoin(session: Session) {
    if (session.join?.stream) throw new HttpError(409, '기존 연결 요청을 먼저 승인하거나 거절하세요.');
    let otp: string;
    do { otp = randomOtp(); } while (otp === session.join?.otp);
    clearJoin(session);
    const timer = setTimeout(() => {
      const stream = clearJoin(session);
      if (stream) {
        frame(stream, { joinError: '연결 요청 시간이 지났어요. 새 OTP로 다시 시도하세요.' });
        finishStream(stream);
      }
      publishControl(session);
    }, otpLifetime).unref();
    session.join = { otp, timer };
    publishControl(session);
  }

  function bindOverlay(session: Session, otp: unknown) {
    if (typeof otp !== 'string' || !/^\d{8}$/.test(otp)) throw new HttpError(400, 'OTP는 숫자 8자리입니다.');
    const overlay = waiting.get(otp);
    if (!overlay || overlay.stream.destroyed || overlay.stream.writableEnded) {
      throw new HttpError(403, 'OBS 미리보기에 표시된 최신 OTP를 확인하세요.');
    }
    overlay.stop();
    const stream = overlay.stream;
    stream.off('close', overlay.stop);
    const previous = session.overlay;
    session.overlay = stream;
    stream.once('close', () => {
      if (sessions.get(session.slug) !== session || session.overlay !== stream) return;
      session.overlay = undefined;
      publishControl(session);
    });
    if (previous) finishStream(previous);
  }

  function waitForPairing(res: ServerResponse) {
    const overlay: WaitingOverlay = {
      stream: res,
      otp: '',
      stop() {
        clearInterval(rotation);
        waiting.delete(overlay.otp);
      },
    };
    function showOtp() {
      if (res.destroyed || res.writableEnded) return;
      let otp: string;
      do { otp = randomOtp(); } while (waiting.has(otp));
      waiting.delete(overlay.otp);
      overlay.otp = otp;
      waiting.set(otp, overlay);
      frame(res, { otp });
    }
    const rotation = setInterval(showOtp, otpLifetime).unref();
    res.once('close', overlay.stop);
    openStream(res);
    showOtp();
  }

  function active(session: Session) {
    if (sessions.get(session.slug) !== session) throw new HttpError(404, '종료되었거나 없는 세션입니다.');
  }

  function throttle(req: IncomingMessage, action: string, limit: number, window: number) {
    const peer = req.socket.remoteAddress;
    const forwarded = req.headers['cf-connecting-ip'];
    let client = (trustCloudflare && (peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1') &&
      typeof forwarded === 'string' && isIP(forwarded) ? forwarded : peer) ?? '';
    if (isIP(client) === 6) {
      client = new URL(`http://[${client.split('%', 1)[0]}]`).hostname.slice(1, -1);
      const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(client);
      if (mapped) {
        const hi = parseInt(mapped[1], 16);
        const lo = parseInt(mapped[2], 16);
        client = `${hi >>> 8}.${hi & 255}.${lo >>> 8}.${lo & 255}`;
      }
    }
    const key = `${action}:${client}`;
    const now = Date.now();
    const record = rates.get(key);
    if (record && record.until > now) {
      if (record.count >= limit) throw new HttpError(429, '요청이 너무 잦습니다. 잠시 후 다시 시도하세요.');
      record.count++;
    } else {
      if (rates.size >= 10_000 && !record) throw new HttpError(503, '요청이 많습니다. 잠시 후 다시 시도하세요.');
      rates.set(key, { until: now + window, count: 1 });
    }
    return client;
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method;

    if (method === 'GET' && pathname === '/api/catalog') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }).end(catalogBody);
      return;
    }
    if (method === 'GET' && pathname === '/api/sessions') {
      if (directory.size >= 250) throw new HttpError(503, '접속자가 많습니다. 잠시 후 다시 시도하세요.');
      directory.add(res);
      res.once('close', () => directory.delete(res));
      openStream(res);
      frame(res, [...sessions.keys()]);
      return;
    }
    if (method === 'POST' && pathname === '/api/sessions') {
      throttle(req, 'pair', 10, 60_000);
      const { slug, otp } = await objectBody(req);
      if (typeof slug !== 'string' || !slugPattern.test(slug)) throw new HttpError(400, '주소 이름은 소문자, 숫자, 하이픈으로 2~32자입니다.');
      if (sessions.has(slug)) throw new HttpError(409, '이미 사용 중인 주소입니다.');
      if (res.destroyed) return;
      if (sessions.size >= 200) throw new HttpError(503, '세션이 가득 찼습니다.');
      const session: Session = {
        slug, controls: new Map(), viewers: new Set(),
        requesterIds: new Map(),
        scope: defaultScope, layout: defaultLayout, grid: defaultGrid, queue: [], nextId: 1,
      };
      bindOverlay(session, otp);
      sessions.set(slug, session);
      connectControl(session, res);
      publishQueue(session);
      publishDirectory();
      return;
    }
    if (method === 'GET' && pathname === '/api/overlay') {
      throttle(req, 'overlay', 12, 60_000);
      if (waiting.size >= 200) throw new HttpError(503, '대기 중인 OBS 소스가 너무 많습니다.');
      waitForPairing(res);
      return;
    }

    const [, slug, action, id] = /^\/api\/sessions\/([^/]+)(?:\/([^/]+)(?:\/([1-9]\d*))?)?$/.exec(pathname) ?? [];
    if (slug && slugPattern.test(slug)) {
      const session = sessions.get(slug);
      if (!session) throw new HttpError(404, '종료되었거나 없는 세션입니다.');
      if (method === 'GET' && action === 'events' && !id) {
        if (session.viewers.size >= 250) throw new HttpError(503, '접속자가 많습니다. 잠시 후 다시 시도하세요.');
        session.viewers.add(res);
        res.on('close', () => session.viewers.delete(res));
        openStream(res);
        frame(res, { scope: session.scope });
        return;
      }
      if (method === 'POST' && action === 'join' && !id) {
        throttle(req, 'join', 10, 60_000);
        const { otp } = await objectBody(req);
        if (res.destroyed) return;
        active(session);
        const join = session.join;
        if (!join || join.stream || typeof otp !== 'string' || otp !== join.otp) {
          throw new HttpError(403, '연결된 관리 화면에서 새 관리 OTP를 받아 입력하세요.');
        }
        join.stream = res;
        res.once('close', () => {
          if (sessions.get(slug) !== session || session.join !== join) return;
          clearJoin(session);
          publishControl(session);
        });
        openStream(res);
        frame(res, { waiting: true });
        publishControl(session);
        return;
      }
      if (action === 'join' && !id && method === 'PATCH') {
        requireControl(req, session);
        const { otp, approve } = await objectBody(req);
        active(session);
        requireControl(req, session);
        const join = session.join;
        if (!join?.stream || otp !== join.otp || join.stream.destroyed || join.stream.writableEnded) {
          throw new HttpError(404, '승인할 연결 요청이 없어요.');
        }
        if (typeof approve !== 'boolean') throw new HttpError(400, '승인 여부를 확인하세요.');
        clearJoin(session);
        if (approve) connectControl(session, join.stream, true);
        else {
          frame(join.stream, { joinError: '관리자가 연결을 거절했어요.' });
          finishStream(join.stream);
        }
        publishControl(session);
        res.writeHead(204).end();
        return;
      }
      if (action === 'join-code' && !id && method === 'POST') {
        requireControl(req, session);
        offerJoin(session);
        res.writeHead(204).end();
        return;
      }
      if (method === 'POST' && action === 'requests' && !id) {
        const client = throttle(req, 'request', 8, 60_000);
        const { songId, mode, level } = await objectBody(req);
        active(session);
        const song = typeof songId === 'number' ? songById.get(songId) : undefined;
        const chart = song?.charts.find(chart => chart.mode === mode && chart.level === level);
        if (!song || !chart || !allowsChart(session.scope, song, chart)) throw new HttpError(422, '현재 신청할 수 없는 곡 또는 채보입니다.');
        if (session.queue.length >= 50) throw new HttpError(409, '신청 대기열이 가득 찼습니다.');
        if (session.queue.some(entry => entry.songId === song.id && entry.mode === chart.mode && entry.level === chart.level)) {
          throw new HttpError(409, '같은 채보가 이미 대기열에 있습니다.');
        }
        let requesterId = session.requesterIds.get(client);
        if (requesterId === undefined) {
          requesterId = session.requesterIds.size + 1;
          session.requesterIds.set(client, requesterId);
        }
        session.queue.push({ id: session.nextId++, songId: song.id, requesterId, title: song.title, mode: chart.mode, level: chart.level });
        publishQueue(session);
        res.writeHead(204).end();
        return;
      }
      const management = (!id && (
        (method === 'PUT' && (action === 'scope' || action === 'layout' || action === 'grid')) ||
        (method === 'POST' && action === 'overlay') || (method === 'DELETE' && !action)
      )) || (method === 'DELETE' && action === 'queue' && id);
      if (management) {
        requireControl(req, session);
        if (method === 'DELETE' && !action) {
          endSession(session);
        } else if (method === 'DELETE') {
          const index = session.queue.findIndex(entry => entry.id === Number(id));
          if (index === -1) throw new HttpError(404, '대기열에 없는 신청입니다.');
          session.queue.splice(index, 1);
          publishQueue(session);
        } else {
          const body = await objectBody(req);
          active(session);
          requireControl(req, session);
          if (action === 'scope') {
            session.scope = parseScope(body);
            publishScope(session);
          } else if (action === 'layout') {
            session.layout = parseLayout(body);
            publishQueue(session);
          } else if (action === 'grid') {
            session.grid = parseGrid(body);
            publishQueue(session);
          } else {
            throttle(req, 'pair', 10, 60_000);
            bindOverlay(session, body.otp);
            publishQueue(session);
          }
        }
        res.writeHead(204).end();
        return;
      }
    }

    if (method === 'GET' || method === 'HEAD') {
      const asset = /^\/assets\/([\w.-]+\.(js|css|woff2))$/.exec(pathname);
      const isPage = pathname === '/' || pathname === '/control' || pathname === '/control/' ||
        pathname === '/o' || pathname === '/o/' ||
        (pathname.startsWith('/s/') && slugPattern.test(pathname.slice(3)));
      if (isPage || asset) {
        const content = await readFile(new URL(asset ? `assets/${asset[1]}` : 'index.html', dist)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          throw new HttpError(isPage ? 503 : 404, isPage ? '먼저 앱을 빌드하세요.' : '파일을 찾을 수 없습니다.');
        });
        const contentType = !asset ? 'text/html; charset=utf-8'
          : asset[2] === 'js' ? 'text/javascript; charset=utf-8'
          : asset[2] === 'css' ? 'text/css; charset=utf-8' : 'font/woff2';
        res.writeHead(200, {
          'Content-Type': contentType, 'Content-Length': content.length,
          ...(asset ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {}),
        }).end(method === 'HEAD' ? undefined : content);
        return;
      }
    }
    throw new HttpError(404, '페이지를 찾을 수 없습니다.');
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    void route(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof HttpError) json(res, error.status, { error: error.message });
      else {
        console.error(error);
        json(res, 500, { error: '서버 오류가 발생했습니다.' });
      }
    });
  });
  const heartbeat = setInterval(() => {
    for (const stream of directory) send(stream, ': heartbeat\n\n');
    for (const { stream } of waiting.values()) send(stream, ': heartbeat\n\n');
    for (const session of sessions.values()) {
      for (const control of session.controls.values()) send(control, ': heartbeat\n\n');
      if (session.join?.stream) send(session.join.stream, ': heartbeat\n\n');
      if (session.overlay) send(session.overlay, ': heartbeat\n\n');
      for (const viewer of session.viewers) send(viewer, ': heartbeat\n\n');
    }
    const now = Date.now();
    for (const [key, record] of rates) if (record.until <= now) rates.delete(key);
  }, 15_000).unref();
  server.on('close', () => {
    clearInterval(heartbeat);
    for (const stream of directory) finishStream(stream);
    for (const overlay of waiting.values()) {
      overlay.stream.off('close', overlay.stop);
      overlay.stop();
      finishStream(overlay.stream);
    }
    for (const session of sessions.values()) endSession(session);
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 8787);
  const server = createApp({ trustCloudflare: process.env.TRUST_CLOUDFLARE === '1' });
  server.listen(port, host, () => console.log(`Listening on ${host}:${port}`));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => { server.close(); server.closeAllConnections(); });
  }
}
