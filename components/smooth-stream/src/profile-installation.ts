/** 仅 Host 使用的 profile 来源检查与固定 npm 更新执行器。 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 可通过固定的 pnpm 调用进行更新的 profile 安装。 */
export interface NpmProfileInstallation {
  kind: 'npm'
  profileDir: string
  profileName: string
}

/** 本地来源有意不纳入一键 npm 更新。 */
export interface DevelopmentProfileInstallation {
  kind: 'development'
}

/** 当前活动上下文不是可识别的 profile 依赖。 */
export interface UnmanagedProfileInstallation {
  kind: 'unmanaged'
}

/** 插件 Host RPC 可见的安装来源。 */
export type ProfileInstallation = NpmProfileInstallation | DevelopmentProfileInstallation | UnmanagedProfileInstallation

interface ProfileManifest {
  dependencies?: unknown
  dsh?: unknown
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function profileDirectory(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined) return undefined
  try {
    const url = new URL(baseUrl)
    return url.protocol === 'file:' ? fileURLToPath(url) : undefined
  } catch {
    return undefined
  }
}

function hasBundle(manifest: ProfileManifest, packageName: string): boolean {
  const dsh = record(manifest.dsh)
  const profile = record(dsh?.profile)
  const bundles = profile?.bundles
  return Array.isArray(bundles) && bundles.includes(packageName)
}

function isLocalSpecifier(specifier: string): boolean {
  return specifier.startsWith('link:')
    || specifier.startsWith('file:')
    || specifier.startsWith('.')
    || isAbsolute(specifier)
    || /^[A-Za-z]:[\\/]/.test(specifier)
}

function isRegistrySpecifier(specifier: string): boolean {
  // registry 的版本范围/tag 既不含 scheme 也不含路径。所有包管理器扩展
  // （catalog:、patch:、portal:、workspace: 等）都按未确认处理，
  // 而不是猜测一次更新就能替换它。
  return specifier.length > 0 && !specifier.includes(':') && !/[\\/]/.test(specifier)
}

function isNpmSpecifier(specifier: string, packageName: string): boolean {
  if (!specifier.startsWith('npm:')) return isRegistrySpecifier(specifier)
  const aliased = specifier.slice('npm:'.length)
  if (aliased === packageName) return true
  const prefix = `${packageName}@`
  return aliased.startsWith(prefix) && isRegistrySpecifier(aliased.slice(prefix.length))
}

/**
 * 只读取由当前 Cordis 配置树锚定的 profile manifest。
 * 格式错误或无关的配置树永远不会获得更新入口。
 */
export function inspectProfileInstallation(
  baseUrl: string | undefined,
  packageName: string,
): ProfileInstallation {
  const profileDir = profileDirectory(baseUrl)
  if (profileDir === undefined) return { kind: 'unmanaged' }
  let manifest: ProfileManifest
  try {
    manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as ProfileManifest
  } catch {
    return { kind: 'unmanaged' }
  }
  const dependencies = record(manifest.dependencies)
  const specifier = dependencies?.[packageName]
  if (typeof specifier !== 'string' || !hasBundle(manifest, packageName)) {
    return { kind: 'unmanaged' }
  }
  if (isLocalSpecifier(specifier)) return { kind: 'development' }
  if (!isNpmSpecifier(specifier, packageName)) return { kind: 'unmanaged' }
  return { kind: 'npm', profileDir, profileName: basename(profileDir) }
}

/** 执行与 profile 用户手动调用相同的固定包更新操作。 */
export function updateNpmProfilePackage(profileDir: string, packageName: string): Promise<void> {
  const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['update', packageName], {
      cwd: profileDir,
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`dsh-smooth-stream: pnpm update failed (${signal ?? String(code)})`))
    })
  })
}
