import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import { allowsChart, chartLabel, MAX_OVERLAY_COLUMNS, MAX_OVERLAY_ROWS, MODES } from './domain.ts';
import { LayoutEditor, layoutStyle } from './LayoutEditor.tsx';
import type {
  Chart, ControlMessage, ControlState, Mode, OverlayGrid, OverlayLayout, OverlayState, QueueEntry, RequestState, Scope, Song,
} from './domain.ts';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/noto-sans-kr';
import './style.css';

const slugPattern = '[a-z0-9]+(?:-[a-z0-9]+)*';
const slugHint = '영문 소문자와 숫자 2~32자. 하이픈(-)은 글자 사이에만 쓸 수 있어요.';
const modeNames: Record<Mode, string> = {
  S: '싱글', D: '더블', HDB: '하프 더블', C: '코옵',
};
const resultsPageSize = 24;

const sessionPath = (slug: string) => `/api/sessions/${encodeURIComponent(slug)}`;
const requestUrl = (slug: string) => `${location.origin}/s/${encodeURIComponent(slug)}`;
const overlayUrl = `${location.origin}/o/`;

function decodePart(value: string): string {
  try { return decodeURIComponent(value); } catch { return ''; }
}

class ApiError extends Error {}

async function checked(response: Response): Promise<Response> {
  if (response.ok) return response;
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  throw new ApiError(typeof body?.error === 'string' ? body.error : '요청을 처리하지 못했어요.');
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function json(body: unknown) {
  return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

type StreamState<T> = { kind: 'loading' | 'invalid' | 'ended' } | { kind: 'ready'; value: T };

function useEventStream<T>(url: string | null): StreamState<T> {
  const [state, setState] = useState<StreamState<T>>({ kind: url ? 'loading' : 'invalid' });
  useEffect(() => {
    if (!url) return;
    const source = new EventSource(url);
    let active = true;
    let received = false;
    const finish = (kind: 'invalid' | 'ended') => {
      if (!active) return;
      active = false;
      source.close();
      setState({ kind });
    };
    const pagehide = () => finish('ended');
    source.onmessage = ({ data }) => {
      if (!active) return;
      try {
        const value = JSON.parse(data) as T;
        received = true;
        setState({ kind: 'ready', value });
      } catch {
        finish(received ? 'ended' : 'invalid');
      }
    };
    source.addEventListener('end', () => finish('ended'));
    source.onerror = () => finish(received ? 'ended' : 'invalid');
    window.addEventListener('pagehide', pagehide);
    return () => {
      window.removeEventListener('pagehide', pagehide);
      active = false;
      source.close();
    };
  }, [url]);
  return state;
}

interface PairAttempt {
  controller: AbortController;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
}

type PairState = { kind: 'idle' | 'connecting' | 'waiting' | 'ended' }
  | { kind: 'paired'; slug: string; key: string; value: ControlState };

function stopPair(attempt: PairAttempt) {
  if (attempt.reader) void attempt.reader.cancel().catch(() => {});
  attempt.controller.abort();
}

async function readControlStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onState: (value: ControlMessage) => void,
) {
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let start = 0;
    for (let boundary = buffer.indexOf('\n\n'); boundary !== -1; boundary = buffer.indexOf('\n\n', start)) {
      const frame = buffer.slice(start, boundary);
      start = boundary + 2;
      let event = 'message';
      let data: string | undefined;
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trimStart();
        if (line.startsWith('data:')) {
          const text = line.slice(line.startsWith('data: ') ? 6 : 5);
          data = data === undefined ? text : `${data}\n${text}`;
        }
      }
      if (event === 'end') return;
      if (event === 'message' && data !== undefined) onState(JSON.parse(data) as ControlMessage);
    }
    buffer = buffer.slice(start);
  }
}

function Site({ section, children }: { section: string; children: ReactNode }) {
  return (
    <div className="site">
      <header className="topbar">
        <div className="topbar-inner">
          <a className="brand" href="/"><span className="brand-mark" aria-hidden="true">▰</span> PIU STREAM</a>
          <nav className="topbar-nav" aria-label="페이지">
            <a href="/" aria-current={section === '방송 목록' ? 'page' : undefined}>방송 목록</a>
            <a href="/control" aria-current={section === '방송 관리' ? 'page' : undefined}>방송 관리</a>
          </nav>
        </div>
      </header>
      <main className="site-main">{children}</main>
    </div>
  );
}

function Intro({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="intro">
      <p className="eyebrow">PUMP IT UP / PHOENIX 2</p>
      <h1>{title}</h1>
      <p>{children}</p>
    </div>
  );
}

function StatusPanel({ title, children }: { title: string; children: ReactNode }) {
  return <section className="panel status-panel" role="status"><h2>{title}</h2>{children}</section>;
}

function SessionDirectory() {
  const directory = useEventStream<string[]>('/api/sessions');
  return (
    <Site section="방송 목록">
      <Intro title="진행 중인 방송">방송을 골라 신청곡을 보내세요.</Intro>
      {directory.kind === 'loading' ? (
        <StatusPanel title="방송 목록 불러오는 중…"><p>서버에 연결하고 있어요.</p></StatusPanel>
      ) : directory.kind !== 'ready' ? (
        <StatusPanel title="방송 목록을 열 수 없어요"><p><a href="/">목록 새로고침</a></p></StatusPanel>
      ) : directory.value.length ? (
        <ul className="session-directory" role="list" aria-label="진행 중인 방송">
          {directory.value.map(slug => (
            <li key={slug}><a className="panel" href={`/s/${encodeURIComponent(slug)}`}>{slug}</a></li>
          ))}
        </ul>
      ) : (
        <StatusPanel title="진행 중인 방송이 없어요"><p>방송이 시작되면 여기에 표시돼요.</p></StatusPanel>
      )}
    </Site>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState('');
  async function copy() {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        setStatus('복사했어요.');
        return;
      } catch {
        // Plain HTTP and browsers that block the Clipboard API can still copy a selection.
      }
    }
    const field = input.current;
    if (!field) return;
    field.focus({ preventScroll: true });
    field.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { /* leave the URL selected */ }
    setStatus(copied ? '복사했어요.' : '자동 복사가 차단됐어요. 선택한 주소를 복사 단축키로 복사해 주세요.');
  }
  return (
    <div className="copy-field">
      <label htmlFor={id}>{label}</label>
      <div className="copy-row">
        <input ref={input} id={id} className="field mono" value={value} readOnly />
        <button className="button-secondary" type="button" onClick={() => void copy()}
          aria-label={`${label} 복사`}>복사</button>
      </div>
      <span className="help" role="status">{status}</span>
    </div>
  );
}

function ControlPage() {
  const [slug, setSlug] = useState('');
  const [joining, setJoining] = useState(false);
  const [otp, setOtp] = useState('');
  const [pairError, setPairError] = useState('');
  const [pair, setPair] = useState<PairState>({ kind: 'idle' });
  const pairAttempt = useRef<PairAttempt | null>(null);

  useEffect(() => {
    const close = () => {
      const attempt = pairAttempt.current;
      if (!attempt) return;
      pairAttempt.current = null;
      stopPair(attempt);
    };
    const pagehide = () => {
      if (!pairAttempt.current) return;
      close();
      setPair({ kind: 'ended' });
    };
    window.addEventListener('pagehide', pagehide);
    return () => {
      window.removeEventListener('pagehide', pagehide);
      close();
    };
  }, []);

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pairAttempt.current) return;
    const attempt: PairAttempt = { controller: new AbortController() };
    pairAttempt.current = attempt;
    setPair({ kind: 'connecting' });
    setPairError('');
    let key: string | null = null;
    try {
      const endpoint = joining ? `${sessionPath(slug)}/join` : '/api/sessions';
      const response = await checked(await fetch(endpoint, {
        method: 'POST', signal: attempt.controller.signal, ...json(joining ? { otp } : { slug, otp }),
      }));
      if (attempt.controller.signal.aborted) return;
      key = response.headers.get('X-Control-Key');
      if (!response.body || (!key && !joining)) throw new Error('Incomplete control stream');
      attempt.reader = response.body.getReader();
      await readControlStream(attempt.reader, (value) => {
        if (attempt.controller.signal.aborted) return;
        if ('controlKey' in value) {
          key = value.controlKey;
          setOtp('');
        } else if ('waiting' in value) setPair({ kind: 'waiting' });
        else if ('joinError' in value) throw new ApiError(value.joinError);
        else if (key) {
          setOtp('');
          setPair({ kind: 'paired', slug, key, value });
        }
      });
      if (!attempt.controller.signal.aborted) setPair({ kind: 'ended' });
    } catch (error) {
      if (attempt.controller.signal.aborted) return;
      if (key) {
        setPair({ kind: 'ended' });
      } else {
        setPairError(errorText(error, '관리 화면을 연결하지 못했어요. 연결 상태를 확인해 주세요.'));
        setPair({ kind: 'idle' });
      }
    } finally {
      if (pairAttempt.current === attempt) {
        pairAttempt.current = null;
        stopPair(attempt);
      }
    }
  }

  const connecting = pair.kind === 'connecting' || pair.kind === 'waiting';
  return (
    <Site section="방송 관리">
      <Intro title="방송 신청곡 관리">방송별 신청곡과 OBS 대기열을 관리하세요.</Intro>
      {pair.kind === 'paired' ? (
        <ControlSession slug={pair.slug} controlKey={pair.key} state={pair.value} />
      ) : pair.kind === 'ended' ? (
        <section className="panel status-panel">
          <h2>관리 연결이 종료되었어요</h2>
          <p role="status">다른 관리 창이 열려 있다면 새 관리 OTP를 받아 연결을 요청할 수 있어요.</p>
          <button className="button-primary" type="button" onClick={() => {
            setOtp('');
            setPair({ kind: 'idle' });
          }}>다시 설정하기</button>
        </section>
      ) : (
        <>
          <aside className="caution">
            <strong>새 세션은 방송에 내보내기 전에 연결하세요</strong>
            <p>OBS 미리보기의 OTP가 사라진 뒤 소스를 방송 화면에 올리세요. 기존 세션에 관리 화면을 추가할 때는 연결된 관리자에게 관리 OTP와 승인을 요청하세요.</p>
          </aside>
          <div className="setup-grid">
            <section className="panel">
              <p className="eyebrow">01 / 방송 PC</p>
              <h2>OBS 오버레이 열기</h2>
              <p className="muted">OBS 브라우저 소스에 이 고정 주소를 한 번만 설정하세요. 화면을 열면 조작 없이 OTP가 표시돼요.</p>
              <CopyField label="고정 OBS 오버레이 URL" value={overlayUrl} />
              <p className="help">소스가 보이지 않을 때 종료하거나 장면을 활성화할 때 새로고침하는 옵션은 끄세요.</p>
            </section>
            <section className="panel">
              <p className="eyebrow">02 / 관리 노트북</p>
              <h2>세션 관리 연결</h2>
              <form className="stack" onSubmit={connect}>
                <fieldset className="options-grid" disabled={connecting}>
                  <legend>연결 방식</legend>
                  <label className="choice"><input type="radio" name="control-mode" checked={!joining}
                    onChange={() => { setJoining(false); setOtp(''); setPairError(''); }} /> 새 세션 만들기</label>
                  <label className="choice"><input type="radio" name="control-mode" checked={joining}
                    onChange={() => { setJoining(true); setOtp(''); setPairError(''); }} /> 기존 세션 연결</label>
                </fieldset>
                <div className="field-group">
                  <label htmlFor="pair-slug">방송 슬러그</label>
                  <input id="pair-slug" className="field" autoComplete="off" autoCapitalize="none"
                    spellCheck={false} placeholder="예: friday-pump" required minLength={2} maxLength={32}
                    pattern={slugPattern} value={slug} onChange={(event) => setSlug(event.target.value)}
                    aria-describedby="pair-slug-help" disabled={connecting} />
                  <span id="pair-slug-help" className="help">{slugHint}</span>
                </div>
                <div className="field-group">
                  <label htmlFor="pair-otp">{joining ? '관리 OTP' : 'OBS 일회용 코드 (OTP)'}</label>
                  <input id="pair-otp" className="field mono" autoComplete="one-time-code" inputMode="numeric"
                    placeholder="숫자 8자리" required pattern="[0-9]{8}" maxLength={8}
                    aria-describedby="otp-help" value={otp} onChange={(event) => setOtp(event.target.value)}
                    disabled={connecting} />
                  <span id="otp-help" className="help">{joining ? '현재 관리자가 발급한 OTP를 입력하세요.'
                    : 'OBS 미리보기에 보이는 최신 OTP를 입력하세요. 연결 전에는 5분마다 바뀌어요.'}</span>
                </div>
                {pair.kind === 'waiting' ? (
                  <>
                    <p role="status">관리자 승인을 기다리는 중이에요.</p>
                    <button type="button" className="button-secondary" onClick={() => {
                      const attempt = pairAttempt.current;
                      if (attempt) stopPair(attempt);
                      pairAttempt.current = null;
                      setOtp('');
                      setPair({ kind: 'idle' });
                    }}>요청 취소</button>
                  </>
                ) : (
                  <button type="submit" className="button-primary" disabled={connecting}>
                    {connecting ? '연결하는 중…' : joining ? '연결 요청' : '세션 만들고 연결'}
                  </button>
                )}
                {pairError && <p className="form-error" role="alert">{pairError}</p>}
              </form>
            </section>
          </div>
        </>
      )}
    </Site>
  );
}

type ScopeDraft = Omit<Scope, 'minLevel' | 'maxLevel'> & { minLevel: string; maxLevel: string };
type MutationArea = 'scope' | 'queue' | 'end' | 'overlay' | 'layout' | 'grid' | 'join';

function ControlSession({ slug, controlKey, state }: { slug: string; controlKey: string; state: ControlState }) {
  const [overlayOtp, setOverlayOtp] = useState('');
  const [edits, setEdits] = useState<Partial<ScopeDraft>>({});
  const draft = { ...state.scope, minLevel: String(state.scope.minLevel), maxLevel: String(state.scope.maxLevel), ...edits };
  const [gridEdits, setGridEdits] = useState<{ rows?: string; columns?: string }>({});
  const gridRows = gridEdits.rows ?? String(state.grid.rows);
  const gridColumns = gridEdits.columns ?? String(state.grid.columns);
  const [busy, setBusy] = useState<MutationArea | null>(null);
  const [notice, setNotice] = useState<{ area: MutationArea; error?: boolean; text: string } | null>(null);

  async function mutate(area: MutationArea, method: string, suffix: string, body?: unknown) {
    if (busy) return;
    setBusy(area);
    setNotice(null);
    const payload = body === undefined ? undefined : json(body);
    try {
      await checked(await fetch(`${sessionPath(slug)}${suffix}`, {
        ...payload,
        method,
        headers: { ...payload?.headers, Authorization: `Bearer ${controlKey}` },
      }));
      if (area === 'scope') {
        setEdits({});
        setNotice({ area, text: '신청 범위를 저장했어요.' });
      }
      if (area === 'grid') {
        setGridEdits({});
        setNotice({ area, text: '그리드 설정을 저장했어요.' });
      }
      if (area === 'overlay') setOverlayOtp('');
    } catch (error) {
      setNotice({ area, error: true, text: errorText(error, '변경하지 못했어요. 연결 상태를 확인해 주세요.') });
    } finally {
      setBusy(null);
    }
  }

  function changeDraft(change: Partial<ScopeDraft>) {
    setEdits(current => ({ ...current, ...change }));
    if (notice?.area === 'scope') setNotice(null);
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const minLevel = Number(draft.minLevel);
    const maxLevel = Number(draft.maxLevel);
    if (!draft.modes.length || minLevel > maxLevel) {
      setNotice({ area: 'scope', error: true, text: !draft.modes.length
        ? '채보 모드를 하나 이상 선택해 주세요.' : '최소 레벨은 최대 레벨보다 높을 수 없어요.' });
      return;
    }
    void mutate('scope', 'PUT', '/scope', { ...draft, minLevel, maxLevel });
  }

  function renderNotice(area: MutationArea) {
    return notice?.area === area && (
      <p className={notice.error ? 'form-error' : 'form-success'} role={notice.error ? 'alert' : 'status'}>
        {notice.text}
      </p>
    );
  }

  const queue = state.queue;

  return (
    <div className="live-layout">
      <section className="panel live-summary">
        <div className="section-heading">
          <div>
            <p className="eyebrow">{state.overlayConnected && <span className="status-dot" />}
              {state.overlayConnected ? 'OBS 연결됨' : 'OBS 연결 끊김'}</p>
            <h2>{slug}</h2>
          </div>
          <button className="button-danger" type="button" disabled={busy !== null}
            onClick={() => void mutate('end', 'DELETE', '')}>
            {busy === 'end' ? '종료 중…' : '방송 세션 종료'}
          </button>
        </div>
        <CopyField label="공개 신청 URL" value={requestUrl(slug)} />
        <p className="help">마지막 관리 탭을 닫으면 세션이 종료돼요. OBS가 끊겨도 관리 창이 열려 있으면 세션과 대기열은 유지돼요.</p>
        <div className="stack">
          <h3>다른 컴퓨터에서 관리 화면 연결</h3>
          <p className="help">다른 컴퓨터에서 기존 세션 연결을 선택하고 방송 슬러그와 아래 코드를 입력하세요. 코드는 한 번만 쓸 수 있고 5분 뒤 만료돼요.</p>
          {state.join && <p>관리 OTP: <strong className="mono">{state.join.otp}</strong></p>}
          {state.join?.waiting ? (
            <div className="stack">
              <p role="status">관리 화면 연결 요청이 도착했어요. 본인이 요청한 연결만 승인하세요.</p>
              <div className="options-grid">
                <button type="button" className="button-primary" disabled={busy !== null}
                  onClick={() => void mutate('join', 'PATCH', '/join', { otp: state.join?.otp, approve: true })}>연결 승인</button>
                <button type="button" className="button-secondary" disabled={busy !== null}
                  onClick={() => void mutate('join', 'PATCH', '/join', { otp: state.join?.otp, approve: false })}>연결 거절</button>
              </div>
            </div>
          ) : (
            <button type="button" className="button-secondary" disabled={busy !== null}
              onClick={() => void mutate('join', 'POST', '/join-code')}>{state.join ? '관리 OTP 다시 발급' : '관리 OTP 발급'}</button>
          )}
          {renderNotice('join')}
        </div>
        {renderNotice('end')}
        <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          void mutate('overlay', 'POST', '/overlay', { otp: overlayOtp });
        }}>
          <h3>OBS 오버레이 다시 연결</h3>
          <p className="help">송출에 보이지 않는 상태에서 같은 OBS 소스 주소를 다시 열고, 새로 뜬 OTP를 입력하세요.</p>
          <div className="field-group">
            <label htmlFor="overlay-otp">새 OBS OTP</label>
            <input id="overlay-otp" className="field mono" autoComplete="one-time-code" inputMode="numeric"
              required pattern="[0-9]{8}" maxLength={8} value={overlayOtp} disabled={busy !== null}
              onChange={(event) => setOverlayOtp(event.target.value)} />
          </div>
          <button className="button-secondary" type="submit" disabled={busy !== null}>오버레이 다시 연결</button>
          {renderNotice('overlay')}
        </form>
      </section>
      <section className="panel">
        <h2>신청 범위</h2>
        <p className="muted">저장한 범위는 새로 들어오는 신청에만 적용돼요.</p>
        <form className="stack" onSubmit={save}>
          <fieldset disabled={busy !== null} className="stack">
            <fieldset>
              <legend>채보 모드</legend>
              <div className="options-grid">
                {MODES.map((mode) => (
                  <label className="choice" key={mode}>
                    <input type="checkbox" checked={draft.modes.includes(mode)} onChange={(event) => {
                      changeDraft({ modes: event.target.checked
                        ? MODES.filter((item) => item === mode || draft.modes.includes(item))
                        : draft.modes.filter((item) => item !== mode) });
                    }} />
                    <span><strong>{mode}</strong> {modeNames[mode]}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend>레벨</legend>
              <div className="level-grid">
                <div className="field-group">
                  <label htmlFor="min-level">최소 레벨</label>
                  <input id="min-level" className="field" type="number" min={1} max={29} required value={draft.minLevel}
                    onChange={(event) => changeDraft({ minLevel: event.target.value })} />
                </div>
                <div className="field-group">
                  <label htmlFor="max-level">최대 레벨</label>
                  <input id="max-level" className="field" type="number" min={1} max={29} required value={draft.maxLevel}
                    onChange={(event) => changeDraft({ maxLevel: event.target.value })} />
                </div>
              </div>
              <p className="help">코옵의 인원수에는 적용되지 않아요. ‘??’ 채보는 1–29 전체 범위에서만 받을 수 있어요.</p>
            </fieldset>
            <fieldset>
              <legend>곡과 채보 종류</legend>
              <div className="options-grid">
                <label className="choice"><input type="checkbox" checked={draft.allowPremium}
                  onChange={(event) => changeDraft({ allowPremium: event.target.checked })} /> 프리미엄 곡·채보 포함</label>
                <label className="choice"><input type="checkbox" checked={draft.allowSteam}
                  onChange={(event) => changeDraft({ allowSteam: event.target.checked })} /> 스팀 곡·채보 포함</label>
              </div>
            </fieldset>
          </fieldset>
          <button className="button-primary" type="submit" disabled={busy !== null}>
            {busy === 'scope' ? '저장 중…' : '범위 저장'}
          </button>
          {renderNotice('scope')}
        </form>
      </section>
      <section className="panel queue-panel">
        <h2>신청곡 대기열 <span className="count">{queue.length}</span></h2>
        <p className="muted">접수한 곡은 바로 OBS에 표시돼요. 처리한 곡은 삭제하세요.</p>
        {renderNotice('queue')}
        {queue.length ? (
          <ol className="queue-list" role="list" aria-label="신청곡">
            {queue.map((entry) => (
              <li key={entry.id} className="queue-item">
                <div className="queue-song">
                  <span className="tag">신청자 #{entry.requesterId}</span>
                  <strong>{entry.title}</strong><span className="tag">{chartLabel(entry)}</span>
                </div>
                <button className="button-secondary button-small" type="button" disabled={busy !== null}
                  onClick={() => void mutate('queue', 'DELETE', `/queue/${entry.id}`)}>삭제</button>
              </li>
            ))}
          </ol>
        ) : <p className="empty">아직 신청곡이 없어요.</p>}
      </section>
      <section className="panel overlay-layout-panel">
        <h2>OBS 대기열 배치</h2>
        <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          void mutate('grid', 'PUT', '/grid', { rows: Number(gridRows), columns: Number(gridColumns) });
        }}>
          <div className="level-grid">
            <div className="field-group">
              <label htmlFor="overlay-rows">그리드 행</label>
              <input id="overlay-rows" className="field" type="number" min={1} max={MAX_OVERLAY_ROWS}
                required disabled={busy !== null} value={gridRows}
                onChange={event => setGridEdits({ ...gridEdits, rows: event.target.value })} />
            </div>
            <div className="field-group">
              <label htmlFor="overlay-columns">그리드 열</label>
              <input id="overlay-columns" className="field" type="number" min={1} max={MAX_OVERLAY_COLUMNS}
                required disabled={busy !== null} value={gridColumns}
                onChange={event => setGridEdits({ ...gridEdits, columns: event.target.value })} />
            </div>
          </div>
          <button type="submit" className="button-primary" disabled={busy !== null}>그리드 저장</button>
          {renderNotice('grid')}
        </form>
        <LayoutEditor layout={state.layout} disabled={busy !== null}
          onCommit={(layout: OverlayLayout) => mutate('layout', 'PUT', '/layout', layout)}>
          <QueueOverlay slug={slug} queue={queue} grid={state.grid} />
        </LayoutEditor>
        {renderNotice('layout')}
      </section>
    </div>
  );
}

function OverlayPage() {
  const overlay = useEventStream<OverlayState>('/api/overlay');
  const title = overlay.kind === 'loading' ? 'OBS 연결 중…' : overlay.kind === 'invalid'
    ? 'OBS에 연결하지 못했어요' : '오버레이 연결이 종료되었어요';
  if (overlay.kind !== 'ready') {
    return (
      <main className="overlay">
        <div className="overlay-status" role="status">
          <strong>{title}</strong>
          {overlay.kind === 'invalid' && <p>서버 연결을 확인하세요.</p>}
          {overlay.kind === 'ended' && <p>다시 연결하려면 송출 전에 같은 주소를 새로고침하세요.</p>}
        </div>
      </main>
    );
  }
  if ('otp' in overlay.value) {
    return (
      <main className="overlay">
        <section className="overlay-card overlay-pair">
          <p className="eyebrow">설정 모드 · 송출 금지</p>
          <h1>관리 화면 연결 코드</h1>
          <p className="overlay-code mono">{overlay.value.otp}</p>
          <p>노트북에서 새 세션을 만들거나 기존 세션의 오버레이를 다시 연결할 때 이 코드를 입력하세요.</p>
          <p className="overlay-warning">코드가 사라진 뒤 방송에 내보내세요.</p>
        </section>
      </main>
    );
  }
  const { slug, queue, layout, grid } = overlay.value;
  return (
    <main className="overlay overlay-canvas">
      <div className="overlay-bounds" style={layoutStyle(layout)}>
        <QueueOverlay slug={slug} queue={queue} grid={grid} />
      </div>
    </main>
  );
}

function QueueOverlay({ slug, queue, grid }: { slug: string; queue: QueueEntry[]; grid: OverlayGrid }) {
  const capacity = grid.rows * grid.columns;
  const remaining = queue.length - capacity;
  const gridStyle = { '--queue-rows': grid.rows, '--queue-columns': grid.columns } as CSSProperties;
  return (
    <section className="overlay-card overlay-live">
      <div className="overlay-heading">
        <h1>신청곡 대기열</h1>
        <span className="overlay-count">{remaining > 0 ? `${capacity} (+${remaining})` : queue.length}</span>
      </div>
      {queue.length ? (
        <ol className="overlay-queue" role="list" aria-label="신청곡" style={gridStyle}>
          {(remaining > 0 ? queue.slice(0, capacity) : queue).map((entry) => (
            <li key={entry.id}>
              <span className="overlay-title">{entry.title}</span>
              <span className="overlay-chart">{chartLabel(entry)}</span>
              <span className="overlay-requester" title="신청자 번호">#{entry.requesterId}</span>
            </li>
          ))}
        </ol>
      ) : <p className="overlay-empty">아직 신청곡이 없어요.</p>}
      <div className="overlay-link"><span>신청곡 보내기</span><strong>{requestUrl(slug)}</strong></div>
    </section>
  );
}

function RequestPage({ slug }: { slug: string }) {
  const request = useEventStream<RequestState>(slug ? `${sessionPath(slug)}/events` : null);
  return (
    <Site section="시청자 신청">
      <Intro title="신청곡 보내기">{slug && <><strong>{slug}</strong> 방송에 </>}로그인 없이 곡과 채보를 신청하세요.</Intro>
      <div className="request-layout">
        {request.kind === 'invalid' ? (
          <StatusPanel title="신청 주소가 유효하지 않아요"><p>주소를 확인하거나 방송자에게 새 신청 주소를 물어보세요.</p></StatusPanel>
        ) : request.kind === 'ended' ? (
          <StatusPanel title="세션이 종료되었어요"><p>이 방송에는 더 이상 신청곡을 보낼 수 없어요.</p></StatusPanel>
        ) : request.kind === 'loading' ? (
          <StatusPanel title="세션 확인 중…"><p>방송에 연결하고 있어요.</p></StatusPanel>
        ) : request.kind === 'ready' && (
          <RequestForm slug={slug} scope={request.value.scope} />
        )}
      </div>
    </Site>
  );
}

const searchText = (text: string) => text.normalize('NFKC').toLowerCase();
const chartKey = ({ mode, level }: Chart) => `${mode}:${level}`;

function RequestForm({ slug, scope }: { slug: string; scope: Scope }) {
  const [catalog, setCatalog] = useState<Song[] | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [query, setQuery] = useState('');
  const [difficulty, setDifficulty] = useState('');
  const [shown, setShown] = useState(resultsPageSize);
  const [songId, setSongId] = useState<number | null>(null);
  const [chosenChart, setChosenChart] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [responseError, setResponseError] = useState('');
  const [sent, setSent] = useState<{ title: string; chart: string } | null>(null);
  const submitted = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await checked(await fetch('/api/catalog', { signal: controller.signal }));
        const songs = await response.json() as Song[];
        if (!controller.signal.aborted) setCatalog(songs);
      } catch (error) {
        if (!controller.signal.aborted) {
          setCatalogError(errorText(error, '곡 목록을 불러오지 못했어요. 페이지를 다시 열어 주세요.'));
        }
      }
    })();
    return () => controller.abort();
  }, []);

  const { available, difficulties } = useMemo(() => {
    const options = new Map<string, Chart>();
    const available = (catalog ?? []).flatMap((song) => {
      const charts = song.charts.filter((chart) => allowsChart(scope, song, chart));
      if (!charts.length) return [];
      for (const chart of charts) options.set(chartKey(chart), chart);
      return [{ song, charts, search: searchText(`${song.title} ${song.koreanTitle ?? ''} ${song.artist}`) }];
    });
    const difficulties = [...options].sort(([, a], [, b]) =>
      MODES.indexOf(a.mode) - MODES.indexOf(b.mode) || (a.level ?? Infinity) - (b.level ?? Infinity));
    return { available, difficulties };
  }, [catalog, scope]);
  const activeDifficulty = difficulties.some(([key]) => key === difficulty) ? difficulty : '';
  const eligibleSongs = useMemo(() => !activeDifficulty ? available
    : available.filter(({ charts }) => charts.some((chart) => chartKey(chart) === activeDifficulty)),
  [available, activeDifficulty]);
  const matches = useMemo(() => {
    const terms = searchText(query).trim().split(/\s+/).filter(Boolean);
    return terms.length ? eligibleSongs.filter((item) => terms.every((term) => item.search.includes(term))) : eligibleSongs;
  }, [eligibleSongs, query]);
  const selection = songId === null ? undefined : eligibleSongs.find(({ song }) => song.id === songId);
  const chart = selection?.charts.find((item) => chartKey(item) === (activeDifficulty || chosenChart));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selection || !chart || submitted.current) return;
    const { song } = selection;
    submitted.current = true;
    setSending(true);
    setResponseError('');
    try {
      await checked(await fetch(`${sessionPath(slug)}/requests`, {
        method: 'POST', ...json({ songId: song.id, mode: chart.mode, level: chart.level }),
      }));
      setSent({ title: song.title, chart: chartLabel(chart) });
    } catch (error) {
      submitted.current = false;
      setResponseError(errorText(error, '신청을 보내지 못했어요. 연결 상태를 확인해 주세요.'));
    } finally {
      setSending(false);
    }
  }

  if (catalogError) return <StatusPanel title="곡 목록을 열 수 없어요"><p>{catalogError}</p></StatusPanel>;
  if (!catalog) return <StatusPanel title="곡 목록 불러오는 중…"><p>PHOENIX 2 신청곡 목록을 준비하고 있어요.</p></StatusPanel>;
  if (sent) {
    return (
      <StatusPanel title="신청을 보냈어요">
        <p><strong>{sent.title}</strong> <span className="tag">{sent.chart}</span></p>
        <p>OBS 대기열에 바로 표시돼요.</p>
        <button className="button-secondary" type="button" onClick={() => {
          submitted.current = false;
          setSongId(null);
          setChosenChart(null);
          setSent(null);
        }}>다른 곡 신청</button>
      </StatusPanel>
    );
  }
  return (
    <form className="panel request-form stack" onSubmit={submit}>
      <fieldset className="stack" disabled={sending}>
        <div className="field-group">
          <label htmlFor="song-search">곡 검색</label>
          <input id="song-search" className="field" type="search" autoComplete="off" value={query}
            placeholder="곡 이름 또는 아티스트" onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
            }} onChange={(event) => {
              setQuery(event.target.value);
              setShown(resultsPageSize);
            }} />
        </div>
        <div className="field-group">
          <label htmlFor="difficulty-filter">난이도</label>
          <select id="difficulty-filter" className="field" value={activeDifficulty} onChange={(event) => {
            setDifficulty(event.target.value);
            setShown(resultsPageSize);
            setSongId(null);
            setChosenChart(null);
            setResponseError('');
          }}>
            <option value="">모든 난이도</option>
            {difficulties.map(([key, chart]) => <option key={key} value={key}>{chartLabel(chart)}</option>)}
          </select>
          <span className="help" role="status">{query.trim() || activeDifficulty ? '검색 결과' : '신청 가능'} {matches.length}곡</span>
        </div>
        {matches.length ? (
          <>
            <ul className="song-results" role="list" aria-label="곡 검색 결과">
              {matches.slice(0, shown).map(({ song }) => (
                <li key={song.id}>
                  <button type="button" className="song-option" aria-pressed={songId === song.id} onClick={() => {
                    if (songId !== song.id) {
                      setSongId(song.id);
                      setChosenChart(null);
                      setResponseError('');
                    }
                  }}>
                    <strong>{song.title}</strong>
                    <span>{song.koreanTitle && song.koreanTitle !== song.title ? `${song.koreanTitle} · ` : ''}{song.artist}</span>
                  </button>
                </li>
              ))}
            </ul>
            {matches.length > shown && <button type="button" className="button-secondary"
              onClick={() => setShown((count) => count + resultsPageSize)}>곡 더 보기</button>}
          </>
        ) : <p className="empty">{query.trim() || activeDifficulty ? '검색어와 난이도에 맞는 신청 가능 곡이 없어요.' : '현재 신청 가능한 곡이 없어요.'}</p>}
        <fieldset className="chart-picker">
          <legend>채보 선택</legend>
          {selection ? (
            <>
              <p className="selected-title">{selection.song.title}</p>
              <div className="chart-options">
                {(activeDifficulty && chart ? [chart] : selection.charts).map((item) => (
                  <label className="choice" key={chartKey(item)}>
                    <input type="radio" name="chart" value={chartKey(item)} checked={item === chart}
                      onChange={(event) => { setChosenChart(event.target.value); setResponseError(''); }} />
                    <span>{chartLabel(item)}</span>
                  </label>
                ))}
              </div>
              {chosenChart && !chart && <p className="help" role="status">신청 범위가 바뀌었어요. 채보를 다시 선택해 주세요.</p>}
            </>
          ) : <p className="help" role="status">{songId === null ? '먼저 신청할 곡을 선택해 주세요.' : '신청 범위가 바뀌었어요. 곡을 다시 선택해 주세요.'}</p>}
        </fieldset>
      </fieldset>
      <button type="submit" className="button-primary" disabled={!selection || !chart || sending}>
        {sending ? '보내는 중…' : '신청곡 보내기'}
      </button>
      {responseError && <p className="form-error" role="alert">{responseError}</p>}
    </form>
  );
}

function App() {
  if (location.pathname === '/') return <SessionDirectory />;
  if (location.pathname === '/control' || location.pathname === '/control/') return <ControlPage />;
  if (location.pathname === '/o/' || location.pathname === '/o') return <OverlayPage />;
  const match = /^\/s\/([^/]+)\/?$/.exec(location.pathname);
  if (match?.[1]) return <RequestPage slug={decodePart(match[1])} />;
  return (
    <Site section="PIU STREAM">
      <StatusPanel title="페이지를 찾을 수 없어요"><p><a href="/">방송 목록으로</a></p></StatusPanel>
    </Site>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
