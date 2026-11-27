export const MODES = ['S', 'D', 'HDB', 'C'] as const;
export type Mode = typeof MODES[number];

export interface Chart {
  mode: Mode;
  level: number | null;
  requiresPremium?: true;
  requiresSteam?: true;
}

export interface Song {
  id: number;
  title: string;
  koreanTitle?: string;
  artist: string;
  access: 'standard' | 'premium' | 'steam';
  charts: Chart[];
}

export interface Scope {
  modes: Mode[];
  minLevel: number;
  maxLevel: number;
  allowPremium: boolean;
  allowSteam: boolean;
}

export interface QueueEntry extends Pick<Chart, 'mode' | 'level'> {
  id: number;
  songId: number;
  requesterId: number;
  title: string;
}

export const OVERLAY_GRID = 1000;
export const MIN_OVERLAY_WIDTH = 200;
export const MIN_OVERLAY_HEIGHT = 200;
export const MAX_OVERLAY_ROWS = 12;
export const MAX_OVERLAY_COLUMNS = 5;

export interface OverlayGrid {
  rows: number;
  columns: number;
}

export interface OverlayLayout {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ControlState {
  scope: Scope;
  queue: QueueEntry[];
  layout: OverlayLayout;
  grid: OverlayGrid;
  overlayConnected: boolean;
  join?: { otp: string; waiting: boolean };
}
export type ControlMessage = ControlState | { controlKey: string } | { waiting: true } | { joinError: string };
export type OverlayState = { otp: string } | {
  slug: string; queue: QueueEntry[]; layout: OverlayLayout; grid: OverlayGrid;
};
export interface RequestState { scope: Scope }

export function allowsChart(scope: Scope, song: Song, chart: Chart): boolean {
  return scope.modes.includes(chart.mode)
    && (scope.allowPremium || (song.access !== 'premium' && !chart.requiresPremium))
    && (scope.allowSteam || (song.access !== 'steam' && !chart.requiresSteam))
    && (chart.mode === 'C' || (chart.level === null
      ? scope.minLevel === 1 && scope.maxLevel === 29
      : chart.level >= scope.minLevel && chart.level <= scope.maxLevel));
}

export function chartLabel({ mode, level }: Chart): string {
  return mode === 'C' ? `CO-OP ${level ?? '?'}인` : `${mode}${level ?? '??'}`;
}
