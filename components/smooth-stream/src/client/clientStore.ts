/**
 * 客户端 store 引擎的内核兼容层。
 *
 * DSH 0.1.2 把快照 store 从 `@deepseek-ai/dsh-client-runtime` 拆成独立的
 * `@deepseek-ai/dsh-client-store` 模块表种子，而 ≤ 0.1.1 的内核仍把它放在
 * client-runtime 的 client 面上。客户端模块表只应答启动内核实际提供的模块，
 * 因此必须在运行时探测这个面：对任一说明符做静态 require，都会在另一代内核上
 * 弄垮整棵加载器树（issue #17：顶层
 * `require("@deepseek-ai/dsh-client-runtime/client")` 让 DSH Desktop 2.0.4 /
 * kernel 0.1.2-alpha.1 上的 Web UI 直接崩溃）。
 */

type ClientRuntimeClient = typeof import('@deepseek-ai/dsh-client-runtime/client')

export interface SnapshotStoreLike<T> {
  getSnapshot(): T
  subscribe(listener: (state: T) => void): () => void
  update(mutator: (draft: T) => void): void
  set(next: T): void
}

function fallbackSnapshotStore<T extends object>(init: T): SnapshotStoreLike<T> {
  let state = init
  const listeners = new Set<(state: T) => void>()
  return {
    getSnapshot: () => state,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update: mutator => {
      const draft = Object.create(
        Object.getPrototypeOf(state),
        Object.getOwnPropertyDescriptors(state),
      ) as T
      mutator(draft)
      state = draft
      for (const listener of [...listeners]) listener(state)
    },
    set: next => {
      state = next
      for (const listener of [...listeners]) listener(state)
    },
  }
}

/**
 * 运行时 require：模块加载器工厂把自己的解析器作用域限定在启动内核的模块表上；
 * 在 Node（vitest）下没有全局 require，因此回退到 `createRequire`。
 */
function pickRequire(): NodeRequire | null {
  if (typeof require === 'function') {
    try {
      return require
    } catch {
      return null
    }
  }
  if (typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function') {
    try {
      const { createRequire } = process.getBuiltinModule('node:module')
      return createRequire(process.cwd() + '/package.json')
    } catch {
      return null
    }
  }
  return null
}

let clientStore: Partial<ClientRuntimeClient> | undefined

try {
  const req = pickRequire()
  if (req !== null) {
    try {
      // 0.1.2+ 会把拆分出的 store 包直接种入模块表。
      clientStore = req('@deepseek-ai/dsh-client-store') as ClientRuntimeClient
    } catch {
      try {
        // ≤ 0.1.1 把 store 引擎放在 client-runtime 的 client 面上。
        clientStore = req('@deepseek-ai/dsh-client-runtime/client') as ClientRuntimeClient
      } catch {
        // 见下方回退
      }
    }
  }
} catch {
  // 见下方回退
}

export interface SnapshotStore<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
  update(mutator: (draft: T) => void): void
  set(next: T): void
}

export const createSnapshotStore = (clientStore?.createSnapshotStore ?? fallbackSnapshotStore) as <T extends object>(init: T) => SnapshotStore<T>
