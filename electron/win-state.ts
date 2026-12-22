/**
 * 主窗口上次的尺寸、位置和最大化状态。
 *
 * 存在 %LOCALAPPDATA%\Nota\window.json —— 它描述的是「这台机器上这个窗口
 * 上次摆在哪」，跟具体哪个笔记库无关，所以不放进库的 .nota 里，也不跟
 * 界面偏好混在 settings.json 里（那个要等渲染层报上库路径才知道读到哪）。
 *
 * 读不到、坏了、数值离谱，一律退回默认尺寸。读盘用同步是为了开窗前就能
 * 拿到宽高，第一帧不会先按默认尺寸画一遍再跳。
 */
import path from 'node:path'
import fs from 'node:fs'

export interface WindowState {
  /** null 表示没存过位置，交给系统居中/默认摆放 */
  x: number | null
  y: number | null
  width: number
  height: number
  maximized: boolean
}

export const DEFAULT_WINDOW: WindowState = {
  x: null,
  y: null,
  width: 1180,
  height: 760,
  maximized: false,
}

/** 与 BrowserWindow 的 minWidth / minHeight 保持一致 */
export const MIN_WIN_W = 960
export const MIN_WIN_H = 480
const MAX_WIN = 10000

export function windowStatePath(localAppData: string): string {
  return path.join(localAppData, 'Nota', 'window.json')
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))

export function readWindowState(localAppData: string): WindowState {
  try {
    const o = JSON.parse(fs.readFileSync(windowStatePath(localAppData), 'utf8')) as Partial<WindowState>
    const w = Number(o?.width)
    const h = Number(o?.height)
    const x = Number(o?.x)
    const y = Number(o?.y)
    return {
      x: Number.isFinite(x) && o?.x !== null ? Math.round(x) : null,
      y: Number.isFinite(y) && o?.y !== null ? Math.round(y) : null,
      width: Number.isFinite(w) ? clamp(Math.round(w), MIN_WIN_W, MAX_WIN) : DEFAULT_WINDOW.width,
      height: Number.isFinite(h) ? clamp(Math.round(h), MIN_WIN_H, MAX_WIN) : DEFAULT_WINDOW.height,
      maximized: o?.maximized === true,
    }
  } catch {
    return { ...DEFAULT_WINDOW }
  }
}

/** 原子写：先写 .tmp 再 rename，写到一半掉电不会留下半个 json */
export function writeWindowState(localAppData: string, state: WindowState): void {
  try {
    const file = windowStatePath(localAppData)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const data: WindowState = {
      x: Number.isFinite(state.x as number) && state.x !== null ? Math.round(state.x) : null,
      y: Number.isFinite(state.y as number) && state.y !== null ? Math.round(state.y) : null,
      width: clamp(Math.round(state.width), MIN_WIN_W, MAX_WIN),
      height: clamp(Math.round(state.height), MIN_WIN_H, MAX_WIN),
      maximized: state.maximized === true,
    }
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(data)}\n`, 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    /* 窗口状态丢了只是下次用默认尺寸，不值得让退出/拖动报错 */
  }
}
