/**
 * 便签的「真机」体检：在真的 Electron 里跑真的主进程。
 *
 * 界面那一份（verify-sticky-ui.mjs）是拿 dist 在浏览器里跑的，window.sticky
 * 是假的 —— 它验的是「界面有没有在该调的时候调对方法」。这一份补的是
 * 假不出来的那几段：
 *   · 图片经 nota-media:// 协议真能解码（CSP、路径换算、流式响应全在链路里）；
 *   · 贴进来的图真的落在正文里、真的写进了 .md；
 *   · 正文是可编辑内容，打完字能存下去。
 *
 * 用法：node scripts/verify-sticky-live.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ELECTRON = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
/* 设了 NOTA_EXE 就跑那个打包产物（cwd 不用给 '.',  exe 自己知道入口） */
const PACKED = process.env.NOTA_EXE ? path.resolve(process.env.NOTA_EXE) : ''
if (!PACKED && !fs.existsSync(ELECTRON)) {
  console.log('没有 electron 二进制，先 npm i')
  process.exit(2)
}
if (PACKED && !fs.existsSync(PACKED)) {
  console.log('NOTA_EXE 不存在：' + PACKED)
  process.exit(2)
}

const CDP_PORT = 4497
const HOME = path.join(root, '.tmp-sticky-live')
fs.rmSync(HOME, { recursive: true, force: true })
fs.mkdirSync(HOME, { recursive: true })

let pass = 0
let fail = 0
function ok(name, cond, detail) {
  if (cond) {
    pass++
    console.log('  \x1b[32m✓\x1b[0m ' + name)
  } else {
    fail++
    console.log('  \x1b[31m✗\x1b[0m ' + name + (detail !== undefined ? '  → ' + JSON.stringify(detail) : ''))
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function listTargets() {
  try {
    return await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
  } catch {
    return []
  }
}

/** 一个最小的 CDP 客户端：连上、发命令、收异常 */
function cdp(url) {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(url)
    let id = 0
    const pending = new Map()
    const errs = []
    sock.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m)
        pending.delete(m.id)
      }
      if (m.method === 'Runtime.exceptionThrown') {
        errs.push(
          'EXC ' +
            (m.params.exceptionDetails?.exception?.description ||
              m.params.exceptionDetails?.text ||
              '').slice(0, 300),
        )
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        errs.push(
          'ERR ' +
            m.params.args
              .map((a) => String(a.value ?? a.description ?? ''))
              .join(' ')
              .slice(0, 300),
        )
      }
    })
    sock.addEventListener('error', reject)
    sock.addEventListener('open', () => {
      const send = (method, params = {}) =>
        new Promise((res, rej) => {
          const myId = ++id
          pending.set(myId, res)
          setTimeout(() => rej(new Error('cdp timeout ' + method)), 30000)
          sock.send(JSON.stringify({ id: myId, method, params }))
        })
      const ev = async (expression) => {
        const r = await send('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        })
        if (r.result?.exceptionDetails) {
          return 'EXC: ' + (r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text)
        }
        return r.result?.result?.value
      }
      resolve({ send, ev, errs, close: () => sock.close() })
    })
  })
}

/* 这个工作环境自己也跑在 Electron 里，会带一个 ELECTRON_RUN_AS_NODE=1。
   不清掉的话子进程的 electron.exe 会按 Node 脚本跑主进程 —— 一上来
   protocol 就是 undefined。 */
const childEnv = { ...process.env, NOTA_HOME: HOME }
delete childEnv.ELECTRON_RUN_AS_NODE

const app = spawn(
  PACKED || ELECTRON,
  PACKED
    ? [`--remote-debugging-port=${CDP_PORT}`, '--no-sandbox']
    : ['.', `--remote-debugging-port=${CDP_PORT}`, '--no-sandbox'],
  {
    cwd: PACKED ? path.dirname(PACKED) : root,
    stdio: 'ignore',
    env: childEnv,
  },
)

let main = null
for (let i = 0; i < 60; i++) {
  const list = await listTargets()
  const t = list.find((x) => x.type === 'page' && x.url.includes('index.html'))
  if (t) {
    main = t
    break
  }
  await sleep(500)
}
if (!main) {
  app.kill()
  console.log('连不上主窗口')
  process.exit(1)
}

const M = await cdp(main.webSocketDebuggerUrl)
await M.send('Runtime.enable')
await sleep(2500)

/* ── 开一张便签 ── */
const made = await M.ev(`window.api.stickyNew()`)
ok('从主窗口开得出一张便签', !!made && (made.id || made.error === undefined), made)

let sticky = null
for (let i = 0; i < 40; i++) {
  const list = await listTargets()
  const t = list.find((x) => x.type === 'page' && /sticky\.html/.test(x.url))
  if (t) {
    sticky = t
    break
  }
  await sleep(300)
}
ok('便签窗口真的开出来了', !!sticky)
if (!sticky) {
  app.kill()
  process.exit(1)
}

const S = await cdp(sticky.webSocketDebuggerUrl)
await S.send('Runtime.enable')
await S.send('Page.enable')
await sleep(1600)

/* ── 正文是可编辑内容，不是 textarea ── */
const boot = await S.ev(`(() => {
  const ed = document.querySelector('.body');
  return {
    hasBody: !!ed,
    editable: ed ? ed.isContentEditable : false,
    noTextarea: !document.querySelector('textarea'),
    focused: document.activeElement === ed,
  };
})()`)
ok('便签正文有可编辑区域', boot?.hasBody === true && boot?.editable === true, boot)
ok('不再是 textarea（图要能插进正文）', boot?.noTextarea === true, boot)
ok('打开就能打字（焦点已在正文）', boot?.focused === true, boot)

/* ── 打字 → 写盘 ── */
await S.ev(`(() => {
  const ed = document.querySelector('.body');
  ed.focus();
  document.execCommand('insertText', false, '第一行：便签里写的字');
})()`)
await sleep(700)
const typed = await S.ev(`document.querySelector('.body').innerText`)
ok('打的字进了正文', String(typed).includes('第一行：便签里写的字'), typed)

/* ── 贴一张图：要落在光标那一行，并且真的显示出来 ── */
await S.ev(`(() => {
  const ed = document.querySelector('.body');
  const r = document.createRange();
  r.selectNodeContents(ed);
  r.collapse(false);
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(r);
})()`)

/* 造一张真的 64x32 PNG（和 verify-media 同一套手写编码），
   这样能靠 naturalWidth 判断「是显示出来了」而不是「元素在但图裂了」 */
const pngB64 = await S.ev(`(() => {
  const w = 64, h = 32;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const c = cv.getContext('2d');
  c.fillStyle = '#3f6f5a'; c.fillRect(0, 0, w, h);
  return cv.toDataURL('image/png').split(',')[1];
})()`)

await S.ev(`(() => {
  const ed = document.querySelector('.body');
  const bin = atob(${JSON.stringify(pngB64)});
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  const dt = new DataTransfer();
  dt.items.add(new File([buf], 'shot.png', { type: 'image/png' }));
  ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
})()`)
await sleep(2000)

const shot = await S.ev(`(() => {
  const ed = document.querySelector('.body');
  const rows = [...ed.children].map((el) =>
    el.dataset && el.dataset.shot ? 'IMG' : (el.textContent || '').trim(),
  );
  const row = ed.querySelector('[data-shot]');
  const img = row ? row.querySelector('img') : null;
  return {
    rows,
    count: ed.querySelectorAll('[data-shot]').length,
    src: img ? img.getAttribute('src') : '',
    w: img ? img.naturalWidth : 0,
    h: img ? img.naturalHeight : 0,
    complete: img ? img.complete : false,
  };
})()`)
ok('图落进了正文', shot?.count === 1, shot)
ok(
  '图在文字后面单独一行（不是跑到纸外面）',
  Array.isArray(shot?.rows) && shot.rows[0]?.startsWith('第一行') && shot.rows[1] === 'IMG',
  shot?.rows,
)
ok('图片地址是 nota-media 协议', String(shot?.src ?? '').startsWith('nota-media://'), String(shot?.src).slice(0, 60))
ok('图片真解码出来了（不是裂图）', shot?.w === 64 && shot?.h === 32, { w: shot?.w, h: shot?.h })

/* ── 落盘：.md 里要有图片那一行 ── */
await sleep(600)
function tree(dir, depth = 0, out = []) {
  if (depth > 2 || !fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    out.push(`${'  '.repeat(depth)}${e.name}${e.isDirectory() ? '/' : ''}`)
    if (e.isDirectory() && !/^(userData|Cache|Code Cache|GPUCache|blob_storage|Local Storage|DawnGraphiteCache|DawnWebGPUCache|Session Storage)$/.test(e.name)) {
      tree(path.join(dir, e.name), depth + 1, out)
    }
  }
  return out
}

/** 便签可能落在「工作区/.nota/stickies」，也可能落在机器级目录。
    首次启动会自动建一个库，所以不能写死路径 —— 找就是了。 */
function findStickyDirs(dir, out = [], depth = 0) {
  if (depth > 4 || !fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const p = path.join(dir, e.name)
    if (e.name === 'stickies' && fs.readdirSync(p).some((n) => n.endsWith('.md'))) out.push(p)
    else findStickyDirs(p, out, depth + 1)
  }
  return out
}
const found = findStickyDirs(HOME)
const mdDir = found[0]
let md = ''
if (mdDir) {
  const f = fs.readdirSync(mdDir).find((n) => n.endsWith('.md'))
  if (f) md = fs.readFileSync(path.join(mdDir, f), 'utf8')
}
if (!md) console.log('  [目录树] ' + HOME + '\n' + tree(HOME).slice(0, 24).join('\n'))
ok('正文写进了 .md', md.includes('第一行：便签里写的字'), md.slice(0, 120))
ok('图片在 .md 里是正文的一行', /!\[\]\(media\/[^)]+\.png\)/.test(md), md)
ok(
  '图片文件真的落在了 media/ 里',
  !!mdDir && fs.existsSync(path.join(mdDir, 'media')),
  mdDir,
)

const errs = [...M.errs, ...S.errs]
ok('没有脚本报错', errs.length === 0, errs.slice(0, 3))

M.close()
S.close()
app.kill()
await sleep(600)
try {
  fs.rmSync(HOME, { recursive: true, force: true })
} catch {
  /* 进程还没退干净，留着也会被 .tmp-* 清理掉 */
}

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
