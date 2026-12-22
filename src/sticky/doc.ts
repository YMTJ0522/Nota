/**
 * 便签正文的「纸面」与「纯文本」之间的一次往返。
 *
 * 便签正文以前是 textarea + 一层逐行对齐的镜像，图只能挂在底部托盘上 ——
 * 因为任何一张图都会把那层对齐撑歪（见 rich.ts 的老注释）。托盘能放图，
 * 但图不在你贴它的那一行，写起来会觉得「贴了张图，纸下面多了一堆东西」。
 *
 * 现在正文直接是一层可编辑的内容，图和文字在同一层里排队，图就长在
 * 光标所在的位置上。落盘仍是纯文本 —— 图片写成 Markdown 图片语法、单独
 * 占一行，这样旧的 .md 还能读、存为笔记能直接搬、列表摘要也能过滤掉它。
 *
 * 这里的三个函数只关心结构，不碰任何业务：
 *   textToHtml  纯文本 → 可编辑区的 innerHTML
 *   domToText   可编辑区 → 纯文本（浏览器把 div 拆了合了都认）
 *   namesInText 正文里引用了哪些图
 */

/** 一行就是一张图：`![](media/xxx.png)`。允许 alt 为空或任意文字 */
export const SHOT_LINE_RE = /^!\[[^\]]*\]\(media\/([^)\s]+)\)\s*$/

/** 更宽松的一版，用来在整段文字里找引用（不管它是不是独占一行） */
const SHOT_ANY_RE = /!\[[^\]]*\]\(media\/([^)\s]+)\)/g

export function shotNameOfLine(line: string): string | null {
  const m = SHOT_LINE_RE.exec(line)
  return m ? m[1] : null
}

/** 正文里引用到的图片名，按出现顺序、去重 */
export function namesInText(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const m of text.matchAll(SHOT_ANY_RE)) {
    if (seen.has(m[1])) continue
    seen.add(m[1])
    out.push(m[1])
  }
  return out
}

/** 去掉图片引用之后的正文：列表摘要、字数统计都不该把路径算进去 */
export function textWithoutShots(text: string): string {
  return text.replace(SHOT_ANY_RE, '').replace(/^[ \t]+$/gm, '')
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 一张图占的那一行。按钮用事件委托接，v-html 里的节点 Vue 管不到 */
function shotLineHtml(name: string): string {
  const safe = esc(name).replace(/"/g, '&quot;')
  return (
    `<div class="ln img-ln" contenteditable="false" data-shot="${safe}">` +
    `<img alt="" draggable="true">` +
    `<button class="img-del" type="button" tabindex="-1" title="移除这张图片">×</button>` +
    `</div>`
  )
}

/**
 * 纯文本 → 编辑区 HTML。
 *
 * 每一行都是一个 div：空行用 `<br>` 撑着，不然它高度是 0，光标点不进去。
 * 空文本也给一个空行 div，而不是空串 —— 空串的时候用户一打字，浏览器
 * 会把字直接塞在编辑区根节点下（裸文本），图片再插进来就找不到「当前是
 * 哪一行」，图会跑到纸张末尾去。
 */
export function textToHtml(text: string): string {
  if (!text) return '<div class="ln"><br></div>'
  return text
    .split(/\r?\n/)
    .map((line) => {
      const shot = shotNameOfLine(line)
      if (shot) return shotLineHtml(shot)
      if (!line) return '<div class="ln"><br></div>'
      return `<div class="ln">${esc(line)}</div>`
    })
    .join('')
}

const BLOCK = new Set(['DIV', 'P', 'LI', 'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'])

const isBlock = (el: HTMLElement) => BLOCK.has(el.tagName)

/**
 * 编辑区 → 纯文本。
 *
 * 不能简单地读 innerText：图片是 contenteditable=false 的 div，innerText
 * 拿不到文件名；空行也没有任何文字。所以自己走一遍节点树：
 *   · 块级元素的两端各算一次换行；
 *   · `<br>` 算一次换行；
 *   · 带 data-shot 的节点写成图片语法。
 *
 * 浏览器会自作主张地拆 div、并 div、插 br（删字、跨行退格都会发生），
 * 这套规则把那些形状都收成同一个结果：几行文字 + 几行图片。
 */
export function domToText(root: HTMLElement): string {
  const lines: string[] = []
  let buf = ''
  let has = false

  const flush = () => {
    lines.push(buf)
    buf = ''
    has = false
  }

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      buf += (node as Text).data
      has = true
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return

    const el = node as HTMLElement
    const shot = el.dataset?.shot
    if (shot) {
      buf += `![](media/${shot})`
      has = true
      return
    }
    if (el.tagName === 'BR') {
      flush()
      return
    }
    if (isBlock(el)) {
      // 块之前如果已经攒了字（裸文本紧挨着块），先收一行
      if (has) flush()
      for (const c of Array.from(el.childNodes)) walk(c)
      if (has) flush()
      return
    }
    // 行内元素（span / b / i …）不改变行结构，只取里面的字
    for (const c of Array.from(el.childNodes)) walk(c)
  }

  for (const c of Array.from(root.childNodes)) walk(c)
  if (has) flush()

  /* 行尾空格不落盘：它们是打字时按出来的，留在正文里只会让每次打开都
     重新经历一遍「空格占位」；行中间的空格照旧保留。 */
  return lines.join('\n').replace(/\u200b/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+$/gm, '')
}

/**
 * 老便签的图挂在 `shots` 记录上，正文里没有引用。
 * 打开时把它们补成正文末尾的一行行图片 —— 不然用户会以为图没了。
 */
export function mergeShots(text: string, names: string[]): string {
  if (!names.length) return text
  const have = new Set(namesInText(text))
  const miss = names.filter((n) => !have.has(n))
  if (!miss.length) return text
  const add = miss.map((n) => `![](media/${n})`).join('\n')
  return text.trim() ? `${text.replace(/[ \t]+$/, '').replace(/\s+$/, '')}\n\n${add}` : add
}
