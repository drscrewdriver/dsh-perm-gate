// 幽灵 token 守卫（0.41.4 native-select 深色跟进 · perm-gate 侧）。
//
// 缺陷形态：`var(--dsw-alias-bg-surface, <fallback>)` —— 宿主从来没有 `--dsw-alias-bg-surface`
// 这个变量（docs/native-control-color-scheme.md §3 已逐 tag 验证 0 命中），所以实际生效的
// 永远是 fallback。`controlStyle` 的 fallback 曾是 `#fff`：深色主题下输入框是刺眼的白底。
//
// 本用例守三条：
//   ① src/ 内不许再出现 bg-surface（死引用清零）；
//   ② 不许出现「死 token + 白色回退」的组合（深色下白底的那个具体缺陷）；
//   ③ 反过来确认真实 token 还在用 —— 否则有人把 controlStyle 的底色整个删掉也照样绿。
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const SRC = path.join(root, 'src')

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx|css)$/.test(entry.name)) out.push(p)
  }
  return out
}

const files = walk(SRC)
const rel = (p: string) => path.relative(root, p).split(path.sep).join('/')

describe('设置面原生控件：不许钉死配色方案 / 不许引用幽灵 token', () => {
  it('判据有效：src/ 下扫到了源码文件（否则下面的断言是空转）', () => {
    expect(files.length).toBeGreaterThan(20)
  })

  it('src/ 内 bg-surface 零命中（幽灵 token 已清）', () => {
    const hits: string[] = []
    for (const f of files) {
      fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach((line, i) => {
        if (/dsw-alias-bg-surface/.test(line)) hits.push(`${rel(f)}:${i + 1} ${line.trim()}`)
      })
    }
    expect(hits).toEqual([])
  })

  it('不存在「可疑 token + 白色回退」的组合（深色下白底的成因）', () => {
    const bad: string[] = []
    for (const f of files) {
      fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach((line, i) => {
        // 同一个 var() 里既引 token 又回退成白色系；前景色/主按钮色是合法白色，排除
        const whiteFallback = /var\(\s*--dsw-alias-[a-z0-9-]+,\s*(#fff\b|#ffffff\b|white\b)/i.test(line)
        const legit = /--dsw-alias-(label-primary-foreground|button-primary)/.test(line)
        if (whiteFallback && !legit) bad.push(`${rel(f)}:${i + 1} ${line.trim()}`)
      })
    }
    expect(bad).toEqual([])
  })

  it('controlStyle 仍用真实 token bg-layer-3（防止把底色整个删掉也算通过）', () => {
    const card = fs.readFileSync(path.join(SRC, 'client', 'card.tsx'), 'utf8')
    const m = card.match(/const controlStyle: CSSProperties = \{[\s\S]*?\n\}/)
    expect(m, 'card.tsx 里找不到 controlStyle 定义（判据失效）').toBeTruthy()
    expect(m![0]).toMatch(/background:\s*'var\(--dsw-alias-bg-layer-3/)
    expect(/#fff/i.test(m![0])).toBe(false)
  })
})
