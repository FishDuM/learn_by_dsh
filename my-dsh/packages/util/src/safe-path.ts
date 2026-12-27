/**
 * 安全工作区路径解析模块。
 *
 * 防御目标：
 * 1. `../` 相对目录穿越；
 * 2. 字符串前缀碰撞（例如 `/tmp/ws` 与 `/tmp/ws2` 不可用 `startsWith` 判断）；
 * 3. 符号链接逃逸（通过 `fs.realpathSync` 追踪真实物理目标）；
 * 4. macOS 下 `/var` -> `/private/var`、`/tmp` -> `/private/tmp` 的系统别名归一化；
 * 5. 目标文件尚不存在时，向上回溯到最深已存在祖先目录进行 `realpathSync`，
 *    防止借助父目录符号链接在工作区外创建新文件。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

/** 当候选路径突破工作区边界或包含非法字符时抛出的强类型错误。 */
export class PathBoundaryError extends Error {
  public readonly workspaceRoot: string
  public readonly candidatePath: string
  public readonly resolvedPath?: string

  constructor(
    message: string,
    workspaceRoot: string,
    candidatePath: string,
    resolvedPath?: string,
  ) {
    super(message)
    this.name = 'PathBoundaryError'
    this.workspaceRoot = workspaceRoot
    this.candidatePath = candidatePath
    this.resolvedPath = resolvedPath
  }
}

/**
 * 解析一个可能尚不存在的目标路径的真实物理路径。
 *
 * 做法：若路径自身存在，直接调用 `fs.realpathSync`；
 * 若路径不存在，则将未创建的尾段压入 `pendingSegments`，逐级向上寻找最深已存在的
 * 祖先目录并对其执行 `realpathSync`，最后把规范化的尾段重新拼回。
 */
function resolveRealPathAllowMissing(absPath: string): string {
  const pendingSegments: string[] = []
  let current = path.resolve(absPath)

  while (true) {
    try {
      const realAncestor = fs.realpathSync(current)
      if (pendingSegments.length === 0) {
        return realAncestor
      }
      return path.resolve(realAncestor, ...pendingSegments.reverse())
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      if (err.code !== 'ENOENT') {
        throw error
      }
      const parent = path.dirname(current)
      if (parent === current) {
        // 已退到文件系统根目录仍无法解析，直接返回规范化绝对路径
        return path.resolve(absPath)
      }
      pendingSegments.push(path.basename(current))
      current = parent
    }
  }
}

/**
 * 使用 `path.relative` 判断 `targetPath` 是否严格位于 `rootPath` 内（含根目录本身）。
 * 相比 `target.startsWith(root)`，它能彻底杜绝 `/tmp/ws` 误放行 `/tmp/ws2` 的前缀碰撞漏洞。
 */
function isWithinRoot(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath)
  if (relative === '') {
    return true
  }
  return !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * 将 `candidatePath` 安全解析为工作区内的真实绝对路径。
 * 若越界或包含非法空字节，抛出 {@link PathBoundaryError}。
 */
export function resolveSafeWorkspacePath(workspaceRoot: string, candidatePath: string): string {
  if (workspaceRoot.includes('\0') || candidatePath.includes('\0')) {
    throw new PathBoundaryError(
      '路径包含非法空字节 (NUL byte)',
      workspaceRoot,
      candidatePath,
    )
  }

  const realRoot = resolveRealPathAllowMissing(path.resolve(workspaceRoot))
  const joined = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(realRoot, candidatePath)

  const realTarget = resolveRealPathAllowMissing(joined)

  if (!isWithinRoot(realRoot, realTarget)) {
    throw new PathBoundaryError(
      `拒绝越界路径访问: ${candidatePath} (解析为 ${realTarget}，超出 ${realRoot})`,
      realRoot,
      candidatePath,
      realTarget,
    )
  }

  return realTarget
}

/**
 * 断言候选路径位于工作区边界内，并返回其真实物理绝对路径。
 * 与 {@link resolveSafeWorkspacePath} 等价，语义上更适合作为工具入口守卫函数。
 */
export function assertSafeWorkspacePath(workspaceRoot: string, candidatePath: string): string {
  return resolveSafeWorkspacePath(workspaceRoot, candidatePath)
}
