/**
 * 主题/配色三项回归：
 *   1. 外观设置里有「跟随系统」，系统深浅色变化时界面自动跟着切；
 *      显式选浅色/深色时不跟系统跑。
 *   2. 冷色强调色配中性冷纸、暖色强调色配暖深底；纯色画布不受影响。
 *   3. 笔记列表里的标签胶囊是中性描边款，不再用强调色软底。
 *
 * 用法：node scripts/verify-theme-tint.mjs
 */
import { launch } from './cdp-harness.mjs'
import { makeInject } from './fake-workspace.mjs'

const PORT = 4367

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

const setOS = (kind) =>
  send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: kind }],
  })

await setOS('light')
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
await sleep(1400)
await evaluate(INJECT)
await sleep(300)
await evaluate("document.querySelector('.cta')?.click()")
await sleep(1500)

/* 打开设置 → 外观 */
await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  document.querySelector('.foot-btn[data-tip="设置"]')?.click()
  await wait(450)
  const ap = [...document.querySelectorAll('.st-nav-item')].find((b) => b.textContent.includes('外观'))
  ap?.click()
  await wait(350)
})()`)

const segs = await evaluate(`(() => {
  const g = document.querySelector('.st-seg[aria-label="主题"]')
  return [...(g?.querySelectorAll('.st-seg-btn') ?? [])].map((b) => b.textContent.trim())
})()`)
eq('主题有三个选项：浅色 / 深色 / 跟随系统', segs, ['浅色', '深色', '跟随系统'])

const clickTheme = (label) =>
  evaluate(`(() => {
    const b = [...document.querySelectorAll('.st-seg[aria-label="主题"] .st-seg-btn')].find((x) => x.textContent.trim() === ${JSON.stringify(label)})
    b?.click()
    return !!b
  })()`)
const clickAccent = (label) =>
  evaluate(`(() => {
    const b = [...document.querySelectorAll('.st-swatch')].find((x) => x.title === ${JSON.stringify(label)})
    b?.click()
    return !!b
  })()`)
const clickBg = (label) =>
  evaluate(`(() => {
    const b = [...document.querySelectorAll('.st-seg[aria-label="画布底纹"] .st-seg-btn')].find((x) => x.textContent.trim() === ${JSON.stringify(label)})
    b?.click()
    return !!b
  })()`)
const theme = () => evaluate(`document.documentElement.dataset.theme`)
const token = (name) =>
  evaluate(`getComputedStyle(document.documentElement).getPropertyValue('${name}').trim()`)

/* ── 1. 跟随系统 ── */
await clickTheme('浅色')
await sleep(150)
eq('显式选浅色 → light', await theme(), 'light')
await setOS('dark')
await sleep(250)
eq('系统切深色时，显式浅色不动', await theme(), 'light')

await clickTheme('跟随系统')
await sleep(250)
eq('切到跟随系统后立刻跟成深色', await theme(), 'dark')
await setOS('light')
await sleep(250)
eq('系统切回浅色，界面自动变浅', await theme(), 'light')
await setOS('dark')
await sleep(250)
eq('系统再切深色，界面自动变深', await theme(), 'dark')

await clickTheme('深色')
await sleep(150)
await setOS('light')
await sleep(250)
eq('显式选深色后系统切浅也不动', await theme(), 'dark')
ok(
  '设置里高亮的是「深色」这一项',
  await evaluate(
    `[...document.querySelectorAll('.st-seg[aria-label="主题"] .st-seg-btn')].find((b) => b.classList.contains('on'))?.textContent.trim() === '深色'`,
  ),
)

/* ── 2. 强调色 × 纸底色温 ── */
await setOS('light')
await clickTheme('浅色')
await sleep(150)
await clickAccent('靛蓝')
await sleep(200)
eq('浅色 + 靛蓝（冷）→ 纸底收成中性冷白', await token('--n-bg'), '#f7f8fb')
await clickAccent('青瓷')
await sleep(200)
eq('浅色 + 青瓷（中性）→ 保持暖米纸', await token('--n-bg'), '#faf9f6')
await clickAccent('紫藤')
await sleep(200)
eq('浅色 + 紫藤（冷）→ 同样是冷白纸', await token('--n-bg'), '#f7f8fb')

await clickAccent('琥珀')
await sleep(150)
await clickTheme('深色')
await sleep(200)
eq('深色 + 琥珀（暖）→ 底色暖到 #181614', await token('--n-bg'), '#181614')
await clickAccent('靛蓝')
await sleep(200)
eq('深色 + 靛蓝（冷）→ 底色收成 #15171b', await token('--n-bg'), '#15171b')
await clickAccent('朱砂')
await sleep(200)
eq('深色 + 朱砂（暖）→ 同样变暖', await token('--n-bg'), '#181614')

await clickTheme('浅色')
await sleep(150)
await clickAccent('靛蓝')
await sleep(150)
await clickBg('纯色')
await sleep(200)
eq('纯色画布不受色温规则影响（仍是纯白）', await token('--n-bg'), '#ffffff')
await clickBg('纸张')
await sleep(150)

/* ── 3. 标签胶囊不再穿强调色 ── */
await evaluate("document.querySelector('.st-x')?.click()")
await sleep(400)
await clickAccent('青瓷')
await sleep(150)
const tag = await evaluate(`(() => {
  const el = document.querySelector('.nl-tag:not(.nl-tag-none)')
  if (!el) return null
  const cs = getComputedStyle(el)
  const probe = document.createElement('div')
  probe.style.background = 'var(--n-surface)'
  document.body.appendChild(probe)
  const surface = getComputedStyle(probe).backgroundColor
  probe.style.background = 'var(--n-fg-dim)'
  const dim = getComputedStyle(probe).backgroundColor
  probe.remove()
  return {
    text: el.textContent.trim(),
    bg: cs.backgroundColor,
    color: cs.color,
    border: cs.borderTopColor,
    surface,
    dim,
  }
})()`)
ok('笔记列表里有标签胶囊可测', !!tag, JSON.stringify(tag))
if (tag) {
  eq('标签底色是中性 surface，不是强调色软底', tag.bg, tag.surface)
  eq('标签文字是次级文字色', tag.color, tag.dim)
  ok('标签有细描边', tag.border && tag.border !== 'rgba(0, 0, 0, 0)', JSON.stringify(tag))
}

console.log(`\n${pass} 通过, ${fail} 失败`)
if (errors.length) console.log('console errors:', errors.slice(0, 5))
await close()
process.exit(fail ? 1 : 0)
