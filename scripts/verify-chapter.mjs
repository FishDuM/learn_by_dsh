#!/usr/bin/env node
/**
 * 单篇教程质量门禁脚本（严格把关每一篇精写教程！）
 *
 * 用法：
 *   pnpm docs:verify-chapter docs/stages/stage-02/01-event-sourcing-and-append-only.md
 *   node scripts/verify-chapter.mjs --guide docs/guide/freshman-camp/*.md
 *
 * 校验项：
 * 1. 纯正文深度字数（剔除围栏代码块与 HTML 注释后去空白）>= 2800 字（--guide 模式不强制）；
 * 2. 至少 4 个二级标题（## ），且覆盖核心教学环节关键词（--guide 模式不强制）；
 * 3. 代码块零省略（禁止 // ... 省略、TODO: 略 等截断写法）；
 * 4. 所有 `完整文件：\`<relPath>\`` 后紧跟的围栏代码块必须与磁盘真实文件 100% 字节级一致；
 * 5. Markdown / VitePress 安全性：围栏成对闭合、代码块外无未反引号包裹的 `{{...}}`、引用的 `/images/*.svg` 真实存在；
 * 6. 零补丁与零甩锅校验：正文（代码块外）禁止出现边界对照、精简版省略、暂未实现等补丁式表述。
 */

import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const rawArgs = process.argv.slice(2)
const guideMode = rawArgs.includes('--guide')
let minCharsOverride = null
const args = []
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--guide') continue
  if (rawArgs[i] === '--min-chars' && rawArgs[i + 1]) {
    minCharsOverride = Number(rawArgs[i + 1])
    i += 1
    continue
  }
  args.push(rawArgs[i])
}
// 可通过环境变量 MIN_PROSE_CHARS 或 --min-chars 覆盖每章纯正文最低字数门槛
const MIN_PROSE_CHARS = Number(minCharsOverride ?? process.env.MIN_PROSE_CHARS ?? 2800)

// 禁止出现的占位/偷懒式截断写法，确保教程里的代码可完整复现
const FORBIDDEN_OMISSION_PATTERNS = [
  /\/\/\s*\.\.\.\s*省略/,
  /\/\*\s*省略\s*\*\//,
  /\/\/\s*TODO:\s*略/i,
  /\/\/\s*此处省略/,
  /\/\/\s*其余代码略/,
]

// 禁止出现的补丁式/甩锅给官方仓库/旧人设/AI 套话表达
const FORBIDDEN_PATCHWORK_PATTERNS = [
  /边界对照/,
  /精简版省略/,
  /本教程精简版/,
  /暂未实现/,
  /对照官方源码深潜/,
  /已全面升级为/,
  /Mini-DSH\s*与官方/,
  /大一新生/,
  /新生起步/,
  /新生训练营/,
  /大学计算机新生/,
  /file:\/\/\//,
  /神兵利器/,
  /偷懒神器/,
  /超级简单/,
  /超级省心/,
  /最魔法/,
  /令人激动/,
  /恭喜！/,
  /别灰心/,
  /一文吃透/,
  /彻底告别/,
  /无缝衔接/,
  /战舰/,
  /核弹级/,
  /保姆级/,
  /秒懂/,
  /赋能/,
  /完美闭环/,
]

/**
 * 校验单篇 Markdown 教程章节的质量门禁。
 * 返回结构化结果对象（含 ok、字数、H2 数、已校验完整源码文件数与错误明细）。
 */
function verifyFile(relPath, options = { guideMode: false }) {
  const fullPath = path.resolve(ROOT, relPath)
  const errors = []
  const warnings = []

  if (!fs.existsSync(fullPath)) {
    return { relPath, ok: false, proseChars: 0, h2Count: 0, verifiedFiles: 0, errors: [`文件不存在: ${relPath}`], warnings }
  }

  const raw = fs.readFileSync(fullPath, 'utf8')
  const lines = raw.split(/\r?\n/)

  // 1. 检查围栏代码块是否成对闭合（按行解析，避免误判正文中的三反引号）
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let fenceLang = ''
  const codeBlocks = []
  let currentBlockLines = []
  let currentBlockStartLine = 0
  const proseLines = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fenceMatch = line.match(/^(`{3,}|~{3,})(.*)$/)
    if (!inFence) {
      if (fenceMatch) {
        inFence = true
        fenceChar = fenceMatch[1][0]
        fenceLen = fenceMatch[1].length
        fenceLang = fenceMatch[2].trim()
        currentBlockLines = []
        currentBlockStartLine = i + 1
      } else {
        proseLines.push({ lineNo: i + 1, text: line })
      }
    } else {
      if (fenceMatch && fenceMatch[1][0] === fenceChar && fenceMatch[1].length >= fenceLen && fenceMatch[2].trim() === '') {
        codeBlocks.push({
          startLine: currentBlockStartLine,
          lang: fenceLang,
          content: currentBlockLines.join('\n'),
        })
        inFence = false
        fenceChar = ''
        fenceLen = 0
        fenceLang = ''
      } else {
        currentBlockLines.push(line)
      }
    }
  }

  if (inFence) {
    errors.push(`存在未闭合的围栏代码块（起始行 L${currentBlockStartLine}）`)
  }

  // 2. 纯正文深度字数检查（去掉 HTML 注释与所有空白）
  const proseJoined = proseLines.map((l) => l.text).join('\n').replace(/<!--[\s\S]*?-->/g, '')
  const proseChars = proseJoined.replace(/\s+/g, '').length
  if (!options.guideMode && proseChars < MIN_PROSE_CHARS) {
    errors.push(`纯正文（去代码块与空白）字数不足：当前 ${proseChars} 字，要求 >= ${MIN_PROSE_CHARS} 字`)
  }

  // 3. 二级标题数量与核心教学环节检查
  const h2Headings = proseLines.map((l) => l.text).filter((t) => /^##\s+/.test(t))
  if (!options.guideMode && h2Headings.length < 4) {
    errors.push(`二级标题（## ）数量不足：当前 ${h2Headings.length} 个，要求 >= 4 个`)
  }

  const isCapstone = /capstone/i.test(path.basename(relPath))
  const allHeadings = proseLines.map((l) => l.text).filter((t) => /^#{2,3}\s+/.test(t)).join('\n')
  if (!options.guideMode) {
    if (isCapstone) {
      if (!/(需求|规格|架构|目录)/.test(allHeadings)) errors.push('大作业章节缺少「需求/架构」小节')
      if (!/(步|实现|复盘|构建|里程碑)/.test(allHeadings)) errors.push('大作业章节缺少「分步实现/里程碑」小节')
      if (!/完整项目源码清单|完整源码/.test(allHeadings)) errors.push('大作业章节缺少「完整项目源码清单」小节')
      if (!/验收/.test(allHeadings)) errors.push('大作业章节缺少「验收清单」小节')
    } else {
      if (!/(思考|实验|练习|动手)/.test(allHeadings)) errors.push('正文章节缺少「动手/练习/思考」小节')
    }
  }

  // 4. 检查代码块零省略
  for (const block of codeBlocks) {
    for (const pattern of FORBIDDEN_OMISSION_PATTERNS) {
      if (pattern.test(block.content)) {
        errors.push(`代码块 L${block.startLine} 命中禁止的省略写法: ${pattern}`)
      }
    }
  }

  // 5. 检查 `完整文件：\`<relPath>\`` 后的代码块是否与真实磁盘文件 100% 一致
  let verifiedFiles = 0
  const fileMarkerRegex = /完整文件：`([^`]+)`/g
  let match
  while ((match = fileMarkerRegex.exec(raw)) !== null) {
    const targetRel = match[1]
    const targetFull = path.resolve(ROOT, targetRel)
    if (!fs.existsSync(targetFull)) {
      errors.push(`声明的完整源码文件不存在: ${targetRel}`)
      continue
    }
    const after = raw.slice(match.index + match[0].length)
    const nextFence = after.match(/^\s*```[^\n]*\n([\s\S]*?)\n```/)
    if (!nextFence) {
      errors.push(`\`完整文件：${targetRel}\` 后未紧跟有效的围栏代码块`)
      continue
    }
    const expected = fs.readFileSync(targetFull, 'utf8').trimEnd().replace(/\r\n/g, '\n')
    const actual = nextFence[1].trimEnd().replace(/\r\n/g, '\n')
    if (actual !== expected) {
      errors.push(`代码块与真实源文件不一致: ${targetRel}（请先运行 pnpm docs:sync-code）`)
      continue
    }
    verifiedFiles += 1
  }

  // 6. 检查代码块外是否存在未用反引号包裹的裸 `{{...}}` 或可疑大写 HTML/Vue 标签
  const allowedHtmlTags = new Set(['br','hr','img','a','p','div','span','sub','sup','strong','em','code','pre','table','tr','td','th','ul','ol','li','details','summary','blockquote'])
  for (const { lineNo, text } of proseLines) {
    const withoutInlineCode = text.replace(/`[^`]*`/g, '')
    if (/\{\{[^}]+\}\}/.test(withoutInlineCode)) {
      errors.push(`L${lineNo} 在代码块外包含未反引号包裹的 {{...}}，请改为 \`{{...}}\` 避免 Vue 模板报错`)
    }
    const tagRegex = /<([A-Za-z][A-Za-z0-9_-]*)(?:\s[^>]*)?>/g
    let tm
    while ((tm = tagRegex.exec(withoutInlineCode)) !== null) {
      const tagName = tm[1]
      if (!allowedHtmlTags.has(tagName.toLowerCase())) {
        errors.push(`L${lineNo} 在代码块外包含未转义标签 <${tagName}>，请用反引号包裹避免 Vue 编译报错`)
      }
    }
  }

  // 7. 检查引用的 /images/*.svg 是否真实存在，并要求每篇正文至少嵌入 2 张配图
  const imgRegex = /!\[[^\]]*\]\((\/images\/[^)\s]+)\)/g
  let imgCount = 0
  while ((match = imgRegex.exec(proseJoined)) !== null) {
    imgCount += 1
    const imgRel = match[1]
    const imgFull = path.join(ROOT, 'docs/public', imgRel)
    if (!fs.existsSync(imgFull)) {
      errors.push(`引用的图片资源不存在: ${imgRel} (期望路径: docs/public${imgRel})`)
    }
  }
  if (!options.guideMode && imgCount < 2) {
    errors.push(`配图数量不足：当前 ${imgCount} 张，要求每篇正文 >= 2 张 SVG 图解`)
  }

  // 8. 零补丁与零甩锅检查（仅检查正文，不扫描同步进来的真实 TS 代码）
  for (const { lineNo, text } of proseLines) {
    for (const pattern of FORBIDDEN_PATCHWORK_PATTERNS) {
      if (pattern.test(text)) {
        errors.push(`L${lineNo} 正文命中禁止的补丁/甩锅表达: ${pattern}`)
      }
    }
  }

  return {
    relPath,
    ok: errors.length === 0,
    proseChars,
    h2Count: h2Headings.length,
    verifiedFiles,
    errors,
    warnings,
  }
}

if (args.length === 0) {
  console.error('用法: node scripts/verify-chapter.mjs [--guide] [--min-chars N] <markdown文件路径> [...]')
  process.exit(1)
}

let failed = 0
for (const file of args) {
  const res = verifyFile(file, { guideMode })
  if (res.ok) {
    console.log(
      `✅ PASS ${res.relPath} | 纯正文=${res.proseChars}字 | H2=${res.h2Count} | 字节级校验源码=${res.verifiedFiles}个`,
    )
  } else {
    failed += 1
    console.error(
      `❌ FAIL ${res.relPath} | 纯正文=${res.proseChars}字 | H2=${res.h2Count} | 校验源码=${res.verifiedFiles}个`,
    )
    for (const err of res.errors) {
      console.error(`   - ${err}`)
    }
  }
}

if (failed > 0) {
  console.error(`\n质量门禁未通过：${failed}/${args.length} 篇存在问题。`)
  process.exit(1)
}
console.log(`\n🎉 全部 ${args.length}/${args.length} 篇章节通过质量门禁！`)
