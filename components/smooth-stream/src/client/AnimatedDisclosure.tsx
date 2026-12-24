// AnimatedDisclosure：harness DisclosureRow 的界面外壳（24px 行高、悬停时
// 预览 chevron、点击整行/Enter/Space 切换），只在一处有意不同 —— 展开后的
// 主体仅保留到收起动画结束，并在 0fr 与 1fr 网格轨道之间做动画，所以展开/折叠
// 是滑行而不是瞬间跳变。harness 原语会在关闭时卸载子元素（`{open &&
// children}`），插件无法就地改变这一点，因此这个分支镜像了它的 DOM 结构和
// `data-disclosure-row` 约定：基于行属性的 host 样式和 Think 外壳照常工作。

import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { IconChevronDown } from './harnessIcons.ts'
import { yieldStreamFloorFor } from './useStreamGrowth.ts'
import css from './TypewriterAssistantNodeView.module.css'

/** 把可选的覆盖类名拼接在外壳默认类名之后。 */
function cx(...parts: Array<string | undefined>): string {
  return parts.filter(part => part !== undefined && part !== '').join(' ')
}

export interface AnimatedDisclosureProps {
  icon: ReactNode
  title: string
  open: boolean
  onToggle: () => void
  collapsedContent?: ReactNode
  children?: ReactNode
  rowClassName?: string | undefined
  leadingClassName?: string | undefined
  titleClassName?: string | undefined
  chevronClassName?: string | undefined
  /**
   * 为 false 时，主体在状态之间瞬间切换，没有网格轨道过渡。流结束时的自动
   * 关闭就采用它：会话跟随器的 settle 弹簧改为通过合成器吸收高度阶跃，
   * 滑行效果相同，却省掉十二帧的 layout 动画。
   */
  bodyTransition?: boolean
}

/**
 * 渲染一个披露头部，其展开的主体带高度动画。
 * @param props - 视觉内容、受控的展开状态，以及由点击整行和 Enter/Space
 * 触发的切换回调。
 * @returns 带动画的披露行。
 */
export function AnimatedDisclosure({
  icon,
  title,
  open,
  onToggle,
  collapsedContent,
  children,
  rowClassName,
  leadingClassName,
  titleClassName,
  chevronClassName,
  bodyTransition = true,
}: AnimatedDisclosureProps) {
  const track = useRef<HTMLDivElement>(null)
  const [retainBody, setRetainBody] = useState(open)
  // A closing disclosure must be allowed to take the streaming layout floor
  // down with it; otherwise the held floor stays behind as a blank band below
  // the conversation until the stream's grace timer expires.
  useLayoutEffect(() => {
    if (open || !retainBody) return
    return yieldStreamFloorFor(track.current)
  }, [open, retainBody])
  useEffect(() => {
    if (open) {
      setRetainBody(true)
      return
    }
    if (!retainBody) return
    // 只等待本轨道实际发生的高度过渡；无动画、隐藏行和自动吸附直接卸载。
    const transition = bodyTransition && track.current?.getAnimations?.().find(animation =>
      'transitionProperty' in animation && animation.transitionProperty === 'grid-template-rows')
    if (!transition) {
      setRetainBody(false)
      return
    }
    let cancelled = false
    const release = () => { if (!cancelled) setRetainBody(false) }
    void transition.finished.then(release, release)
    return () => { cancelled = true }
  }, [open, bodyTransition, retainBody])

  const toggleFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    onToggle()
  }
  return (
    <div className={css.disclosureRoot} data-open={open || undefined}>
      <div
        className={cx(css.disclosureRow, rowClassName)}
        data-disclosure-row
        data-expandable=""
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={toggleFromKeyboard}
      >
        <span className={cx(css.disclosureLeading, leadingClassName)}>
          {open
            ? <IconChevronDown className={chevronClassName} />
            : (
              <>
                <span className={css.disclosureIconIdle}>{icon}</span>
                <IconChevronDown className={cx(chevronClassName, css.disclosureChevronHover)} />
              </>
            )}
        </span>
        <span className={cx(css.disclosureTitle, titleClassName)}>{title}</span>
        {!open && collapsedContent}
      </div>
      <div
        ref={track}
        className={css.disclosureContent}
        data-disclosure-content
        data-collapsed={open ? undefined : ''}
        data-no-transition={bodyTransition ? undefined : ''}
      >
        {open || (bodyTransition && retainBody) ? children : null}
      </div>
    </div>
  )
}
