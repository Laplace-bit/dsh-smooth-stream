/**
 * FrameCoordinator：统一的按文档帧时钟与分阶段 layout 调度器。
 *
 * 取代文本揭示、跟随物理、渐隐绘制和诊断采样之间相互竞争、
 * 互不协调的 rAF 循环。只要有任务处于活动状态，一个文档就只拥有
 * 一个活动的动画帧。
 *
 * 每一帧的回调顺序：
 * 1. Read 阶段：layout 被标记为脏时，调用所请求的几何回调。
 * 2. Simulate 阶段：节奏、弹簧和跟随更新。
 *    任务返回 `true` 即在下一帧继续保持待命。
 * 3. Write 阶段：可选的批量 DOM 变更回调。
 *
 * 跟随任务还会在其 simulate 回调中测量并写入 DOM，以便在 paint 前
 * 修正几何。这些阶段只负责排列回调顺序，并不强制 DOM 读写分离，
 * 也不保证零 reflow。
 *
 * 在同一阶段内，后注册的任务永远不会越过先注册的任务，
 * 因此任务的相对顺序就是其注册顺序。
 *
 * `requestRead` 是通向上一帧的桥梁：刚写入影响 layout 的 DOM
 * （推进已揭示文本、mutate() 批量操作）的任务，声明几何必须
 * 在下一帧（NEXT frame）的开头、跟随引擎模拟之前重新读取。
 * 同一帧内的跟随修正，在 scroll 或 runway 写入之后仍可能需要
 * 再次进行几何测量。
 */

import { debugRuntime } from './debugRuntime.ts'

export interface FrameTask {
  readonly id: string
  /** 当帧周期内有任务将 layout 标记为脏时调用。 */
  onRead?: ((now: number) => void) | undefined
  /** 物理、轨迹与字符推进节奏的计算。处于活动状态时返回 true。 */
  onSimulate?: ((dtMs: number, now: number) => boolean) | undefined
  /** DOM 与视觉样式变更阶段（transform、text、scrollTop）。 */
  onWrite?: ((now: number) => void) | undefined
}

export class FrameCoordinator {
  private static coordinators = new WeakMap<Document, FrameCoordinator>()

  private tasks = new Map<string, FrameTask>()
  private rafId: number | null = null
  private lastTs: number | null = null
  /**
   * 待偿还的 layout 读取。初始为 false：新建的协调器没有任何未读取的写入，
   * 而若初始即为脏，时钟在第一帧之后就会一直待命。
   * 使用方通过 {@link markLayoutDirty} 声明读取需求。
   */
  private layoutDirty = false
  private nextLayoutSample = 0
  /** 每个使用方一个 id，使注销操作不会误删重新注册的任务。 */
  private nextTaskId = 0
  private doc: Document

  private constructor(doc: Document) {
    this.doc = doc
  }

  static forDocument(doc: Document = document): FrameCoordinator {
    let coordinator = FrameCoordinator.coordinators.get(doc)
    if (coordinator === undefined) {
      coordinator = new FrameCoordinator(doc)
      FrameCoordinator.coordinators.set(doc, coordinator)
    }
    return coordinator
  }

  /**
   * 标记 DOM 或几何发生变化，需要在下一帧读取 layout。
   */
  markLayoutDirty(): void {
    this.layoutDirty = true
    this.ensureLoop()
  }

  /**
   * 声明自上一帧以来写入的几何必须在下一帧开头重新读取，
   * 并为此保持时钟运行。
   */
  requestRead(): void {
    this.markLayoutDirty()
  }

  /**
   * 注册或替换动画/渲染任务。返回任务 id，
   * 以便回传给 {@link unregisterTask}。
   */
  registerTask(task: Omit<FrameTask, 'id'> & { id?: string }): string {
    const id = task.id ?? `frame-task-${this.nextTaskId++}`
    this.tasks.set(id, { ...task, id })
    this.ensureLoop()
    return id
  }

  /**
   * 当任务的流完成或元素卸载时注销该任务。
   */
  unregisterTask(id: string | null | undefined): void {
    if (id === null || id === undefined) return
    this.tasks.delete(id)
    if (this.tasks.size === 0 && !this.layoutDirty) this.stopLoop()
  }

  private ensureLoop(): void {
    if (this.rafId !== null) return
    const win = this.doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
    if (win === null) return

    const tick = (now: number) => {
      this.rafId = null

      if (this.lastTs === null) {
        this.lastTs = now
        // 空闲间隔后的第一帧只用于建立时间基准。
        this.ensureLoop()
        return
      }

      const frameIntervalMs = Math.max(0, now - this.lastTs)
      // 将帧间隔限制在 1ms 到 100ms 之间，避免主线程卡顿时
      // 物理计算出现爆炸性变化。
      const dtMs = Math.max(1, Math.min(frameIntervalMs, 100))
      this.lastTs = now

      const profiling = debugRuntime.isEnabled()
      const workStart = profiling ? performance.now() : 0
      // 1. Read 阶段（仅在某个任务声明 layout 为脏时执行）。
      if (this.layoutDirty) {
        this.layoutDirty = false
        for (const task of this.tasks.values()) task.onRead?.(now)
      }
      const readEnd = profiling ? performance.now() : 0

      // 2. Simulate 阶段（节奏步进、弹簧、滞后、分桶计算）。
      let anyActive = false
      for (const task of this.tasks.values()) {
        if (task.onSimulate?.(dtMs, now) === true) anyActive = true
      }
      const simulateEnd = profiling ? performance.now() : 0

      // 3. Write 阶段（transform、文本节点、CSS 变量、scrollTop）。
      for (const task of this.tasks.values()) task.onWrite?.(now)
      if (profiling) {
        const workEnd = performance.now()
        const readMs = readEnd - workStart
        const simulateMs = simulateEnd - readEnd
        const writeMs = workEnd - simulateEnd
        // 这些耗时拆分会被保留，而非仅测量后丢弃：这是区分
        // 一帧的时间是花在重新测量几何上、还是花在写样式上的唯一方法，
        // 仅在手动开启的调试面板中提供这些数据。
        debugRuntime.recordFrameWork(readMs, simulateMs, writeMs, this.tasks.size)
        if (workEnd - workStart >= 8) {
          const name = 'dsh-smooth-output-work'
          performance.measure(name, { start: workStart, end: workEnd, detail: {
            readMs, simulateMs, writeMs, tasks: this.tasks.size,
          } })
          performance.clearMeasures(name)
        }
        // 写后读取可能强制整页布局。仅抽样此探针，其余帧统计保持全速。
        if (now >= this.nextLayoutSample) {
          this.nextLayoutSample = now + 250
          const layoutStart = performance.now()
          void this.doc.documentElement.scrollHeight
          debugRuntime.recordLayoutCost(performance.now() - layoutStart)
        }
      }

      // 只要有任务处于活动状态、有待偿还的读取，或调用方显式
      // 保持时钟运行，就继续保持待命。
      if ((anyActive || this.layoutDirty) && this.rafId === null) {
        this.ensureLoop()
      } else if (!anyActive && !this.layoutDirty) {
        this.lastTs = null
      }
    }

    this.rafId = win.requestAnimationFrame(tick)
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      const win = this.doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
      win?.cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.lastTs = null
  }

  /**
   * 此文档当前是否拥有一个活动的、仍然需要的动画帧。
   * 仅用于清偿待偿还读取、且已无注册任务的帧不算作活动工作。
   */
  get active(): boolean {
    return this.rafId !== null && (this.tasks.size > 0 || this.layoutDirty)
  }

  /** 已注册任务的数量；测试用它来固化单时钟约定。 */
  get taskCount(): number {
    return this.tasks.size
  }

  /**
   * 释放所有任务、丢弃待偿还的读取并停止时钟。测试用它来实现隔离；
   * 生产环境的调用方会自行注销各自的任务。
   */
  shutdown(): void {
    this.tasks.clear()
    this.layoutDirty = false
    this.stopLoop()
  }
}
