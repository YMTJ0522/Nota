<script setup lang="ts">
/**
 * 一张便签。
 *
 * 设计上只有一个决心：**打开就能打字**。所以这里没有工具栏、没有标题栏
 * 输入框、没有块级排版 —— 那些东西每一样都在抢「按下快捷键到第一个字
 * 出现在屏幕上」的那段时间。要排版，点「存为笔记」进主程序去弄。
 *
 * 正文是一层可编辑内容，而不是 textarea：
 *
 * · 图片要长在**贴它的那一行**上。以前正文是 textarea，图只能挂在纸底的
 *   托盘里 —— 因为下面是另一层靠逐行对齐的镜像，插一张图整层就错位。
 *   现在图和字在同一层排队，光标在哪，图就落在哪。
 * · 文字仍然是纯文本（落盘是 Markdown），`#tag` 由 ::highlight 上色、
 *   待办框由一层浮在上面的小方块接管点击 —— 两者都不改动正文的 DOM，
 *   所以中文输入法、撤销栈、光标都不会被打断。
 *
 * 正文里打出来的 `#标签` 同时会挂到这张纸的记录上，列表里就能按它筛。
 * 只增不减：手打的标签不该被正文扫描悄悄抹掉。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, NotebookPen, Palette, Pin, PinOff, X } from 'lucide-vue-next'
import { PAPERS, paperOf } from './colors'
import { BOX_RE, TAG_RE, tagsInText } from './rich'
import { domToText, mergeShots, textToHtml } from './doc'
import { shrinkImage } from '@/utils/shrink-image'

/* id 现在由主进程在开窗时给（见 apply()），不再是地址栏里那个。
   窗口本身可以被复用（预热池），所以它必须是个可变的 let，不能是 const。 */
let id = ''

const text = ref('')
const pinned = ref(true)
const colorKey = ref('amber')
const savedTo = ref('')
const tags = ref<string[]>([])
const ready = ref(false)
const picker = ref(false)
const hint = ref('')
/** 纸面上一个字都没有 —— 用来显示那句占位提示 */
const empty = ref(true)

/* ── 纸上的图 ──
   文件名记在记录的 shots 上（老数据、清理孤儿文件都要它），正文里只留
   `![](media/xxx.png)` 这一行。两者一边多一边少都不行：正文是给人看的，
   shots 是给磁盘看的。 */
const shots = ref<string[]>([])
const shotSrc = ref<Record<string, string>>({})
const viewing = ref('')

/** 待办框的位置（相对纸面的内容坐标），由 refresh() 每次重算 */
const boxes = ref<{ l: number; on: boolean; left: number; top: number }[]>([])

const editor = ref<HTMLElement | null>(null)
const paper = computed(() => paperOf(colorKey.value))

const style = computed(() => ({
  background: paper.value.bg,
  color: paper.value.fg,
  '--p-dim': paper.value.dim,
  '--p-hover': paper.value.hover,
  '--p-fg': paper.value.fg,
}))

/* ── 自动保存 ──
   280ms 是权衡的结果：再短，一句话打完要写十几次盘；再长，
   用户敲完立刻按 Esc 就有窗口丢字的可能（关闭时会先 flush，
   但进程被强杀那一下没机会）。 */
let timer = 0

function scheduleSave() {
  if (timer) clearTimeout(timer)
  timer = window.setTimeout(() => void flush(), 280)
}

/** 把纸面上的东西收成纯文本。任何改动纸面之后都要调一次 */
function capture() {
  if (!editor.value) return
  text.value = domToText(editor.value)
}

async function flush() {
  if (timer) {
    clearTimeout(timer)
    timer = 0
  }
  if (!ready.value) return
  capture()
  await window.sticky.write(id, text.value)
  syncTags()
}

/**
 * 行尾不许攒空格。
 *
 * contenteditable 会把你按出来的空格记成 `&nbsp;`（和普通空格交替）——
 * `&nbsp;` 不吃 CSS 的空白折叠，空格一多就按行宽自己折到下一行，
 * 把后面的字整体顶下去，纸上出现几行看不见的空白（表现为「留很大的空」）。
 * 所以行尾已经有一个空格时，再按空格就不让它插进去：一个空格足够分词，
 * 想换行该按回车。行中间的空格不受影响，中文输入法组词也直接放行。
 */
function onBeforeInput(e: InputEvent) {
  if (e.isComposing) return
  if (e.inputType !== 'insertText' || !e.data) return
  if (!/^[ \u00a0]+$/.test(e.data)) return
  const s = window.getSelection()
  if (!s || !s.rangeCount || !s.isCollapsed) return
  const r = s.getRangeAt(0)
  const line = lineOf(r.startContainer)
  if (!line) return
  // 光标后面还有字：这是在词中间补空格，照常插入
  const after = document.createRange()
  after.setStart(r.startContainer, r.startOffset)
  after.setEnd(line, line.childNodes.length)
  if (after.toString().length > 0) return
  // 行尾已经有一个空白了：丢掉这一次
  const before = document.createRange()
  before.setStart(line, 0)
  before.setEnd(r.startContainer, r.startOffset)
  if (/[ \u00a0]$/.test(before.toString())) e.preventDefault()
}

function onInput() {
  savedTo.value = ''
  capture()
  empty.value = !text.value.trim()
  scheduleSave()
  refresh()
}

/**
 * 正文里的 `#tag` 落到记录上。只加不删 —— 用户在标记弹窗里手打过一个
 * 「运维」，正文里没写 `#运维`，扫描结果里就没有它；照着扫描结果覆盖一遍
 * 等于把手工分类全抹了。
 */
function syncTags() {
  const found = tagsInText(text.value)
  if (!found.length) return
  const next = [...new Set([...tags.value, ...found])]
  if (next.length === tags.value.length) return
  tags.value = next
  // 主进程拿自己的最新值合并后再回传全量：这个窗口可能开着很久，
  // 期间列表那边给它补过标签，本地这份是旧的
  void window.sticky.addTags(id, found).then((all) => {
    if (Array.isArray(all)) tags.value = all
  })
}

/* ── 纸面渲染 ── */

/** 文本 → 纸面。只在「整份数据换掉」的时候调，打字过程中绝不重渲染 */
async function render() {
  const ed = editor.value
  if (!ed) return
  ed.innerHTML = textToHtml(text.value)
  await fillShotImages()
  refresh()
}

/** 图片名 → 地址，填进对应的 img。老便签打开时才有活干 */
async function fillShotImages() {
  const ed = editor.value
  if (!ed) return
  const rows = Array.from(ed.querySelectorAll<HTMLElement>('[data-shot]'))
  await Promise.all(
    rows.map(async (row) => {
      const name = row.dataset.shot
      if (!name) return
      let url = shotSrc.value[name]
      if (!url) {
        try {
          url = await window.sticky.shotUrl(name)
        } catch {
          return // 读不出来就这一张空着，不至于把整张纸弄没
        }
        shotSrc.value = { ...shotSrc.value, [name]: url }
      }
      const img = row.querySelector('img')
      if (img && img.getAttribute('src') !== url) img.src = url
    }),
  )
}

/* ── 高亮与待办框 ──
   `#tag` 的底色、待办记号的淡化、`[ ]` 的隐形，全用 CSS Custom Highlight
   做：它只是给已有的文字范围套一层样式，**不往正文里插节点**。插了节点，
   光标就会在打字时被挪走，中文输入法更要出事。

   待办框的方框画在另一层浮层上（::highlight 只能改颜色，画不了圆角方块），
   坐标从同一批 Range 上量出来。 */

type HighlightCtor = new (...ranges: Range[]) => unknown
const hlApi = (CSS as unknown as { highlights?: { set: (k: string, v: unknown) => void } })
  .highlights
const HighlightCls = (window as unknown as { Highlight?: HighlightCtor }).Highlight

const isBlockEl = (el: HTMLElement) =>
  /^(DIV|P|LI|UL|OL|BLOCKQUOTE|PRE|H[1-6])$/.test(el.tagName)

/** 在某个块里按「第 start 个字符起、共 len 个」取一个 Range */
function rangeIn(block: Node, start: number, len: number): Range | null {
  let pos = 0
  /* 用数组而不是两个可空变量：闭包里赋值的东西，TS 在闭包外不肯认，
     会把它们窄化成 never（这里只是类型系统看不见，运行时是对的）。 */
  const starts: { node: Text; off: number }[] = []
  const ends: { node: Text; off: number }[] = []

  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      const t = n as Text
      const L = t.data.length
      if (!starts.length && pos + L >= start) {
        starts.push({ node: t, off: Math.max(0, start - pos) })
      }
      if (!ends.length && pos + L >= start + len) {
        ends.push({ node: t, off: Math.max(0, start + len - pos) })
      }
      pos += L
      return
    }
    if (n.nodeType !== Node.ELEMENT_NODE) return
    for (const c of Array.from(n.childNodes)) walk(c)
  }
  walk(block)

  const s = starts[0]
  const e = ends[0]
  if (!s || !e) return null
  try {
    const r = document.createRange()
    r.setStart(s.node, s.off)
    r.setEnd(e.node, e.off)
    return r
  } catch {
    return null
  }
}

let raf = 0
function onScroll() {
  if (raf) return
  raf = requestAnimationFrame(() => {
    raf = 0
    refresh()
  })
}

/** 重算高亮与方框。内容、滚动、尺寸变化之后都要来一次 */
function refresh() {
  const ed = editor.value
  if (!ed) return
  const wrap = ed.parentElement
  if (!wrap) return

  const tagR: Range[] = []
  const liR: Range[] = []
  const boxR: Range[] = []
  const next: { l: number; on: boolean; left: number; top: number }[] = []
  const base = wrap.getBoundingClientRect()

  /* 用 ed.children 的真实下标做行号：待办框点在哪儿，用的是同一个下标 */
  Array.from(ed.children).forEach((el, i) => {
    if (!(el instanceof HTMLElement) || !isBlockEl(el)) return
    const blk = el
    const plain = blk.textContent ?? ''

    // 行首待办：`- [ ]` / `* [x]` / `1. [ ]`
    const m = BOX_RE.exec(plain)
    if (m) {
      const start = m[1].length
      const mark = rangeIn(blk, start, 3)
      if (mark) {
        boxR.push(mark)
        const rect = mark.getBoundingClientRect()
        next.push({
          l: i,
          on: m[2] !== ' ',
          left: rect.left - base.left + rect.width / 2 - 6.5,
          top: rect.top - base.top + rect.height / 2 - 6.5,
        })
      }
      const pre = rangeIn(blk, 0, start)
      if (pre) liR.push(pre)
    }

    // `#tag`：块内可能不止一个文本节点，逐层走一遍
    const scan = (n: Node) => {
      if (n.nodeType === Node.TEXT_NODE) {
        const t = n as Text
        const s = t.data
        if (!s.includes('#')) return
        for (const mm of s.matchAll(new RegExp(TAG_RE.source, 'gu'))) {
          const at = mm.index ?? 0
          const lead = mm[1]?.length ?? 0
          try {
            const r = document.createRange()
            r.setStart(t, at + lead)
            r.setEnd(t, at + lead + 1 + mm[2].length)
            tagR.push(r)
          } catch {
            /* 范围算错就跳过这一个，不影响别的 */
          }
        }
        return
      }
      for (const c of Array.from(n.childNodes)) scan(c)
    }
    scan(blk)
  })

  boxes.value = next

  if (!hlApi || !HighlightCls) return
  hlApi.set('nota-sticky-tag', new HighlightCls(...tagR))
  hlApi.set('nota-sticky-li', new HighlightCls(...liR))
  hlApi.set('nota-sticky-box', new HighlightCls(...boxR))
}

/** 点浮层上的方块：把那一行的 `[ ]` 换成 `[x]`（反过来也一样） */
function toggleBoxAt(lineIndex: number) {
  const ed = editor.value
  if (!ed) return
  const blk = Array.from(ed.children)[lineIndex] as HTMLElement | undefined
  if (!blk) return
  const plain = blk.textContent ?? ''
  const m = BOX_RE.exec(plain)
  if (!m) return
  const at = m[1].length
  const done = m[2] !== ' '
  const next = `${plain.slice(0, at)}${done ? '[ ]' : '[x]'}${plain.slice(at + 3)}`
  /* 整块换成一个文本节点：待办行的内容本来就只有这一串字，
     而用户点方框时并不在打字，光标跳一下没有感觉。 */
  blk.textContent = next
  capture()
  scheduleSave()
  refresh()
}

/* ── 关闭 ──
   先把最后这一段写下去再关。直接发 close 的话，主进程收尾用的是
   内存里上一次上报的正文，正在打的这半句就丢了。 */
async function close() {
  await flush()
  await window.sticky.close(id)
}

/* ── 存为笔记 ──
   存完这张纸会**自己收进列表的抽屉**（主进程那边默认归档）：搬进库就是
   它的终点，留在桌面上就是同一份东西的第二份。留 700ms 让提示亮一下，
   用户才知道刚才那一闪发生了什么。这期间又开始打字，就说明他还想写 ——
   那就别关，把「留在桌面上」说清楚。 */
async function save() {
  await flush()
  const r = await window.sticky.saveToVault(id)
  if (!(r.ok && r.rel)) {
    hint.value = r.error ?? '没存进去'
    window.setTimeout(() => (hint.value = ''), 3000)
    return
  }
  savedTo.value = r.rel
  hint.value = `已存入 ${r.rel}`
  const snapshot = text.value
  window.setTimeout(() => {
    if (text.value !== snapshot) {
      hint.value = '已存入，这张留在桌面上继续写'
      window.setTimeout(() => (hint.value = ''), 2600)
      return
    }
    void window.sticky.close(id)
  }, 700)
}

async function togglePin() {
  pinned.value = !pinned.value
  await window.sticky.pin(id, pinned.value)
}

async function pickColor(key: string) {
  colorKey.value = key
  picker.value = false
  await window.sticky.color(id, key)
  editor.value?.focus()
}

/* ── 贴图 ──
   图和字在同一层里，所以「贴在哪儿」就是光标在哪儿。 */

function caretToEnd() {
  const ed = editor.value
  if (!ed) return
  const r = document.createRange()
  r.selectNodeContents(ed)
  r.collapse(false)
  const s = window.getSelection()
  s?.removeAllRanges()
  s?.addRange(r)
}

function caretToStart(el: HTMLElement) {
  const r = document.createRange()
  r.selectNodeContents(el)
  r.collapse(true)
  const s = window.getSelection()
  s?.removeAllRanges()
  s?.addRange(r)
  editor.value?.focus()
}

/** 当前光标落在编辑区里的哪一段。不在编辑区就返回 null（追加到末尾） */
function currentRange(): Range | null {
  const ed = editor.value
  const s = window.getSelection()
  if (!ed || !s || !s.rangeCount) return null
  const r = s.getRangeAt(0)
  if (!ed.contains(r.commonAncestorContainer)) return null
  return r.cloneRange()
}

function rangeAtPoint(x: number, y: number): Range | null {
  const doc = document as unknown as {
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  return doc.caretRangeFromPoint?.(x, y) ?? null
}

/** 光标所在的整行（块） */
function lineOf(node: Node | null): HTMLElement | null {
  const ed = editor.value
  if (!ed || !node || !ed.contains(node)) return null
  let n: Node | null = node
  while (n && n !== ed) {
    if (n.nodeType === Node.ELEMENT_NODE && isBlockEl(n as HTMLElement)) {
      return n as HTMLElement
    }
    n = n.parentNode
  }
  return null
}

function makeShotRow(name: string): HTMLElement {
  const row = document.createElement('div')
  row.className = 'ln img-ln'
  row.contentEditable = 'false'
  row.dataset.shot = name

  const img = document.createElement('img')
  img.alt = ''
  img.draggable = true
  const src = shotSrc.value[name]
  if (src) img.src = src
  row.appendChild(img)

  const del = document.createElement('button')
  del.type = 'button'
  del.className = 'img-del'
  del.tabIndex = -1
  del.title = '移除这张图片'
  del.textContent = '×'
  row.appendChild(del)
  return row
}

/**
 * 把一张（或多张）图插到光标处。
 *
 * 「插在光标处」不是插进当前行的中间 —— 图片是块。所以把当前行从光标
 * 那里切开：前半段留在原行，图片独占一行，后半段另起一行。这样在一行
 * 文字中间贴图，图就长在两段字之间，而不是跑到纸张末尾。
 */
function insertShotRows(names: string[], at: Range | null) {
  const ed = editor.value
  if (!ed || !names.length) return

  const rows = names.map(makeShotRow)
  const frag = document.createDocumentFragment()
  for (const r of rows) frag.appendChild(r)
  const lastRow = rows[rows.length - 1]

  let after: HTMLElement
  const line = at ? lineOf(at.startContainer) : null

  if (line && at && !(line.textContent ?? '').trim() && !line.querySelector('img')) {
    /* 光标停在一张空行上（「第一行写字，第二行贴图」就是这种）：
       图直接占住这一行，不再另起一行 —— 否则空行会留在图上面，
       看上去图还是被推到了下面。 */
    line.replaceWith(frag)
    after = document.createElement('div')
    after.className = 'ln'
    after.appendChild(document.createElement('br'))
    lastRow.after(after)
  } else if (line && at) {
    // 行中间 / 行尾：把光标之后的内容切出来，放到图片后面新的一行
    const tail = document.createRange()
    tail.setStart(at.startContainer, at.startOffset)
    tail.setEnd(line, line.childNodes.length)
    const rest = tail.extractContents()

    after = document.createElement('div')
    after.className = 'ln'
    if ((rest.textContent ?? '').length > 0 || rest.querySelector?.('img')) {
      after.appendChild(rest)
    } else {
      after.appendChild(document.createElement('br'))
    }
    line.after(frag, after)
    // 前半段被切空时补一个 br，否则那一行会塌成零高，点不进去
    if (!line.textContent && !line.querySelector('br')) line.appendChild(document.createElement('br'))
  } else {
    if (!ed.lastChild) {
      const first = document.createElement('div')
      first.className = 'ln'
      first.appendChild(document.createElement('br'))
      ed.appendChild(first)
    }
    ed.appendChild(frag)
    after = document.createElement('div')
    after.className = 'ln'
    after.appendChild(document.createElement('br'))
    ed.appendChild(after)
  }

  void fillShotImages()
  caretToStart(after)
}

/** 剪贴板 / 拖进来的图 → 存进这张纸的 media/，然后落到光标处 */
async function absorb(files: File[], at: Range | null = null) {
  const imgs = files.filter((f) => f.type.startsWith('image/'))
  if (!imgs.length) return
  /* id 是主进程绑定时给的。窗口刚建出来、还没被认领的那一下是空字符串：
     这时候存图会落成 `-时间戳.png` 这种没有主人的文件，界面上也看不到。
     与其默默留垃圾，不如说清楚。 */
  if (!id) {
    hint.value = '这张便签还没准备好，稍等一下再贴'
    window.setTimeout(() => (hint.value = ''), 3000)
    return
  }

  const added: string[] = []
  let names = shots.value
  for (const raw of imgs) {
    /* 压一道再存，和主编辑器同一套规则：截图动辄三四 MB，便签只是
       「随手贴一下」，没必要让它把便签目录撑起来。压不动（小图 / GIF /
       SVG）时原样返回，不影响任何行为。 */
    const f = await shrinkImage(raw)
    const buf = new Uint8Array(await f.arrayBuffer())
    const ext = (f.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '').slice(0, 5)
    const r = await window.sticky.addShot(id, buf, ext || 'png')
    if (r.ok && r.name) {
      added.push(r.name)
      if (r.shots) names = r.shots
    } else if (r.error) {
      hint.value = r.error
      window.setTimeout(() => (hint.value = ''), 3000)
    }
  }

  shots.value = names
  if (added.length) insertShotRows(added, at)
  capture()
  scheduleSave()
  refresh()
  editor.value?.focus()
}

/** 只接管「剪贴板里就是图」这一种情况；带文字的照样让它正常粘贴 */
function onPaste(e: ClipboardEvent) {
  const dt = e.clipboardData
  if (!dt) return
  const files = Array.from(dt.files ?? []).filter((f) => f.type.startsWith('image/'))
  if (files.length) {
    e.preventDefault()
    void absorb(files, currentRange())
    return
  }
  if (dt.files && dt.files.length) return // 非图的文件：不接

  /* 文字一律按纯文本落进来。从网页复制一段带样式的字，默认粘贴会把
     span、字体、颜色整套搬进纸里 —— 便签只有一种字，那些东西只会
     让纸面看起来像别人家的网页。 */
  const plain = dt.getData('text/plain')
  if (plain) {
    e.preventDefault()
    /* NBSP 统一成普通空格：CSS 折叠得掉，不会再攒出看不见的换行 */
    document.execCommand('insertText', false, plain.replace(/\u00a0/g, ' '))
    onInput()
  }
}

function onDrop(e: DragEvent) {
  const files = Array.from(e.dataTransfer?.files ?? [])
  if (!files.some((f) => f.type.startsWith('image/'))) return
  e.preventDefault()
  void absorb(files, rangeAtPoint(e.clientX, e.clientY))
}

/** 只对「拖的是文件」放行，否则会连文字拖拽也一并接管 */
function onDragOver(e: DragEvent) {
  if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) e.preventDefault()
}

/**
 * 从便签里把图拖出去。
 *
 * 浏览器自己的拖拽只能吐出 data: / http: 的 URL，落不到资源管理器里。
 * 真正能把文件拖到桌面（以及别的编辑器）的是主进程的 startDrag —— 它
 * 交给系统一份**副本**，所以哪怕目标那边按「移动」处理，便签里的原图
 * 也不会被搬走。这里只负责把名字递过去。
 */
function onDragStart(e: DragEvent) {
  const row = (e.target as HTMLElement)?.closest?.('[data-shot]') as HTMLElement | null
  const name = row?.dataset.shot
  if (!name) return
  e.preventDefault()
  void window.sticky.dragOut(id, name)
}

/** 点图看大图；点右上角的叉把这张图从纸上拿掉 */
function onEditorClick(e: MouseEvent) {
  const el = e.target as HTMLElement | null
  if (!el) return

  const del = el.closest('.img-del')
  if (del) {
    e.preventDefault()
    const row = del.closest('[data-shot]') as HTMLElement | null
    const name = row?.dataset.shot
    if (name) void dropShot(name)
    return
  }

  const row = el.closest('[data-shot]') as HTMLElement | null
  if (row) {
    const name = row.dataset.shot
    if (name) viewing.value = name
  }
}

async function dropShot(name: string) {
  const ed = editor.value
  const row = ed?.querySelector(`[data-shot="${CSS.escape(name)}"]`)
  row?.remove()
  shots.value = await window.sticky.removeShot(id, name)
  delete shotSrc.value[name]
  capture()
  scheduleSave()
  refresh()
  ed?.focus()
}

/**
 * Esc 关掉。
 * isComposing 必须挡：中文输入法里按 Esc 是「取消这串候选词」，
 * 不挡的话用户想撤掉拼音，整张便签没了。
 */
async function onKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'Escape') {
    e.preventDefault()
    if (viewing.value) {
      viewing.value = ''
      editor.value?.focus()
      return
    }
    if (picker.value) {
      picker.value = false
      return
    }
    await close()
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault()
    await save()
  }
}

/**
 * 把一份数据整个铺到界面上。
 *
 * 「整个」是重点：这个窗口可能上一秒还是一张写着「买牛奶」的纸，下一秒被
 * 认领成了另一张空纸。正文、图、纸色、图钉、提示、色板、大图，漏掉任何一项
 * 都是上一张纸留下的残影 —— 而残影比慢更难受（用户会以为自己写的东西串了）。
 */
async function apply(d: StickyBind) {
  if (timer) clearTimeout(timer)
  id = d.id
  shots.value = d.shots ?? []
  shotSrc.value = {}
  /* 老便签的图只挂在记录上（正文里没有引用）——补成正文末尾的图片行，
     不然用户打开会以为图丢了。新便签这一步是空操作。 */
  text.value = mergeShots(d.text ?? '', shots.value)
  pinned.value = d.pinned !== false
  colorKey.value = d.color || 'amber'
  savedTo.value = d.savedTo ?? ''
  tags.value = d.tags ?? []
  hint.value = ''
  viewing.value = ''
  picker.value = false
  ready.value = false
  empty.value = !text.value.trim()
  await nextTick()
  await render()
  ready.value = true
  await nextTick()
  editor.value?.focus()
  caretToEnd()
}

const ro = ref<ResizeObserver | null>(null)

onMounted(async () => {
  /* 先挂监听再问数据：池窗口被认领时主进程是「推」过来的，
     如果晚一步挂，那一次推送就丢了，窗口会停在一张空白纸上 */
  window.sticky.onBind((d) => void apply(d))
  const data = await window.sticky.init()
  if (!data) {
    hint.value = '这张便签已经不在了'
    return
  }
  /* 池里那个还没被认领的窗口拿到的是空 id —— 它这时候不显示，
     不必铺内容；等认领时上面那个 onBind 会来一次真正的 apply */
  if (data.id) await apply(data)

  window.sticky.onFocus(() => editor.value?.focus())
  // 列表里右键换了纸色：这张纸正开着，得跟着换
  window.sticky.onColor((k) => {
    colorKey.value = k
  })
  window.addEventListener('beforeunload', onUnload)

  // 纸面大小变了（窗口拉伸、纸色换行高），方块得跟着重画
  const wrap = editor.value?.parentElement
  if (wrap && 'ResizeObserver' in window) {
    ro.value = new ResizeObserver(() => refresh())
    ro.value.observe(wrap)
  }
})

/** 正在打的那半句在窗口关掉前再存一次，别指望主进程手里那份是最新的 */
function onUnload() {
  if (timer) clearTimeout(timer)
  capture()
  void window.sticky.write(id, text.value)
}

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
  if (raf) cancelAnimationFrame(raf)
  ro.value?.disconnect()
  window.removeEventListener('beforeunload', onUnload)
})

/**
 * 窗口标题跟着首行走。
 *
 * 开着五张便签时，任务栏悬停、Alt+Tab 里全是「便签」，分不出哪张是哪张。
 * 改 document.title 就够了 —— Electron 默认允许页面标题更新窗口标题，
 * 不用再过一道 IPC。
 */
watch(
  text,
  (t) => {
    const first =
      t
        .split(/\r?\n/)
        .map((l) => (l.startsWith('![') ? '' : l))
        .find((l) => l.trim()) ?? ''
    const name = first.replace(/^[#>\-*\s]+/, '').trim().slice(0, 20)
    document.title = name || '便签'
  },
  { immediate: true },
)
</script>

<template>
  <div class="note" :style="style" @dragover="onDragOver" @drop="onDrop">
    <header class="bar">
      <div class="grip" />
      <div class="acts">
        <!-- 换纸色。
             原来这里是一颗「当前的纸色」圆点，实际做出来等于看不见 ——
             它填的就是背景那个色，只剩一圈描边，在浅纸上像个脏点。
             纸色本来就铺满了整个窗口，用户不需要再被告知一次；
             这里要的是一个「能换颜色」的入口，所以用调色板图标。 -->
        <button class="ico" title="换纸色" @click="picker = !picker">
          <Palette :size="13" :stroke-width="2" />
        </button>
        <button
          class="ico"
          :class="{ on: pinned }"
          :title="pinned ? '不再钉在最上层' : '钉在最上层'"
          @click="togglePin"
        >
          <Pin v-if="pinned" :size="13" :stroke-width="2" />
          <PinOff v-else :size="13" :stroke-width="2" />
        </button>
        <button class="ico" title="存为笔记并收起来 (Ctrl+S)" @click="save">
          <Check v-if="savedTo" :size="14" :stroke-width="2.4" />
          <NotebookPen v-else :size="13" :stroke-width="2" />
        </button>
        <button class="ico" title="关闭 (Esc)" @click="close">
          <X :size="14" :stroke-width="2" />
        </button>
      </div>
    </header>

    <Transition name="sw">
      <div v-if="picker" class="swatches">
        <button
          v-for="p in PAPERS"
          :key="p.key"
          class="sw"
          :class="{ on: p.key === colorKey }"
          :style="{ background: p.bg }"
          :title="p.name"
          @click="pickColor(p.key)"
        />
      </div>
    </Transition>

    <!-- 正文是一层可编辑内容：字和图都在这一层里，图就长在贴它的那一行。
         上面再浮一层「只看不摸」的小方块，专门画待办框 —— 图省事把方框
         插进正文的话，光标会在打字时被挪走。 -->
    <div class="body-wrap">
      <div
        ref="editor"
        class="body"
        :class="{ empty }"
        contenteditable="true"
        spellcheck="false"
        data-ph="想到什么就写…（截图可以直接 Ctrl+V 贴进来）"
        @input="onInput"
        @beforeinput="onBeforeInput"
        @keydown="onKey"
        @scroll="onScroll"
        @paste="onPaste"
        @click="onEditorClick"
        @dragstart="onDragStart"
      />
      <div class="boxes" aria-hidden="true">
        <span
          v-for="b in boxes"
          :key="b.l"
          class="cbox"
          :class="{ on: b.on }"
          :style="{ left: `${b.left}px`, top: `${b.top}px` }"
          @mousedown.prevent
          @click="toggleBoxAt(b.l)"
        />
      </div>
    </div>

    <Transition name="fade">
      <p v-if="hint" class="hint">{{ hint }}</p>
    </Transition>

    <!-- 点开看大图。便签窗口本身很小，纸上的缩略图只够认出是哪张 -->
    <Transition name="fade">
      <div v-if="viewing" class="zoom" @click="viewing = ''">
        <img :src="shotSrc[viewing]" :alt="''" />
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.note {
  height: 100%;
  display: flex;
  flex-direction: column;
  position: relative;
}

/* 顶部这条既是标题栏，也是唯一能拖动窗口的地方。
   按钮要反着声明 no-drag，否则点上去会变成拖窗口。 */
.bar {
  flex: none;
  height: 32px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 6px 0 10px;
  -webkit-app-region: drag;
}

.grip {
  flex: 1;
  min-width: 0;
  height: 100%;
}

.acts {
  flex: none;
  display: flex;
  align-items: center;
  gap: 1px;
  -webkit-app-region: no-drag;
}

.ico {
  width: 24px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: 5px;
  color: var(--p-dim);
  transition: background 130ms ease, color 130ms ease;
}
.ico:hover {
  background: var(--p-hover);
  color: inherit;
}
/* 钉住状态给个实心感：这个按钮是「开着」的开关，不是一次性动作 */
.ico.on {
  color: inherit;
}

.swatches {
  position: absolute;
  top: 34px;
  right: 8px;
  z-index: 8;
  display: flex;
  gap: 6px;
  padding: 6px 7px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.72);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.13);
}

.sw {
  width: 17px;
  height: 17px;
  border-radius: 50%;
  border: 1px solid rgba(0, 0, 0, 0.18);
  transition: transform 120ms ease;
}
.sw:hover {
  transform: scale(1.16);
}
.sw.on {
  /* 选中的那张套一圈外环而不是把描边加粗：加粗会把色块本身挤小一圈，
     六颗颜色并排时看着像对不齐 */
  box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.3);
}

.body-wrap {
  flex: 1;
  min-height: 0;
  position: relative;
}

/* 正文层。字号行高和内边距决定「一行有多高」，待办框的坐标是照这里
   量出来的，改尺寸只需要改这一处。 */
.body {
  position: absolute;
  inset: 0;
  padding: 6px 15px 14px;
  font-family: inherit;
  font-size: 14px;
  line-height: 1.66;
  letter-spacing: 0.01em;
  /* pre-line 而不是 pre-wrap：正文本来就按行拆成了块，不需要靠 CSS 保
     留换行；而 pre-wrap 会把行尾一串空格也「保留」下来 —— 空格多到行宽
     装不下时会自己折到下一行，把后面的字顶下去，纸上就出现一大块看不见
     的空白（按着空格想换行的人会正好踩中）。pre-line 折叠连续空格，
     空格再多也不会折出空行，文字仍然照常软换行。 */
  white-space: pre-line;
  overflow-wrap: break-word;
  word-break: normal;
  border: 0;
  outline: none;
  overflow-y: auto;
  scrollbar-gutter: stable;
  cursor: text;
}

/* 空纸的占位字。contenteditable 没有原生 placeholder，只能骗一下 */
.body.empty::before {
  content: attr(data-ph);
  position: absolute;
  left: 15px;
  top: 6px;
  right: 15px;
  color: var(--p-dim);
  opacity: 0.75;
  pointer-events: none;
}

.body::-webkit-scrollbar {
  width: 7px;
}
.body::-webkit-scrollbar-thumb {
  background: color-mix(in oklab, var(--p-dim) 42%, transparent);
  border-radius: 4px;
}
.body::-webkit-scrollbar-thumb:hover {
  background: color-mix(in oklab, var(--p-dim) 66%, transparent);
}
.body::-webkit-scrollbar-track {
  background: transparent;
}

/* ── 正文里的两种行 ──
   这些节点是 JS 直接建出来的（不是模板里的），拿不到 scoped 的 data 属性，
   所以必须用 :deep()。 */
.body :deep(.ln) {
  min-height: 1.66em;
}

/* 图片行：独占一行，高度由图片自己撑开。min-height 要清零，否则
   1.66em 的保底高度会在图下面留一道空。 */
.body :deep(.img-ln) {
  position: relative;
  min-height: 0;
  margin: 5px 0;
  line-height: 0;
}
.body :deep(.img-ln img) {
  display: block;
  max-width: 100%;
  /* 便签窗口本来就小，一张竖屏截图按原比例铺满会把整张纸顶出去。
     200px 是「一眼认得出是哪张、又还留得下几行字」的位置。 */
  max-height: 200px;
  border-radius: 6px;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.1);
  cursor: zoom-in;
  -webkit-user-drag: element;
  user-select: none;
}

.body :deep(.img-del) {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.52);
  color: #fff;
  font-size: 12px;
  line-height: 1;
  opacity: 0;
  transition: opacity 120ms ease;
}
.body :deep(.img-ln:hover .img-del) {
  opacity: 1;
}

/* ── 待办框的浮层 ──
   整层不接指针事件，只有那些方块接 —— 点在别处仍然落在正文上，
   光标该去哪去哪。 */
.boxes {
  position: absolute;
  inset: 0;
  z-index: 2;
  overflow: hidden;
  pointer-events: none;
}

.cbox {
  position: absolute;
  width: 13px;
  height: 13px;
  box-sizing: border-box;
  border-radius: 3.5px;
  border: 1.5px solid color-mix(in oklab, var(--p-dim) 88%, transparent);
  background: rgba(255, 255, 255, 0.46);
  pointer-events: auto;
  cursor: pointer;
  transition:
    background 110ms ease,
    border-color 110ms ease;
}
.cbox:hover {
  border-color: var(--p-dim);
  background: rgba(255, 255, 255, 0.72);
}
.cbox.on {
  /* 用正文色而不是次级色：次级色在白勾下面太淡，勾会糊成一团 */
  background: color-mix(in oklab, var(--p-fg) 72%, transparent);
  border-color: transparent;
}
.cbox.on::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  width: 4px;
  height: 7px;
  transform: translate(-50%, -58%) rotate(42deg);
  border-right: 1.6px solid #fff;
  border-bottom: 1.6px solid #fff;
  border-radius: 1px;
}

/* 看大图。铺满整张纸，点任意处退出 */
.zoom {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: grid;
  place-items: center;
  padding: 10px;
  background: rgba(0, 0, 0, 0.74);
  cursor: zoom-out;
}
.zoom img {
  max-width: 100%;
  max-height: 100%;
  border-radius: 6px;
  object-fit: contain;
}

/* 提示条压在底部，不占正文高度：存完跳一行字出来，不该把正在写的东西往上顶 */
.hint {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 8px;
  z-index: 4;
  margin: 0;
  padding: 4px 8px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.82);
  color: var(--p-dim);
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  pointer-events: none;
}

.sw-enter-active,
.sw-leave-active {
  transition: opacity 120ms ease, transform 120ms ease;
}
.sw-enter-from,
.sw-leave-to {
  opacity: 0;
  transform: translateY(-4px) scale(0.96);
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 180ms ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>

<!--
  高亮是 CSS Custom Highlight 的样式，选择器是 `::highlight(名字)`，
  没法带 scoped 的属性选择器 —— 只能放全局。名字加了 nota-sticky 前缀，
  且这个样式表只有便签窗口加载，不会漏到主界面去。
-->
<style>
::highlight(nota-sticky-tag) {
  background-color: rgba(0, 0, 0, 0.075);
}

/* 待办行前面那个 `- ` 是留给「存为笔记」的 Markdown 记号，在纸上压淡：
   它只是语法，不该和方框一起抢眼睛 */
::highlight(nota-sticky-li) {
  color: var(--p-dim);
}

/* `[ ]` 三个字留着占位（宽度不变）但看不见，方块由浮层画在上面 */
::highlight(nota-sticky-box) {
  color: transparent;
}
</style>
