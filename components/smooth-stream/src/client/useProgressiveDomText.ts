/**
 * 面向不透明 Agent 渲染器的渐进式文字揭示。
 *
 * Slot 渲染器拥有任意 React 树，因此通用集成无法克隆或分类它们的业务组件。
 * 此 hook 原样保留该树及其所有事件处理器，只在行属于实时 Agent 回合时对可见
 * Text 节点的数据做节奏控制。不引入 clip、mask、覆盖层，也不复制无障碍树。
 */

import { useLayoutEffect, type RefObject } from 'react'
import { computeAdaptiveQueueStep } from './useSmoothStreamContent.ts'
import { debugRuntime } from './debugRuntime.ts'
import { FrameCoordinator } from './FrameCoordinator.ts'

interface TextRevealRecord {
  chars: readonly string[]
  full: string
  shown: number
}

/** 每个根节点最近一次呈现的文字，在 follow 生命周期切换之间保留。 */
const ledgerByRoot = new WeakMap<HTMLElement, Map<Text, TextRevealRecord>>()

/**
 * 当某个 Text 节点离开文档时，按根节点保留的揭示前沿。
 *
 * React 会通过替换节点而非原地编辑来重新渲染流式尾部，替换进来的节点是一个全新
 * 的 Text，没有任何记录。若为它写入空字符串，就会把读者已看过的文字重新打一遍
 * —— 这正是输出看起来“倒带”的原因。若替换后的文字仍以已呈现的前缀开头，现在
 * 就改为从该前缀继续。
 */
interface TextRevealCarry {
  chars: readonly string[]
  shown: number
  at: number
}

const carryByRoot = new WeakMap<HTMLElement, TextRevealCarry[]>()
const CARRY_LIMIT = 12
const CARRY_TTL_MS = 1500
const nowMs = (): number => (typeof performance === 'undefined' ? Date.now() : performance.now())

const SKIP_TEXT_SELECTOR = [
  '[aria-hidden="true"]',
  '[aria-live]',
  '[contenteditable="true"]',
  'script',
  'style',
  'textarea',
].join(',')

function revealable(node: Text, root: HTMLElement): boolean {
  if (node.data.trim() === '') return false
  const parent = node.parentElement
  return parent !== null
    && root.contains(parent)
    && parent.closest(SKIP_TEXT_SELECTOR) === null
}

function commonPrefix(left: readonly string[], right: readonly string[]): number {
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left[index] === right[index]) index += 1
  return index
}

/**
 * 为 React 组件有意保持不透明的渲染器中的文字控制节奏。
 * 初始内容仅在确实是新行时才揭示；之后的变更持续控制节奏，直到 `enabled` 变为
 * false，此时会在 paint 之前同步恢复渲染器的完整内容。
 */
export function useProgressiveDomText(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  revealInitial: boolean,
  speedCpsRef: { current: number },
  onSettled?: (() => void) | undefined,
): void {
  useLayoutEffect(() => {
    const root = rootRef.current
    if (root === null || typeof document === 'undefined') return

    let records = ledgerByRoot.get(root)
    if (!enabled && records === undefined) return
    if (records === undefined) {
      records = new Map<Text, TextRevealRecord>()
      ledgerByRoot.set(root, records)
    }

    const forEachText = (from: Node, callback: (text: Text) => void): void => {
      if (from.nodeType === Node.TEXT_NODE) {
        callback(from as Text)
        return
      }
      const walker = document.createTreeWalker(from, NodeFilter.SHOW_TEXT)
      let current = walker.nextNode()
      while (current !== null) {
        callback(current as Text)
        current = walker.nextNode()
      }
    }

    const carryLedger = (): TextRevealCarry[] => {
      let list = carryByRoot.get(root)
      if (list === undefined) {
        list = []
        carryByRoot.set(root, list)
      }
      return list
    }

    const rememberCarry = (record: TextRevealRecord): void => {
      if (record.shown <= 0) return
      const list = carryLedger()
      list.push({ chars: record.chars, shown: record.shown, at: nowMs() })
      while (list.length > CARRY_LIMIT) list.shift()
    }

    /**
     * 替换节点可以继承的前沿。其文字必须仍以已呈现的前缀开头，因此读者从未见过
     * 的字符绝不会被跳过；该条目只会被消费一次，所以被拆分出的兄弟节点会各自正常
     * 揭示。
     */
    const takeCarry = (chars: readonly string[]): number => {
      const list = carryLedger()
      const now = nowMs()
      while (list.length > 0 && now - list[0]!.at > CARRY_TTL_MS) list.shift()
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const entry = list[index]!
        if (entry.shown > chars.length) continue
        if (commonPrefix(entry.chars, chars) < entry.shown) continue
        list.splice(index, 1)
        return entry.shown
      }
      return 0
    }

    const settle = (text: Text): void => {
      if (!revealable(text, root)) return
      const chars = [...text.data]
      records.set(text, { chars, full: text.data, shown: chars.length })
    }

    const snapshotVisible = (): void => {
      const current = new Set<Text>()
      forEachText(root, (text) => {
        if (!revealable(text, root)) return
        current.add(text)
        settle(text)
      })
      for (const text of records.keys()) {
        if (!current.has(text)) records.delete(text)
      }
    }

    if (!enabled) {
      snapshotVisible()
      const observer = typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(snapshotVisible)
      observer?.observe(root, { childList: true, characterData: true, subtree: true })
      return () => {
        observer?.disconnect()
      }
    }

    const pending = new Set<Text>()
    const internalWrites = new WeakMap<Text, string>()
    let frameTaskId: string | null = null
    let lastFrame: number | null = null
    let debt = 0
    let stopped = false
    let announcedSettled = false
    const streamId = `dom-${Math.random().toString(36).slice(2)}`

    const coordinator = FrameCoordinator.forDocument()
    const stopFrameTask = (): void => {
      if (frameTaskId === null) return
      coordinator.unregisterTask(frameTaskId)
      frameTaskId = null
    }

    const announceSettled = (): void => {
      lastFrame = null
      debt = 0
      speedCpsRef.current = 35
      debugRuntime.reportStream(streamId, null)
      if (announcedSettled) return
      announcedSettled = true
      onSettled?.()
    }

    const write = (node: Text, value: string): void => {
      if (node.data === value) return
      internalWrites.set(node, value)
      node.data = value
    }

    const enqueue = (node: Text, full: string, preserve: TextRevealRecord | undefined): void => {
      if (!revealable(node, root)) return
      const chars = [...full]
      const preserved = preserve === undefined
        ? takeCarry(chars)
        : Math.min(preserve.shown, commonPrefix(preserve.chars, chars))
      const record = { chars, full, shown: preserved }
      records.set(node, record)
      if (preserved < chars.length) {
        pending.add(node)
        announcedSettled = false
      } else {
        pending.delete(node)
      }
      write(node, chars.slice(0, preserved).join(''))
    }

    const visit = (from: Node, reveal: boolean): void => {
      forEachText(from, (text) => {
        if (!revealable(text, root)) return
        if (reveal) {
          enqueue(text, text.data, records.get(text))
          return
        }
        settle(text)
      })
    }

    const forget = (from: Node): void => {
      forEachText(from, (text) => {
        if (root.contains(text)) return
        const record = records.get(text)
        // 在丢弃该节点之前，把它的揭示前沿交给接替它的节点。
        if (record !== undefined) rememberCarry(record)
        records.delete(text)
        pending.delete(text)
      })
    }

    const scheduleFrame = (): void => {
      if (stopped || pending.size === 0 || frameTaskId !== null) return
      // 搭乘共享的文档时钟，而不是私有的 rAF 链，这样 tool-output 的揭示就不会
      // 与 assistant 揭示或跟随器相互竞争。
      frameTaskId = coordinator.registerTask({
        onSimulate: (_dtMs, now) => frame(now),
      })
    }

    const frame = (now: number): boolean => {
      if (stopped) return false
      if (pending.size === 0) {
        announceSettled()
        stopFrameTask()
        return false
      }
      announcedSettled = false
      if (lastFrame === null) {
        lastFrame = now
        return true
      }
      const elapsed = Math.max(0, now - lastFrame)
      lastFrame = now
      let backlog = 0
      for (const node of pending) {
        const record = records.get(node)
        if (record !== undefined) backlog += record.chars.length - record.shown
      }
      const step = computeAdaptiveQueueStep(backlog, elapsed, debt, 1, debugRuntime.activeTuning())
      debt = step.debt
      speedCpsRef.current = step.speedCps
      let remaining = step.revealChars
      for (const node of [...pending]) {
        if (remaining <= 0) break
        const record = records.get(node)
        if (record === undefined || !node.isConnected) {
          pending.delete(node)
          records.delete(node)
          continue
        }
        const amount = Math.min(remaining, record.chars.length - record.shown)
        const shown = record.shown + amount
        const next = { ...record, shown }
        records.set(node, next)
        write(node, next.chars.slice(0, shown).join(''))
        remaining -= amount
        if (shown >= next.chars.length) pending.delete(node)
      }
      let targetChars = 0
      let displayedChars = 0
      let nextBacklog = 0
      for (const [node, record] of records) {
        if (!node.isConnected) {
          records.delete(node)
          pending.delete(node)
          continue
        }
        targetChars += record.chars.length
        displayedChars += record.shown
        if (pending.has(node)) nextBacklog += record.chars.length - record.shown
      }
      debugRuntime.reportStream(streamId, {
        backlog: nextBacklog,
        speedCps: step.speedCps,
        targetChars,
        displayedChars,
        active: pending.size > 0,
        // 这条路径逐节点揭示，且从不观察模型流自身的结束，因此无法声明进入收尾
        // 排空。报告 `false` 可让跟随器的收尾阶段由真正持有完成信号的 smoother
        // 驱动。
        producerComplete: false,
      })
      if (pending.size === 0) {
        stopFrameTask()
        announceSettled()
      }
      return pending.size > 0
    }

    visit(root, revealInitial)

    const observer = typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver((mutations) => {
          for (const mutation of mutations) {
            if (mutation.type === 'characterData') {
              const node = mutation.target as Text
              const expected = internalWrites.get(node)
              if (expected === node.data) {
                internalWrites.delete(node)
                continue
              }
              enqueue(node, node.data, records.get(node))
              continue
            }
            for (const removed of mutation.removedNodes) forget(removed)
            for (const added of mutation.addedNodes) visit(added, true)
          }
          if (pending.size === 0) announceSettled()
          else scheduleFrame()
        })
    observer?.observe(root, { childList: true, characterData: true, subtree: true })
    if (pending.size === 0) announceSettled()
    else scheduleFrame()

    return () => {
      stopped = true
      stopFrameTask()
      observer?.disconnect()
      for (const [node, record] of records) {
        const controlled = record.chars.slice(0, record.shown).join('')
        // React 可能在禁用此 hook 的同一个变更阶段提交了收尾替换。绝不要在 layout
        // 清理期间用上一份受控源值覆盖那个更新的渲染器值。
        if (node.isConnected && node.data === controlled) {
          write(node, record.full)
        }
      }
      pending.clear()
      speedCpsRef.current = 35
      debugRuntime.reportStream(streamId, null)
    }
  }, [enabled, onSettled, revealInitial, rootRef, speedCpsRef])
}
