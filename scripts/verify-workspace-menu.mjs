/**
 * 侧栏底部「文件夹」下拉：最近文件夹能移除（× 按钮）。
 *
 * 真机反馈：下拉里只能添加不能删，每切一次就在最近列表里留下一条，
 * 桌面上也越建越多。这里验证三件事：
 *   1. 每条最近记录旁边都有一枚移除按钮；
 *   2. 移除「不在当前」的记录：列表和 localStorage 立刻少一项，当前库不动；
 *   3. 移除「当前」记录：回到欢迎页、记录清空，且不会调用任何删除文件的接口。
 *
 * 用法：node scripts/verify-workspace-menu.mjs
 */
import { launch } from './cdp-harness.mjs'
import { makeInject } from './fake-workspace.mjs'

const PORT = 4361

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) {
    pass++
    console.log('  \x1b[32m✓\x1b[0m ' + name)
  } else {
    fail++
    console.log('  \x1b[31m✗\x1b[0m ' + name + (extra ? '  → ' + extra : ''))
  }
}
function eq(name, got, want) {
  ok(name, JSON.stringify(got) === JSON.stringify(want), `期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}`)
}

const { send, evaluate, sleep, errors, close } = await launch({ port: PORT, size: [1400, 900] })
const INJECT = makeInject()

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
await sleep(1400)
await evaluate(
  `localStorage.clear(); localStorage.setItem('nota-roots', ${JSON.stringify(
    JSON.stringify(['/ws', '/tmp/第二个库', '/tmp/第三个库']),
  )})`,
)
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
await sleep(1600)
await evaluate(INJECT)
await sleep(300)
await evaluate("document.querySelector('.cta')?.click()")
await sleep(1500)

/* 0. 底栏选择器按文件夹名收缩：短名不拉满，长名截断且不挤掉篇数 */
const fit = await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const foot = document.querySelector('.foot').getBoundingClientRect()
  const btn = document.querySelector('.fp-btn').getBoundingClientRect()
  const name = document.querySelector('.fp-name')
  const short = {
    footW: Math.round(foot.width), btnW: Math.round(btn.width),
    scrollW: name.scrollWidth, clientW: name.clientWidth,
  }
  name.textContent = '一个特别特别长的文件夹名字用于测试截断效果'
  await wait(120)
  const longBtn = document.querySelector('.fp-btn').getBoundingClientRect()
  const sub = document.querySelector('.foot-sub').getBoundingClientRect()
  const long = {
    btnW: Math.round(longBtn.width), scrollW: name.scrollWidth, clientW: name.clientWidth,
    gapToSub: Math.round(sub.left - longBtn.right),
  }
  name.textContent = 'ws'
  await wait(80)
  return { short, long }
})()`)
ok('短文件夹名时按钮只包住名字，不拉满整条底栏', fit.short.btnW < fit.short.footW * 0.6, JSON.stringify(fit.short))
ok('短名完整显示不截断', fit.short.scrollW <= fit.short.clientW + 1, JSON.stringify(fit.short))
ok('超长名封顶截断，且不挤掉右侧篇数', fit.long.scrollW > fit.long.clientW && fit.long.gapToSub >= 4, JSON.stringify(fit.long))

/* 1. 每个最近文件夹都有移除按钮 */
const menu = await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  document.querySelector('.foot-pick .fp-btn')?.click()
  await wait(250)
  return [...document.querySelectorAll('.fp-menu .fp-row')].map((row) => ({
    name: row.querySelector('.n-menu-name')?.textContent ?? '',
    del: !!row.querySelector('.fp-del'),
    on: row.classList.contains('on'),
  }))
})()`)
eq('下拉里列出三个最近文件夹（含当前）', menu.map((r) => r.name), ['ws', '第二个库', '第三个库'])

/* 下拉宽度跟侧栏走：菜单和行尾的 × 都必须留在侧栏里，不能被右边笔记列盖住 */
const menuFit = await evaluate(`(() => {
  const side = document.querySelector('.panel').getBoundingClientRect()
  const m = document.querySelector('.fp-menu').getBoundingClientRect()
  const delRights = [...document.querySelectorAll('.fp-menu .fp-del')].map((b) => Math.round(b.getBoundingClientRect().right))
  return { sideR: Math.round(side.right), menuR: Math.round(m.right), delMaxR: Math.max(...delRights) }
})()`)
ok('文件夹下拉不超出侧栏，右侧 × 完整露出', menuFit.menuR <= menuFit.sideR - 8 && menuFit.delMaxR <= menuFit.sideR - 8, JSON.stringify(menuFit))
ok('每一行都带移除按钮', menu.length === 3 && menu.every((r) => r.del), JSON.stringify(menu))
ok('当前文件夹只有一个且被勾中', menu.filter((r) => r.on).length === 1 && menu.find((r) => r.on)?.name === 'ws', JSON.stringify(menu))

/* 2. 移除一个不在当前的记录 */
const afterOther = await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const row = [...document.querySelectorAll('.fp-menu .fp-row')]
    .find((r) => r.querySelector('.n-menu-name')?.textContent === '第二个库')
  row?.querySelector('.fp-del')?.click()
  await wait(300)
  return {
    rows: [...document.querySelectorAll('.fp-menu .fp-row')].map((r) => r.querySelector('.n-menu-name')?.textContent ?? ''),
    stored: localStorage.getItem('nota-roots') ?? '',
    current: document.querySelector('.fp-name')?.textContent ?? '',
    menuOpen: !!document.querySelector('.fp-menu'),
  }
})()`)
eq('移除后下拉里只剩两条', afterOther.rows, ['ws', '第三个库'])
ok('localStorage 同步少了一条', !afterOther.stored.includes('第二个库') && afterOther.stored.includes('第三个库'), afterOther.stored)
eq('当前工作区没被切走', afterOther.current, 'ws')
ok('菜单保持打开（方便连续整理）', afterOther.menuOpen)

/* 3. 移除当前这条 → 回到欢迎页，不删磁盘文件 */
const afterCurrent = await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const row = [...document.querySelectorAll('.fp-menu .fp-row')]
    .find((r) => r.querySelector('.n-menu-name')?.textContent === 'ws')
  row?.querySelector('.fp-del')?.click()
  await wait(900)
  return {
    welcome: !!document.querySelector('.welcome'),
    sidePanelGone: !document.querySelector('.foot-pick'),
    stored: localStorage.getItem('nota-roots') ?? '',
    lastRoot: localStorage.getItem('nota-last-root'),
    deleteCalls: (window.__deleted || []).length,
    notesStillThere: Object.keys(window.__notes || {}).length,
  }
})()`)
ok('移除当前文件夹后回到欢迎页', afterCurrent.welcome && afterCurrent.sidePanelGone, JSON.stringify(afterCurrent))
eq('最近列表里不再有它', JSON.parse(afterCurrent.stored || '[]'), ['/tmp/第三个库'])
ok('上次打开记录被清掉（下次启动不会又自动打开）', afterCurrent.lastRoot === null, String(afterCurrent.lastRoot))
ok('没有调用任何删除笔记/文件夹的接口', afterCurrent.deleteCalls === 0, String(afterCurrent.deleteCalls))
ok('内存里的笔记文件一篇没少（只删记录，不删盘）', afterCurrent.notesStillThere > 0, String(afterCurrent.notesStillThere))

/* 4. 刷新后确实停在欢迎页，而且最近列表还能看到剩下那条 */
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
await sleep(1500)
await evaluate(INJECT)
await sleep(300)
const reopened = await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  await wait(400)
  return {
    welcome: !!document.querySelector('.welcome'),
    recent: [...document.querySelectorAll('.welcome .recent-item')].map((b) => b.textContent?.trim() ?? ''),
  }
})()`)
ok('刷新后回到欢迎页而不是自动重开被移除的库', reopened.welcome, JSON.stringify(reopened))
ok('欢迎页的「最近打开」只剩第三个库', reopened.recent.some((t) => t.includes('第三个库')) && !reopened.recent.some((t) => t.includes('第二个库')), JSON.stringify(reopened.recent))

/* 5. 没有脚本错误 */
ok('全程没有 JS 报错', errors.length === 0, JSON.stringify(errors.slice(0, 4)))

await close()
console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
