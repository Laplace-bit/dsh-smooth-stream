/** 仅供 Host 使用的包元数据。package manifest 仍是唯一事实来源。 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

interface PackageManifest {
  name?: unknown
  version?: unknown
}

function packageManifestPath(): string {
  // 生产环境从安装文件中加载这个 Node 入口。Vite 的测试
  // 转换则提供 http URL，此时项目 manifest 是最接近的
  // 等价事实来源。
  try {
    let directory = dirname(fileURLToPath(import.meta.url))
    while (dirname(directory) !== directory) {
      const candidate = join(directory, 'package.json')
      if (existsSync(candidate)) {
        const value = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string }
        if (value.name === 'dsh-smooth-stream' || value.name === 'dsh-smooth-output') return candidate
      }
      directory = dirname(directory)
    }
  } catch {
    // 当面向浏览器的测试转换把 import.meta.url 替换为非文件 URL 时，
    // 回退到项目根目录。
  }
  return join(process.cwd(), 'package.json')
}

const manifest = JSON.parse(readFileSync(packageManifestPath(), 'utf8')) as PackageManifest

function readRequiredString(field: keyof PackageManifest): string {
  const value = manifest[field]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`dsh-smooth-stream: package.json must contain a non-empty ${field}`)
  }
  return value
}

export const STREAM_PACKAGE_NAME = 'dsh-smooth-stream'

/** Host 当前加载的代码版本，读取自其 manifest。 */
export const STREAM_PACKAGE_VERSION = readRequiredString('version')
