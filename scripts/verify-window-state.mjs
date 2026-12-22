/**
 * 主窗口尺寸 / 位置 / 最大化状态记忆（真 Electron）：
 *   1. 改过大小位置后，window.json 真的写下了新值；
 *   2. 重启应用，窗口按上次的尺寸位置打开；
 *   3. 最大化后重启，仍以最大化打开。
 *
 * 用法：node scripts/verify-window-state.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ELECTRON = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const CDP_PORT = 4499
const HOME = path.join(root, '.tmp-win-state')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) {
    pass++
    console.log('  \x1b[32m✓\x1b[0m ' + name)
  } else {
    fail++
    console.log('  \x1b[31m✗\x1b[0m ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''))
  }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(url)
    let id = 0
    const pending = new Map()
    sock.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m)
        pending.delete(m.id)
      }
    })
    sock.addEventListener('open', () =>
      resolve({
        send: (method, params = {}) =>
          new Promise((res, rej) => {
            const myId = ++id
            pending.set(myId, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)))
            sock.send(JSON.stringify({ id: myId, method, params }))
            setTimeout(() => rej(new Error('cdp timeout ' + method)), 15000)
          }),
        close: () => sock.close(),
      }),
    )
    sock.addEventListener('error', reject)
  })
}

async function pageTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
      const p = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
      if (p) return p
    } catch {
      /* 还没起来 */
    }
    await sleep(300)
  }
  return null
}

let proc = null
async function startApp() {
  const env = { ...process.env, NOTA_HOME: HOME }
  delete env.ELECTRON_RUN_AS_NODE
  proc = spawn(ELECTRON, ['.', `--remote-debugging-port=${CDP_PORT}`, '--no-sandbox'], {
    cwd: root,
    stdio: 'ignore',
    env,
  })
  const page = await pageTarget()
  if (!page) throw new Error('连不上主窗口')
  const tab = await connect(page.webSocketDebuggerUrl)
  await sleep(1200)
  return { tab, pid: proc.pid }
}

async function stopApp(app) {
  try {
    app.tab?.close()
  } catch {
    /* ignore */
  }
  proc?.kill()
  await sleep(900)
}

async function metrics(app) {
  const r = await app.tab.send('Runtime.evaluate', {
    expression:
      'JSON.stringify({x:screenX,y:screenY,w:outerWidth,h:outerHeight,aw:screen.availWidth,ah:screen.availHeight})',
    returnByValue: true,
  })
  return JSON.parse(r.result.value)
}

async function evaluate(app, expression) {
  const r = await app.tab.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  return r.result?.value
}

/** 用 user32 挪窗口，等价于用户拖边框改大小、拖标题栏挪位置 */
function moveResize(pid, x, y, w, h) {
  const ps = [
    'Add-Type @"',
    'using System; using System.Runtime.InteropServices;',
    'public class NotaWin {',
    '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int X, int Y, int cx, int cy, uint f);',
    '}',
    '"@',
    `$p = Get-Process -Id ${pid}`,
    '$h = $p.MainWindowHandle',
    `[NotaWin]::SetWindowPos($h, [IntPtr]::Zero, ${x}, ${y}, ${w}, ${h}, 0x0004 -bor 0x0010)`,
  ].join('\n')
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' })
  return (r.stdout || '').includes('True')
}

const stateFile = path.join(HOME, 'local', 'Nota', 'window.json')
const readSaved = () => {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  } catch {
    return null
  }
}

fs.rmSync(HOME, { recursive: true, force: true })
fs.mkdirSync(HOME, { recursive: true })

/* ── 第一次启动：默认 1180×760 ── */
let app = await startApp()
const m0 = await metrics(app)
ok('首次启动是默认尺寸 1180×760', Math.abs(m0.w - 1180) <= 2 && Math.abs(m0.h - 760) <= 2, m0)

/* 挪位置并改大 */
const moved = moveResize(app.pid, 120, 90, 1340, 860)
await sleep(900)
const m1 = await metrics(app)
ok('窗口真的被挪动 / 改大了', moved && Math.abs(m1.w - 1340) <= 4 && Math.abs(m1.x - 120) <= 4, { moved, m1 })
const saved1 = readSaved()
ok(
  '尺寸 / 位置变化后写进了 window.json',
  saved1 &&
    Math.abs(saved1.width - 1340) <= 4 &&
    Math.abs(saved1.height - 860) <= 4 &&
    Math.abs(saved1.x - 120) <= 4 &&
    Math.abs(saved1.y - 90) <= 4 &&
    saved1.maximized === false,
  saved1,
)
await stopApp(app)

/* ── 第二次启动：恢复上次的尺寸和位置 ── */
app = await startApp()
const m2 = await metrics(app)
ok('重启后按上次尺寸打开', Math.abs(m2.w - 1340) <= 4 && Math.abs(m2.h - 860) <= 4, m2)
ok('重启后回到上次位置', Math.abs(m2.x - 120) <= 4 && Math.abs(m2.y - 90) <= 4, m2)

/* 最大化 → 写盘 → 重启仍最大化 */
await evaluate(app, 'window.api.toggleMaximize()')
await sleep(900)
const saved2 = readSaved()
ok('最大化状态写进了 window.json', saved2?.maximized === true, saved2)
await stopApp(app)

app = await startApp()
const m3 = await metrics(app)
ok(
  '重启后仍是最大化',
  Math.abs(m3.w - m3.aw) <= 4 && Math.abs(m3.h - m3.ah) <= 4,
  { ...m3, saved: readSaved() },
)
const saved3 = readSaved()
ok('最大化时仍记住还原尺寸', saved3 && Math.abs(saved3.width - 1340) <= 4, saved3)
await stopApp(app)

try {
  fs.rmSync(HOME, { recursive: true, force: true })
} catch {
  /* 进程还没退干净，留给下次清理 */
}

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
