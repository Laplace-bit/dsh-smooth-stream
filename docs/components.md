# 流畅体验组件

## 插件页层级

```text
流畅体验组件                    dsh-smooth-stream（分组）
├── 平滑输出                    dsh-smooth-output
│   ├── 原生组件启停
│   └── 输出、跟随、思考和调试设置
├── 平滑光标                    dsh-smooth-cursor
│   ├── 原生组件启停
│   └── 移动时长、平滑闪烁设置
└── 平滑气泡                    dsh-smooth-bubble
    ├── 原生组件启停
    └── 单一气泡发送动画和独立动效偏好
```

使用 DSH 原生 bundle → row 层级，不另造一套列表或在总插件卡片里叠加虚拟开关。总开关管理分组，行开关分别管理组件的 Host 和 Client 生命周期。

## 源码边界

```text
src/index.ts                    空的分组入口
cordis.patch.yml                 分组的三个组件行
locale/                         分组元数据
shared/                         设置通道、安装包元数据和类型
components/
├── smooth-stream/
│   ├── package.json            dsh-smooth-output
│   ├── locale/                 平滑输出元数据
│   ├── src/index.ts            Host 入口
│   ├── src/client/index.ts     Client 入口和输出设置
│   └── lib/                    独立构建产物
├── smooth-cursor/
│   ├── package.json            dsh-smooth-cursor
│   ├── locale/                 平滑光标元数据
│   ├── src/index.ts            Host 配置、独立 RPC
│   ├── src/settings.ts         光标配置协议
│   ├── src/client/index.tsx    Client 生命周期
│   ├── src/client/SettingsPage.tsx
│   └── lib/                    独立构建产物
└── smooth-bubble/
    ├── package.json            dsh-smooth-bubble
    ├── locale/                 平滑气泡元数据
    ├── src/index.ts            Host 配置、独立 RPC
    ├── src/settings.ts         独立动效偏好
    ├── src/client/index.tsx    Client 生命周期和设置页
    ├── src/client/smoothMessageSend.ts
    ├── src/client/sendFlightGeometry.ts
    └── lib/                    独立构建产物
```

组件之间不互相导入实现。气泡组件独占发送动画与轨迹计算，不读取平滑输出的 `enabled`、`motionPreference` 或调试状态。关闭平滑输出时，气泡和光标仍可独立运行。关闭气泡会释放 MutationObserver、发送手势与滚动监听器、采样资源、交接等待定时器、飞行覆盖层及动画，不修改滚动容器的定位。光标组件不依赖输出的 rAF 调度器、调试状态、动画预设或设置控制器。关闭光标会释放监听器、测量镜像、光标 DOM、光标样式和原生光标替换标记；启停输出不应改变这些资源。

Host 和所有插件共享一个 DOM。样式必须由对应的组件包 ID 标记：`data-plugin="dsh-smooth-output"`、`data-plugin="dsh-smooth-cursor"` 或 `data-plugin="dsh-smooth-bubble"`，并设置唯一的 `data-plugin-css`。光标继续尊重 `data-native-caret` 和系统减少动态效果偏好。设置页只使用局部 CSS Modules，不修改主题色。

## 气泡发送效果

每次发送只有一个可见气泡和一个 Animation。发送手势先捕获输入区域的位置，临时消息出现后，同一个不透明视觉层停留在这个起点；临时消息及其时间/操作栏用 visibility 隐藏并保留布局占位。正式消息或 Host 已接收的 pending steering 挂载后，等待实际气泡位置、宽高及滚动位置连续两帧稳定，且 Host 的输入折叠/展开已经完成，再生成完整的 520 ms 曲线。不能把临时 echo 的窄气泡、折叠中间帧或预计会滚到的位置当成终点。

动画起飞后，终点、关键帧和截止时间固定。消息节点替换只接管原生消息的隐藏与恢复；不改剩余曲线、不追加 120 ms 修正段、不延长到 760 ms，也不在 finish 时重新测量并补位。原来的 retarget 几何与飞行中的 IntersectionObserver 测量路径已移除。高度、位置和圆角使用同一进度逐渐收敛，高度不能提前停在最终值后只留下横向拉伸；宽度由同一弧线的左边缘推导，最终一帧准确匹配已确认的原生气泡尺寸。

绘制层挂在 documentElement 下，固定定位并使用严格 containment，不进入会话布局或撑高滚动范围。固定绘制盒只动画 transform 与带圆角的 clip-path，不逐帧动画 width/height。准备阶段文字按输入宽度显示；起飞前按正式气泡宽度排版，飞行中不重新换行，不另做文字横移或透明度动画。结束时在同一任务中恢复原生消息与时间/复制栏并移除视觉层。

准备终点期间，已有聊天记录以暂停在第零帧的位移效果保持原位置。Host 完成折叠、滚动或组件替换后，重新计算整组记录的共同位移；读取位置时扣除自身的暂停位移与滚动补偿，避免重复累加。起飞前把滚动基准改为当前实际 scrollTop，不能保留最初预计的尾部位置。随后继续使用这些 Animation，与气泡共享 startTime、520 ms 时长及缓动。只有准备阶段更新气泡几何，飞行期间普通 DOM 更新不重新测量气泡。

已有工具过程组（包括“已编辑”）、助手正文和时间栏作为一组移动，使用最后一条可见旧消息的共同位移。遍历 display:contents 的 slot 与内层 flow，选择实际绘制的外层组件，最多 64 个；嵌套工具 item 随父组移动，不重复叠加位移。Host 以相同 data-chat-anchor-key/data-chat-flow-key 替换过程组时，把已有关键帧和时间线交给新节点，不重新播放正文。快照按稳定的 data-conversation-scroll 匹配，当前消息的内层 flow 可以替换；外层聊天区域卸载时立即清理。

准备阶段使用可用的 ScrollTimeline 抵消尚未完成的原生滚动，飞行阶段继续保留聊天记录对程序滚动的处理；不写 scrollTop、不更改平滑输出的 controlScroll 或 Host 的折叠规则。原生消息的滚动处理作用于正文与 data-clock="start" 操作栏的最近公共容器，避免正文和底部时间拆开。首次发送的 hero → active 输入框迁移继续使用原生可编辑卡片的平滑位移，不复制输入框。

本地 echo 到正式消息之间最多保留五秒准备等待；消息被移除且 160 ms 内没有替代节点时释放。若消息没有确认或布局始终未稳定，清理暂停视觉层并恢复原生显示，不无限占用动画。准备中的 Host `[data-chat-motion="collapse"]`、`[data-chat-motion="reveal"]` 与 `[data-input-fold]` 才表示布局仍在变化；常驻的空值 `[data-chat-motion]` 只是启用范围，不能据此一直等待。禁用组件、减少动态效果或会话卸载时恢复所有可见性、will-change 并释放观察器与定时器。

后台诊断继续记录 geometryMs 与 keyframeUpdates。一次正常发送只在起飞前提交完整关键帧；这些计数不能当作桌面视觉验证。长记录收纳仍支持 display:contents 包装、保留离屏高度、优先保留最近两轮，不在发送动画中扫描全部历史。

只读桌面诊断使用 Playwright 连接已有窗口时，必须传入 `chromium.connectOverCDP(endpoint, { noDefaults: true })`。默认连接会向当前窗口写入浅色等媒体模拟，导致跟随系统的深色主题在采样期间被切换。不要用 `page.emulateMedia()` 更改用户窗口的主题；清理误写覆盖使用原生 CDP 的 `Emulation.setEmulatedMedia({ media: "", features: [] })`，恢复系统偏好，不改用户主题设置。

发送阶段的性能采样由气泡组件独立负责。在 `smooth-bubble.config` 中设置 `diagnosticsEnabled: true`，从发送手势开始采样，记录首帧等待、气泡创建延迟、动画准备耗时、观察器耗时、目标测量次数、原始帧间隔与长任务时长。每次发送只在结束后上传一次，不包含消息或会话内容，不显示面板。通过 `/smooth-bubble` 通道的 `performance.read` 读取最近 20 次记录，`performance.write` 供 Client 提交；记录仅保存在 Host 内存，热重载后重新开始。此通道沿用设置 RPC 的连接权限，不依赖 Electron 的 Chromium CDP 端口。

发送记录还包含 `gestureMs`（发送手势回调，包括聊天记录快照）、`scrollMs` / `maxScrollMs`（发送期间滚动回调）、`firstCallbackDelayMs`（实际进入首个 rAF 回调的延迟）、`maxCallbackLagMs` 与 `callbackFrameMs`（实际回调时间，不只使用浏览器提供的帧时间戳）。这些指标用于区分插件自身耗时和渲染主线程等待，复用已有采样时钟，不改变动画参数。 `eventDispatchMs` 在发送手势后的首个微任务计时，用于对比本插件回调与整段事件派发耗时；它不等同于单个 Host 函数耗时。runtime 的 `wallpaper` 字段仅记录激活类和两个画布的 ready 状态，不能单独证明壁纸可见或是卡顿根因。 `wallpaperRender` 接收壁纸每秒汇总的回调样本数、总耗时和最大耗时，仅衡量同步执行时间，不包含异步 GPU 执行；`outputWork` 最多保留 12 次超过 8ms 的输出帧任务，分开记录读取、模拟、写入耗时。长帧的 `beforeRenderMs`、`renderMs`、`beforeStyleMs` 划分浏览器渲染阶段，不能代替函数调用栈。

Host 内部也可通过 Cordis 服务 `ctx.get('smoothBubbleDiagnostics').snapshot()` 读取相同快照，避免诊断脚本处理浏览器认证 Cookie。使用已启用的 Host Inspector 时，执行 `node scratch/notify-client-artifact.mjs --performance`；安装后执行 `--reconcile` 通过原生 HMR 队列重新解析运行插件，返回的 `warnings`、`pending` 以及各行 `state` 是 Host 层证据，不能代替真实发送采样或视觉验证。

开启后台诊断后，快照的 runtime 字段还包含有限的 DOM 层级、绘制尺寸与最近 24 条浏览器 Long Animation Frame 记录；不包含聊天文本。浏览器不提供脚本归因时 scripts 可为空，不能凭空补全调用栈。

## 配置与迁移

| 项目 | 平滑输出 | 平滑光标 | 平滑气泡 |
| --- | --- | --- | --- |
| 配置行 ID | `smooth-stream`（保留） | `smooth-cursor` | `smooth-bubble` |
| RPC | `/smooth-stream`（保留） | `/smooth-cursor` | `/smooth-bubble` |
| 原生设置槽 key | `dsh-smooth-stream#smooth-stream` | `dsh-smooth-stream#smooth-cursor` | `dsh-smooth-stream#smooth-bubble` |
| 样式所有者 | `dsh-smooth-output` | `dsh-smooth-cursor` | `dsh-smooth-bubble` |

分组仍使用原来的安装包名称，不需要删除重装为多个顶层插件。子包通过本地依赖随分组分发。DSH 0.2.1-rc.5 在进程内从旧包热迁移时，分组名称可能仍显示技术包名 `dsh-smooth-stream`：组件名称和独立控制正常，新分组文案在之后自然重启时重新读取；不要为更改名称强制重启用户的活跃会话。

迁移旧 profile 时保留现有配置。只将用户 patch 中 `id: smooth-stream` 对应的 `name: dsh-smooth-stream` 改为 `name: dsh-smooth-output`；保留该行全部 `config` 和 `disabled` 状态。不要搜索替换整个 profile，分组名称仍然是 `dsh-smooth-stream`。新光标和气泡行由 bundle patch 提供。

从两个组件迁移为三个组件时，在安装目录同步新增 `dsh-smooth-bubble` 本地依赖及 Host/Client 产物。更新分组包的清单、bundle patch 和 locale，重新解析本地依赖；只复制动画源码或只更新输出包不能完成安装。气泡行若已有用户配置则保留，不覆盖。

首次拆分时，将原 `smooth-stream.config.motionPreference` 复制到新 `smooth-bubble.config.motionPreference`；若未设置则使用 `auto`。原输出行 `disabled: true` 或 `config.enabled: false` 时，气泡行初始设为 `disabled: true`，否则保留开启。完成一次迁移后，两个组件分别管理自己的动效偏好与启停状态。

下面展示原输出偏好为 `force-smooth` 且已开启时新增的用户 patch 行：

```yaml
- id: smooth-bubble
  name: dsh-smooth-bubble
  config:
    motionPreference: force-smooth
  disabled: false
```

平滑输出的诊断采集与面板显示使用两个独立开关。桌面性能排查保持下面的配置；日常聊天不会弹出渲染面板：

```yaml
diagnosticsEnabled: true
debugEnabled: false
```

正式构建包含后台采集，不需要开启渲染面板或使用开发版。流式渲染期间保存最近 4096 个原始帧间隔，保持固定内存上限；这些数据不受渲染保护器 100 ms 时间钳位影响。采集复用已有帧时钟，不额外启动空闲 rAF 循环。后台采集不会启用面板里的调优参数。

展开的长思考按原有行边界保留已冻结文字，每次追加时只对冻结快照之后的新尾部检查双向文字；遇到历史文本修正、宽度变化或方向性不兼容时仍走完整检查和原有重排。此优化保持正文、选取和滚动语义；流式实际帧率仍应结合桌面后台采样判断。

通过开发者工具或 CDP 在聊天渲染器中读取：

```js
window.__DSH_SMOOTH_STREAM_DIAGNOSTICS__.snapshot()
```

快照包含采集状态、面板状态、流式/滚动指标、原始帧记录，以及平均 FPS、P95 帧间隔和最大帧间隔。停止流式输出后仍可读取最近的原始帧记录。关闭面板不停止后台采集；组件卸载时清理诊断入口。

开始菜单和任务栏的 DSH 快捷方式使用 `--remote-debugging-address=127.0.0.1 --remote-debugging-port=9223`。这类启动参数需在完全退出并从快捷方式重新打开 DSH 后生效，不在用户活跃会话中自动重启。

光标默认时长为 80 ms，允许 0–240 ms 的整数；闪烁默认开启。组件启停交给原生行开关，不在设置内保存一个重复的启停状态。修改光标设置只写入 `smooth-cursor`，不更改输出预设。

## 构建与验证

```sh
pnpm typecheck
pnpm test
pnpm build
node scripts/check-lib-fresh.mjs
pnpm check:externals
```

构建产生分组入口和三个独立的 Host/Client 产物。安装本地 file 依赖前先完成构建；不能只复制旧的 `lib/client.js`。pnpm 更新同版本本地依赖可能更新 lockfile 却保留旧分组清单，必须同时核对安装目录的 `package.json`、`cordis.patch.yml`、locale 和三个组件的产物哈希。同步后用 DSH 原生插件管理/HMR 生命周期应用，并确认客户端模块图包含 `dsh-smooth-output`、`dsh-smooth-cursor` 和 `dsh-smooth-bubble`，不能残留旧的单体客户端。若 Host 报告必须重启，应等待用户允许，不强制重启活跃会话。

验证分别记录：源码/类型、自动化测试、构建、profile 同步、真实 DSH 组件图与 UI。针对三个组件分别验证开启、关闭、修改设置和再次开启；检查其余组件、主题、草稿和当前会话是否保持不变。

拆分组件并不保证长对话达到稳定 120 FPS。性能结论必须来自真实生成、发送、输入和 question 场景的原始帧间隔；不能把空闲帧率或构建通过作为达标证明。
