import { useId, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode } from 'react';
import { MIN_OVERLAY_HEIGHT, MIN_OVERLAY_WIDTH, OVERLAY_GRID } from './domain.ts';
import type { OverlayLayout } from './domain.ts';
import './layout-editor.css';

const percent = (value: number) => `${value * 100 / OVERLAY_GRID}%`;

export function layoutStyle({ x, y, width, height }: OverlayLayout): CSSProperties {
  return { left: percent(x), top: percent(y), width: percent(width), height: percent(height) };
}

type Handle = 'move' | 'resize';
interface Edit { handle: Handle; dx: number; dy: number }
interface Drag {
  pointerId: number;
  handle: Handle;
  startX: number;
  startY: number;
  scaleX: number;
  scaleY: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function adjust(layout: OverlayLayout, { handle, dx, dy }: Edit): OverlayLayout {
  const { x, y, width, height } = layout;
  if (handle === 'move') {
    const nextX = clamp(x + dx, 0, OVERLAY_GRID - width);
    const nextY = clamp(y + dy, 0, OVERLAY_GRID - height);
    return nextX === x && nextY === y ? layout : { x: nextX, y: nextY, width, height };
  }
  const nextWidth = clamp(width + dx, MIN_OVERLAY_WIDTH, OVERLAY_GRID - x);
  const nextHeight = clamp(height + dy, MIN_OVERLAY_HEIGHT, OVERLAY_GRID - y);
  return nextWidth === width && nextHeight === height ? layout : { x, y, width: nextWidth, height: nextHeight };
}

function dragEdit(drag: Drag, { clientX, clientY }: PointerEvent): Edit {
  return {
    handle: drag.handle,
    dx: Math.round((clientX - drag.startX) * drag.scaleX),
    dy: Math.round((clientY - drag.startY) * drag.scaleY),
  };
}

export function LayoutEditor({ layout, disabled, onCommit, children }: {
  layout: OverlayLayout;
  disabled: boolean;
  onCommit: (layout: OverlayLayout) => Promise<void>;
  children: ReactNode;
}) {
  const helpId = useId();
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [draft, setDraft] = useState<Edit | null>(null);
  const [pending, setPending] = useState<OverlayLayout | null>(null);
  const unavailable = disabled || pending !== null;
  const preview = pending ?? (draft && !disabled ? adjust(layout, draft) : layout);

  async function commit(next: OverlayLayout) {
    if (next === layout) return;
    setPending(next);
    try {
      await onCommit(next);
    } finally {
      setPending(null);
    }
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>, handle: Handle) {
    if (unavailable || drag.current || event.button !== 0 || !canvas.current) return;
    const { width, height } = canvas.current.getBoundingClientRect();
    if (!width || !height) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      scaleX: OVERLAY_GRID / width,
      scaleY: OVERLAY_GRID / height,
    };
  }

  function updateDrag(event: PointerEvent<HTMLButtonElement>) {
    if (unavailable || drag.current?.pointerId !== event.pointerId) return;
    const edit = dragEdit(drag.current, event);
    setDraft(current => current?.dx === edit.dx && current.dy === edit.dy ? current : edit);
  }

  function finishDrag(event: PointerEvent<HTMLButtonElement>) {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDraft(null);
    if (!unavailable) void commit(adjust(layout, dragEdit(active, event)));
  }

  function cancelDrag(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDraft(null);
  }

  function adjustWithKey(event: KeyboardEvent<HTMLButtonElement>, handle: Handle) {
    const step = OVERLAY_GRID / 100;
    let dx = 0;
    let dy = 0;
    switch (event.key) {
      case 'ArrowLeft': dx = -step; break;
      case 'ArrowRight': dx = step; break;
      case 'ArrowUp': dy = -step; break;
      case 'ArrowDown': dy = step; break;
      default: return;
    }
    event.preventDefault();
    if (!unavailable && !drag.current) void commit(adjust(layout, { handle, dx, dy }));
  }

  const handleEvents = {
    'aria-describedby': helpId,
    'aria-disabled': unavailable,
    onPointerMove: updateDrag,
    onPointerUp: finishDrag,
    onPointerCancel: cancelDrag,
    onLostPointerCapture: cancelDrag,
  };

  return (
    <div className="layout-editor">
      <p id={helpId} className="help">
        대기열을 끌어 옮기거나 오른쪽 아래 모서리를 끌어 크기를 조절하세요. 각 손잡이에 초점을 맞추고 방향키로 1%씩 조절할 수도 있어요.
      </p>
      <div ref={canvas} className="layout-editor-canvas" role="group" aria-label="OBS 대기열 미리보기">
        <div className="layout-editor-frame" style={layoutStyle(preview)}>
          <div className="layout-editor-preview" inert>{children}</div>
          <button
            {...handleEvents}
            type="button"
            className="layout-editor-handle layout-editor-move"
            aria-label="대기열 위치 이동"
            onPointerDown={event => startDrag(event, 'move')}
            onKeyDown={event => adjustWithKey(event, 'move')}
          >
            <span className="layout-editor-move-grip" aria-hidden="true">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 1.5v13m-6.5-6.5h13M6 3.5l2-2 2 2m-4 9 2 2 2-2M3.5 6l-2 2 2 2m9-4 2 2-2 2" />
              </svg>
            </span>
          </button>
          <button
            {...handleEvents}
            type="button"
            className="layout-editor-handle layout-editor-resize"
            aria-label="대기열 크기 조절"
            onPointerDown={event => startDrag(event, 'resize')}
            onKeyDown={event => adjustWithKey(event, 'resize')}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8 13.5h5.5V8m-11 0V2.5H8m-5.5 0 11 11" />
            </svg>
          </button>
        </div>
      </div>
      <p className="layout-editor-status" aria-live="polite">
        왼쪽 {percent(layout.x)}, 위쪽 {percent(layout.y)}, 너비 {percent(layout.width)}, 높이 {percent(layout.height)}
      </p>
    </div>
  );
}
