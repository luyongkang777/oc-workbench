import { useEffect, useMemo } from 'react'
import type { CSSProperties } from 'react'
import { useAppContext } from '../appContext'
import { nextThemePref } from './theme'
import AccountPanel from './AccountPanel'
import ChatTabs from './ChatTabs'
import CodeView from './CodeView'
import FileTabs from './FileTabs'
import FileTree from './FileTree'
import DeviceStrip from './DeviceStrip'
import GitPanel from './GitPanel'
import { IconDefs } from './Icon'
import MobileNav from './MobileNav'
import ProviderPanel from './ProviderPanel'
import UsagePanel from './UsagePanel'
import ReviewPanel from './ReviewPanel'
import RulesPanel from './RulesPanel'
import SubagentPanel from './SubagentPanel'
import Terminal from './Terminal'
import TopBar from './TopBar'
import WelcomePane from './WelcomePane'
import TaskAlerts from './TaskAlerts'
import { isRemoteHost } from '../api/auth'
import { currentPlatform } from '../api/platform'
import { coverageText } from '../api/rules'
import { hasWindowControls } from '../api/window'
import { useProviderPanel } from '../hooks/useProviderPanel'
import { useProviderSync } from '../hooks/useProviderSync'
import { getWorkBuddyBilling } from '../api/workbuddy'

/**
 * 主界面的全部布局与 JSX。
 *
 * 从 App.tsx 搬出来的：状态由 App 组装进 Context，这里只负责「把状态画出来」。
 * 变量名与 Context 字段一一对应，所以下面的 JSX 和搬家前完全一样。
 */
export default function AppShell() {
  const c = useAppContext()
  const {
    auth,
    connected,
    reconnecting,
    retryError,
    retryConnect,
    statusOk,
    statusText,
    showRetry,
    themePref,
    theme,
    setThemePref,
    mobile,
    pane,
    setPane,
    sideW,
    chatW,
    scaleHint,
    beginResize,
    beginTerminalResize,
    termOpen,
    setTermOpen,
    termH,
    mainRef,
    projects,
    root,
    applyRoot,
    forgetProject,
    pickFolder,
    fileTabs,
    activeFile,
    file,
    fileRoot,
    openFile,
    selectTab,
    closeTab,
    closeAllTabs,
    isTabDirty,
    hasDirtyTabs,
    handleTabDirty,
    handleEditorSaved,
    handleOpenFailed,
    handlePathRemoved,
    handlePathRenamed,
    useExternalRoot,
    view,
    setView,
    gitOpen,
    setGitOpen,
    accountOpen,
    setAccountOpen,
    subagentMode,
    setSubagentMode,
    activeSessionID,
    setActiveSessionID,
    tabRequest,
    openInTab,
    lights,
    rules,
    rulesOpen,
    setRulesOpen,
    providerOpen,
    setProviderOpen,
    usageOpen,
    setUsageOpen,
    notice,
    treeSeq,
    bumpTree,
    handleTopbarMouseDown,
    remoteBack,
  } = c

  // 打开失败时去哪里找文件：当前工作区之外，还有这些用过的项目根
  const projectRoots = useMemo(() => projects.map((item) => item.path), [projects])

  // 规则按钮的 title：说明哪几级在生效（规则没有开关，不说「开/关」）
  const rulesCoverage = coverageText(rules.status)

  // 第三方 API 接入：状态与动作都在这里，面板只负责画
  const providers = useProviderPanel(providerOpen, root)
  // 账号级同步：登录后把 provider/SK/默认模型存到账号，换电脑登录自动拉下来
  const providerSync = useProviderSync()

  // WorkBuddy 自动签到：每天启动最多问一次；未登录不写标记，下次启动再试。
  useEffect(() => {
    const key = 'oc-workbench:wb-auto-checkin'
    const today = new Date().toISOString().slice(0, 10)
    try {
      if (window.localStorage.getItem(key) === today) return
    } catch {
      return
    }
    const timer = window.setTimeout(() => {
      void getWorkBuddyBilling(true).then((result) => {
        if (!result.ok) return
        try {
          window.localStorage.setItem(key, today)
        } catch {
          /* 存不进去就下次再签，服务端还有 10 分钟节流 */
        }
      })
    }, 3000)
    return () => window.clearTimeout(timer)
  }, [])

  // 平台落到根节点上，样式才敢按平台分支：
  //   * data-platform：字体等纯外观（浏览器里也按当前系统走）；
  //   * data-shell：桌面外壳才有的东西（macOS 窗口左上角要留出原生交通灯的位置，
  //     dev 浏览器里没有交通灯，不能跟着留白）。
  const platform = currentPlatform()
  const desktopShell = hasWindowControls()

  return (
    <div
      className="app"
      data-mobile={mobile ? '1' : undefined}
      data-platform={platform}
      data-shell={desktopShell ? '1' : undefined}
    >
      <IconDefs />
      <TaskAlerts />
      {/* 同账号下在线的电脑：直接顶在最上面，方便来回切（只有一台时自己会隐藏） */}
      <DeviceStrip />
      <TopBar
        onMouseDown={handleTopbarMouseDown}
        projects={projects}
        activeRoot={root}
        runningDirs={lights.dirs}
        connected={connected}
        onSwitchProject={applyRoot}
        onRemoveProject={forgetProject}
        onAddProject={pickFolder}
        themePref={themePref}
        theme={theme}
        onCycleTheme={() => setThemePref((cur) => nextThemePref(cur))}
        rulesOpen={rulesOpen}
        onToggleRules={() => setRulesOpen((v) => !v)}
        rulesTitle={rulesCoverage}
        providerOpen={providerOpen}
        onToggleProvider={() => setProviderOpen((v) => !v)}
        usageOpen={usageOpen}
        onToggleUsage={() => setUsageOpen((v) => !v)}
        accountOpen={accountOpen}
        onToggleAccount={() => setAccountOpen((v) => !v)}
        gitOpen={gitOpen}
        onToggleGit={() => setGitOpen((v) => !v)}
        terminalOpen={termOpen}
        onToggleTerminal={() => setTermOpen((v) => !v)}
        view={view}
        onToggleDiff={() => {
          setView((v) => (v === 'diff' ? 'code' : 'diff'))
          // 手机上审查面板在编辑栏里：不切过去就等于点了没反应
          if (mobile) setPane('editor')
        }}
        statusOk={statusOk}
        statusText={statusText}
        retryError={retryError}
        showRetry={showRetry}
        reconnecting={reconnecting}
        onRetry={() => void retryConnect()}
      />

      {notice ? <div className="app-notice">{notice.text}</div> : null}

      {/* 第三方 API 接入：独立于项目，没选目录时也能配 */}
      <ProviderPanel
        controller={providers}
        sync={providerSync}
        open={providerOpen}
        onClose={() => setProviderOpen(false)}
      />

      {/* 用量面板：读 magpie 的请求日志，独立于项目 */}
      <UsagePanel open={usageOpen} onClose={() => setUsageOpen(false)} />

      {/* 强制规则面板：独立于项目，没选目录时也能编辑全局规则 */}
      <RulesPanel
        controller={rules}
        directory={root}
        open={rulesOpen}
        onClose={() => setRulesOpen(false)}
      />

      {root ? (
        <div
          className="main"
          ref={mainRef}
          data-pane={pane}
          style={{ '--side-w': `${sideW}px`, '--chat-w': `${chatW}px`, '--term-h': `${termH}px` } as CSSProperties}
        >
          <aside className="sidebar">
            <div className="pane-title">
              资源管理器
              <span className="pane-actions">
                <button type="button" className="pane-action" onClick={bumpTree} title="刷新文件树">
                  刷新
                </button>
              </span>
            </div>
            {auth.status === 'ready' ? (
              // 拿到令牌就挂载：文件树走本地直读，不依赖 opencode 连上；
              // 后端断开时只有聊天/审查不可用，文件照样能看。
              <FileTree
                root={root}
                onOpenFile={openFile}
                refreshSeq={treeSeq}
                // 手机上行高放大到 40px，手指点得中（虚拟列表常量必须同步）
                rowHeight={mobile ? 40 : 27}
                // 正在看工作区外的文件时不高亮任何树节点（path 是相对文件自己的 root 的）
                activePath={fileRoot ? null : file}
                isDirty={hasDirtyTabs}
                onPathRemoved={handlePathRemoved}
                onPathRenamed={handlePathRenamed}
              />
            ) : (
              <div className={`pane-notice${retryError ? ' error' : ''}`} role="status">
                {auth.status === 'pending'
                  ? '正在连接本地服务…'
                  : (retryError ?? '等待后端连接…')}
              </div>
            )}
          </aside>

          <div
            className="col-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧栏宽度"
            title="拖动调整宽度，双击复位"
            onPointerDown={beginResize('side')}
          />

          <section className="editor-pane">
            <div className="editor-main">
            {view === 'diff' ? (
              <ReviewPanel root={root} connected={connected} />
            ) : (
              <>
                <FileTabs
                  tabs={fileTabs}
                  activeKey={activeFile}
                  dirtyOf={isTabDirty}
                  onSelect={selectTab}
                  onClose={closeTab}
                  onCloseAll={closeAllTabs}
                />
                <div className="editor-stack">
                  {fileTabs.length === 0 ? (
                    <div className="editor-empty">
                      <div className="editor-empty-icon">⌘</div>
                      <div>{mobile ? '从底部「文件」里选一个查看' : '选择左侧文件查看'}</div>
                    </div>
                  ) : null}
                  {fileTabs.map((tab) => (
                    <div
                      key={tab.key}
                      className="editor-slot"
                      // 非激活标签只藏起来、不卸载：滚动位置、编辑草稿、预览状态全部保留。
                      style={tab.key === activeFile ? undefined : { display: 'none' }}
                    >
                      <CodeView
                        // 外部文件用它自己的目录当 root，读写/搜索都落在同一个工作目录下
                        root={tab.root ?? root}
                        path={tab.path}
                        openSeq={tab.seq}
                        openLine={tab.line}
                        onOpenFile={openFile}
                        onDirtyChange={(dirty) => handleTabDirty(tab.key, dirty)}
                        onSaved={handleEditorSaved}
                        autoEditSeq={tab.editSeq}
                        externalRoot={tab.root}
                        onUseExternalRoot={useExternalRoot}
                        onOpenFailed={handleOpenFailed}
                        locateProjects={projectRoots}
                        onClose={() => closeTab(tab.key)}
                      />
                    </div>
                  ))}
                </div>
              </>
            )}
            </div>

            {termOpen ? (
              <>
                <div
                  className="row-resizer"
                  role="separator"
                  aria-orientation="horizontal"
                  aria-label="调整终端高度"
                  title="拖动调整高度，双击复位"
                  onPointerDown={beginTerminalResize}
                />
                <Terminal
                  key={root}
                  root={root}
                  connected={connected}
                  sessionID={activeSessionID ?? undefined}
                  onClose={() => setTermOpen(false)}
                />
              </>
            ) : null}
          </section>

          <div
            className="col-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整聊天面板宽度"
            title="拖动调整宽度，双击复位"
            onPointerDown={beginResize('chat')}
          />

          <aside
            className="chat-pane"
            data-chat-tier={mobile ? 3 : chatW <= 410 ? 3 : chatW <= 460 ? 2 : chatW <= 520 ? 1 : 0}
          >
            <ChatTabs
              key={root}
              root={root}
              connected={connected}
              onOpenFile={openFile}
              lights={lights.status}
              request={tabRequest}
              onActiveSession={setActiveSessionID}
            />
          </aside>

          <SubagentPanel
            sessionID={activeSessionID ?? undefined}
            connected={connected}
            mode={subagentMode}
            onToggle={(next) => setSubagentMode(next)}
            onOpen={openInTab}
          />
        </div>
      ) : (
        <WelcomePane
          projects={projects}
          connected={connected}
          reason={retryError ?? (auth.status === 'failed' ? auth.error : null)}
          onPick={pickFolder}
          onOpen={(path) => applyRoot(path)}
          onRemove={forgetProject}
        />
      )}

      {root ? (
        <GitPanel root={root} open={gitOpen} onClose={() => setGitOpen(false)} onOpenFile={openFile} />
      ) : null}

      {mobile && root ? <MobileNav pane={pane} setPane={setPane} /> : null}

      <AccountPanel
        open={accountOpen}
        onClose={() => setAccountOpen(false)}
        onOpenDevice={(url) => {
          setAccountOpen(false)
          // 顶层导航（不是 iframe）：这样远程页面的 origin 就是网关，账号 cookie 同站生效。
          // back 只传能回去的东西：远程页面里的 127.0.0.1 是手机自己，回网关门户才对。
          const back = encodeURIComponent(
            isRemoteHost() ? '/' : window.location.pathname + window.location.hash,
          )
          window.location.href = `${url}${url.includes('?') ? '&' : '?'}back=${back}`
        }}
      />

      {remoteBack ? (
        <button type="button" className="remote-back" onClick={() => (window.location.href = remoteBack)}>
          ← 返回本机
        </button>
      ) : null}

      {/* 缩放比例：只在 Ctrl+滚轮时短暂出现，平时不占位也不吃鼠标 */}
      <div className={`zoom-hint${scaleHint ? ' show' : ''}`} aria-live="polite">
        {scaleHint ?? ''}
      </div>
    </div>
  )
}
