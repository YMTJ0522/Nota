/**
 * 便签正文的「文本规则」。
 *
 * 便签存的是纯文本：`#docker` 是标签，`- [ ]` 是待办。要在这上面加一点
 * 「认得出你在写什么」的能力，又不能把正文变成富文本 —— 富文本里的
 * 标签是节点，改一次就得重排一次 DOM，中文输入法当场就会出错。
 *
 * 所以正文仍然是纯文本，只是外面套了三样东西：
 *   · `#tag` 的底色、待办记号的淡化，用 CSS Custom Highlight 按文字范围上色；
 *   · 待办框画在一层浮层上，点一下改的仍是文本里的 `[ ]`；
 *   · 图是正文里的一行 `![](media/xxx.png)`，不是富文本里的一个节点。
 *
 * 这个文件只剩「什么算标签、什么算待办」这两条正则，以及从正文里扫标签。
 */

/**
 * 行首的待办框：`- [ ]` / `* [x]` / `1. [ ]`。
 *
 * 只认行首（前面允许缩进）：正文中间随便一个 `[ ]` 不该变成能点的东西，
 * 那会把「写一个数组下标」变成「手滑打了个勾」。
 */
export const BOX_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]/

/**
 * 正文里的 `#标签`。
 *
 * 前一个字符必须不是词字符 —— 不然 `a#b` 这种（颜色值、锚点）也会亮起来。
 * 首字符限定字母/下划线/中文，**不允许数字**：`见 #3`、`第 #2 条` 是引用编号，
 * 不是标签，一条便签里挂上十个数字标签比不挂还乱。
 */
export const TAG_RE = /(^|[\s(（[【,，;；:：、。!！?？"'“”‘’])#([\p{L}_][\p{L}\p{N}_\-./]{1,23})/gu

/**
 * 正文里出现了哪些标签。给「打标签」这件事省掉一次弹窗：
 * 写着 `#docker` 就已经把它挂上了。
 */
export function tagsInText(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    // 每行单独跑：TAG_RE 的 `^` 在整串上只认开头
    for (const m of line.matchAll(new RegExp(TAG_RE.source, 'gu'))) {
      const name = m[2]
      if (seen.has(name)) continue
      seen.add(name)
      out.push(name)
    }
  }
  return out
}
