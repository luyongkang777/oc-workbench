import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isMobileViewport } from '../hooks/useMobileLayout'
import type { SessionLike } from './sessionLight'
import ChatHeader from './ChatHeader'
import ChatInput from './ChatInput'
import CompactLog from './CompactLogPanel'
import MessageList from './MessageList'
import QuestionForm from './QuestionForm'
import { copyText } from './clipboard'
import { recallSessionAgent, rememberSessionAgent, resolveSessionAgent } from './agentMemory'
import {
  appendCompactRecord,
  clearCompactLog,
  loadCompactLog,
  type CompactRecord,
} from './compactLog'
import {
  BUILTIN_COMMANDS,
  findCommand,
  mergeCommands,
  parseSlash,
} from './chatCommands'
import { applyStreamEvent } from './streamPatch'
import { computeContextUsage, formatTokens } from './contextUsage'
import { computeSessionStats } from './sessionStats'
import SessionStatsBar from './SessionStatsBar'
import type { StreamEvent } from '../api/chat'
import { useChatEvents } from '../hooks/useChatEvents'
import { useChatAutoRetry } from '../hooks/useChatAutoRetry'
import { newMessageID, sendPromptWithRetry } from '../api/chatRetry'
import {
  DEFAULT_RETRY_ATTEMPTS,
  isRetryableError,
  retryDelay,
  retryNoticeText,
  shouldGiveUp,
} from './retryPolicy'
import { useChatForms } from '../hooks/useChatForms'
import { useChatModels } from '../hooks/useChatModels'
import { usePurge } from '../hooks/usePurge'
import { useChatRunning } from '../hooks/useChatRunning'
import { useMcpServers } from '../hooks/useMcpServers'
import {
  filesToAttachments,
  messageFilesToAttachments,
  planAttachments,
  releaseAttachment,
  MAX_RAW_BYTES,
  type ChatAttachment,
} from './attachments'
import {
  draftSignature,
  draftKeyOf,
  filesSignature,
  fromStored,
  isBlankDraftKey,
  isDirtyDraft,
  toStored,
  DRAFT_SAVE_DELAY_MS,
} from './draftState'
import { clearDraft, loadDraft, saveDraft, type StoredDraft } from '../api/draft'
import { pageVisible } from '../api/visibility'
import {
  backgroundSession,
  cancelForm,
  clearRevert,
  commitRevert,
  compactSession,
  createSession,
  firstUserText,
  forkSession,
  getSession,
  interruptSession,
  isSessionBusy,
  isWorkbenchSession,
  isWorkbenchTerminal,
  LEGACY_PLACEHOLDER_TITLE,
  listAgents,
  listCommands,
  listMessagePage,
  listMessages,
  listSessions,
  mergeMessages,
  POLL_PAGES,
  renameSession,
  replyForm,
  runSessionCommand,
  stageRevert,
  switchAgent,
  titleFromText,
  type AgentInfo,
  type ChatMessage,
  type CommandInfo,
  type FormInfo,
  type MessageFile,
  type ModelInfo,
  type PromptFile,
  type SessionInfo,
  type SessionRevert,
} from '../api/chat'
import { joinRevertedDraft, lastUserBoundary, revertNoticeText, sliceAtRevert } from './revert'
import RevertPanel from './RevertPanel'
import ManagePanel, { type ManageKind } from './ManagePanel'
import { mergeSessionList } from './sessionList'
import { findMentions } from '../api/localfs'

type Props = {
  root: string
  /**
   * 这一格标签的 id。
   * 只用于草稿键：会话还没建起来时，几个空标签需要一个互不相同的后缀，
   * 否则同一个项目里的两个空标签会共用一份草稿，互相把字盖掉。
   */
  tabID?: string
  connected: boolean
  /** 聊天里点文件路径时，用中间栏打开（line 是 1 基行号） */
  onOpenFile: (path: string, line?: number) => void
  /** 一进来就打开这条会话：标签栏靠它带着指定会话启动 */
  initialSessionID?: string
  /**
   * 没有 initialSessionID 时要不要自动挑一条最近的会话。
   * 默认要（首次进入工作台得有内容）；标签栏里「+ 新标签」那种空槽位传 false，
   * 否则会自动绑到最近那条会话，和已有的标签指向同一个。
   */
  autoPickSession?: boolean
  /** 会话 id → 最新 busy/idle 快照，用来点亮列表和标题上的状态灯 */
  lights?: Map<string, SessionLike>
  /** 把某条会话开进标签栏；不传就不显示「开成标签」入口 */
  onOpenInPanel?: (id: string) => void
  /** 已经开在标签里的会话 id：列表里标灰、按钮禁用 */
  panelIDs?: Set<string>
  /** 当前会话变了（含自动建会话）：主界面靠它知道该列谁的子智能体 */
  onSessionChange?: (sessionID: string | null) => void
  /** 当前会话的信息（哪怕它不在本目录顶层列表里）：标签栏靠它显示标题和灯 */
  onSessionInfo?: (session: SessionInfo) => void
  /**
   * 当前会话是否在生成：子会话不在轮询列表里，标签灯靠这个兜底。
   * `null` = 不知道（Chat 即将卸载，比如用户切到别的标签）——标签据此显示灰灯，
   * 而不是继续亮着上一次的黄灯。
   */
  onSessionRunning?: (sessionID: string, running: boolean | null) => void
}

/**
 * 聊天区的状态提示条。
 *
 * 压缩上下文要跑几十秒到几分钟、还会把整段历史重写掉，这两个事实
 * 以前完全没出现在界面上：点了按钮只看到浮层里三个点，压缩完了
 * 聊天内容突然变了也没人告诉你。所以压缩的开始、结果、失败都走这条提示。
 */
type ChatNotice = {
  tone: 'info' | 'ok' | 'fail'
  text: string
  detail?: string
  /** 提示条上的操作按钮（回撤后的「取消回撤」用它） */
  action?: { label: string; onClick: () => void }
}

/**
 * 一轮对话失败后最多重试几次。
 *
 * 3~8 是硬边界（见 retryPolicy）：低于 3 扛不住一次网络抖动，
 * 高于 8 用户等不下去、而且多半不是抖动而是真的坏了。
 */
const RETRY_ATTEMPTS = DEFAULT_RETRY_ATTEMPTS

/** 首次进入会话先拉几页（每页 200 条），剩下的往上滚时续拉。 */
const INITIAL_MESSAGE_PAGES = 5
/** 手机单页条数：一条消息平均十几 KB，200 条在移动网络要 4~8 秒。 */
const MOBILE_MESSAGE_LIMIT = 40
/** 手机首屏只拉一页，往上滚再续拉。 */
const MOBILE_INITIAL_PAGES = 1

/**
 * 标题是服务端在第一条消息之后才生成的（实测十几到二十几秒）。
 * 刚建的会话先显示「新会话」，这段时间里隔几秒问一次，拿到就换上。
 */
const TITLE_POLL_INTERVAL = 5_000
const TITLE_POLL_TRIES = 18
/** 一次加载最多给几条历史会话补名字：每个都要翻消息，别在首屏一次开一堆请求。 */
const TITLE_BACKFILL_LIMIT = 6

/**
 * 历史列表一次取多少条。
 *
 * 以前是 20：项目聊久一点，历史面板就只剩最上面十几条，用户看到的是
 * 「历史记录不全」。现在给到 200：listSessions 会按 cursor 翻页收集
 * （一页 max(limit,50) 条、最多 12 页），够覆盖一个项目的全部历史。
 *
 * 为什么是 200 而不是 120：实测这个项目有 123 条会话，120 会把最老的 3 条
 * 直接切掉（用户翻到月底就发现少了几条）。代价是首屏多翻两次页（约 5 页
 * 扫完 772 条全局会话），只发生一次，可以接受。
 *
 * 轮询另有 SESSION_POLL_LIMIT：它每 30 秒跑一次，不能跟着这个值变大。
 */
const SESSION_LIST_LIMIT = 200
/** 轮询只取这么多：新会话和改过的标题都在最前面，更早的靠首屏那份 + 合并保住。 */
const SESSION_POLL_LIMIT = 60

export default function Chat({
  root,
  tabID,
  connected,
  onOpenFile,
  initialSessionID,
  autoPickSession = true,
  lights,
  onOpenInPanel,
  panelIDs,
  onSessionChange,
  onSessionInfo,
  onSessionRunning,
}: Props) {
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [currentID, setCurrentID] = useState<string | null>(initialSessionID ?? null)
  /**
   * 子会话（子智能体）不在顶层会话列表里，按 id 补查到的信息放这里。
   * 顶部标题和标签栏都靠它，否则点进子智能体会显示成「会话 / 新会话」。
   */
  const [extraSession, setExtraSession] = useState<SessionInfo | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  // 历史列表默认列全部会话（终端会话除外）：用户说的「历史记录不全」，
  // 一半原因是这里以前默认只留工作台自己建的会话，CLI/TUI 里聊的全被藏起来了。
  // 想只看本工作台的，可以在列表底部收窄。
  const [showAllSessions, setShowAllSessions] = useState(true)
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  const [agents, setAgents] = useState<AgentInfo[]>([])
  // 路由配置生成/删除后 +1，触发 agent 列表重新拉取
  const [agentsVersion, setAgentsVersion] = useState(0)
  // 当前会话的 agent（界面叫「模式」）。空串表示跟着服务端默认走，显示时回退到第一个。
  const [agent, setAgent] = useState('')
  const [serverCommands, setServerCommands] = useState<CommandInfo[]>([])
  // 历史分页：还有更早的没拉 / 正在拉 / 压缩中
  const [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [compacting, setCompacting] = useState(false)
  // 聊天区顶部的状态提示（压缩开始/完成/失败）。压缩结束后保留，直到用户关掉或发下一条消息。
  const [notice, setNotice] = useState<ChatNotice | null>(null)
  // 本会话历次压缩（本地留存）：压缩重写历史后，这是唯一能回看「压过几次」的东西
  const [compactLog, setCompactLog] = useState<CompactRecord[]>([])
  /**
   * 当前会话暂存的回撤边界（服务端 session.revert）。
   *
   * stage 只做标记、消息还在库里，所以这里一旦有值，渲染时要从 messageID 处截断，
   * 否则点了「回撤」界面上看不出任何变化。清空（clear）就恢复全部消息。
   */
  const [revert, setRevert] = useState<SessionRevert | null>(null)

  const currentRef = useRef<string | null>(null)
  /**
   * 最新消息列表的快照。
   *
   * 「回到上一版」要按最近一条提问定位边界，但它可能在键盘快捷键或异步回调里
   * 被调用；那些地方读 state 会拿到闭包里的旧值，必须走 ref。
   */
  const messagesRef = useRef<ChatMessage[]>([])
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const attachmentsRef = useRef<ChatAttachment[]>([])
  /** 「修改记录」面板是否展开 */
  const [historyOpen, setHistoryOpen] = useState(false)
  /** /mcps、/skills 的展示面板 */
  const [manage, setManage] = useState<ManageKind | null>(null)
  const olderCursorRef = useRef<string | undefined>(undefined)
  /** 会话列表的最新快照：定时器里读它，避免闭包拿到旧 state */
  const sessionsRef = useRef<SessionInfo[]>([])
  attachmentsRef.current = attachments
  currentRef.current = currentID
  sessionsRef.current = sessions
  messagesRef.current = messages
  // 上报当前会话：主界面的子智能体面板靠它知道该列谁的子孙。
  // 回调每次渲染都可能是新函数，不进依赖，只在会话 id 变化时通知。
  useEffect(() => {
    onSessionChange?.(currentID)
  }, [currentID])

  // 是否「贴着底部」。用户往上翻看历史后，任何一次刷新（会话重拉、流式追加）
  // 都不能把他拽回底部；只有本来就贴底时才跟随新内容。
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  /**
   * 草稿存取：按「项目 + 会话」各存一份，切换标签/项目、重开工作台都能拿回来。
   *
   * 以前这里是「切会话就丢掉待发送附件」，文字也从来没落过盘：切一下标签回来，
   * 打了半天的字和截图全没了。现在切走前先把旧内容存下来，切回来再恢复。
   *
   * 两个坑必须防：
   *   1. 恢复是异步的（要读盘）。用户切过来就开始打字时，晚到的空草稿不能把他
   *      刚打的字冲掉 —— 用 userTouched 挡住。
   *   2. 快速连切几个标签时先发出的 load 可能后回来 —— 用 generation 号挡。
   */
  const draftKey = draftKeyOf(root, currentID, tabID)
  const prevKeyRef = useRef<string | null>(null)
  /** 已经恢复完成的键：只有它等于当前键时，才允许把输入框内容回写到盘上。 */
  const loadedKeyRef = useRef('')
  const userTouchedRef = useRef(false)
  const restoreGenRef = useRef(0)
  const saveSigRef = useRef('')
  /** 上一次写盘时的附件指纹：用它判断「这次要不要连图片一起发」。 */
  const filesSigRef = useRef('')
  const saveTimerRef = useRef<number | null>(null)
  const pendingSaveRef = useRef<{ key: string; draft: StoredDraft; keepFiles: boolean } | null>(null)
  /**
   * 刚建出来的会话键：那一次恢复要直接跳过。
   *
   * ensureSession 会把空标签的草稿搬到新会话键上，紧接着 setCurrentID 触发下面的
   * 恢复 effect——读到的正是刚准备发出去的文字，会在输入框里闪回来。标记一下，
   * 让那次恢复保持现状，交给发送成功后的 setDraft('') 收尾。
   */
  const skipRestoreRef = useRef('')
  const draftRef = useRef(draft)
  draftRef.current = draft

  /** 把排队的写入立刻落地（切会话、卸载、关窗口前都要来一次）。 */
  const flushDraft = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const pending = pendingSaveRef.current
    pendingSaveRef.current = null
    if (!pending) return
    void saveDraft(pending.key, pending.draft, { keepFiles: pending.keepFiles })
  }, [])

  /**
   * 消息已经发出去了：把这条会话的草稿删掉。
   *
   * 必须连排队中的那次写入一起取消 —— 否则「清空」刚落地，200ms 前排队的
   * 旧内容又写回去，下次切回来输入框里又冒出刚发过的文字。
   */
  const dropDraft = useCallback(
    (key: string) => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      pendingSaveRef.current = null
      saveSigRef.current = ''
      void clearDraft(key)
    },
    [],
  )

  /**
   * 消息发出去了，输入框已经清空：把这条草稿从盘上删掉，同时做好善后。
   *
   * 必须让「在途的恢复」失效：建会话会让 draftKey 变，那次恢复还在路上，
   * 回来时会把刚发出去的文字又塞回输入框。bump 一下 generation 就把它作废；
   * 同时把当前键标成「已恢复」，否则后续打字不会再触发保存。
   */
  const markDraftCleared = useCallback(
    (key: string) => {
      dropDraft(key)
      restoreGenRef.current += 1
      loadedKeyRef.current = key
      saveSigRef.current = draftSignature('', [])
      filesSigRef.current = filesSignature([])
    },
    [dropDraft],
  )

  useEffect(() => {
    const key = draftKey
    const prevKey = prevKeyRef.current
    prevKeyRef.current = key
    const generation = ++restoreGenRef.current
    // 先把排队中的那次写入落地（它自带旧键）：紧接着的恢复要读内存，
    // 不落地就会读到盘上的旧内容——来回快速切会话时肉眼可见地回退。
    flushDraft()
    loadedKeyRef.current = ''
    userTouchedRef.current = false
    let alive = true
    void (async () => {
      const stored = await loadDraft(key)
      if (!alive || generation !== restoreGenRef.current) return

      // 刚搬过草稿的新会话键：内容已经在输入框里等着发送，别再读回来覆盖。
      if (key === skipRestoreRef.current) {
        skipRestoreRef.current = ''
        const files = toStored(attachmentsRef.current)
        loadedKeyRef.current = key
        saveSigRef.current = draftSignature(draftRef.current, files)
        filesSigRef.current = filesSignature(files)
        return
      }
      // 会话是刚建出来的（标签占位键 → 真会话键）：把正在编辑的内容带过去。
      // 这时发消息的结果还没回来，清空等于把用户没发出去的字吞掉。
      // 只有「空标签 → 真会话」这一种切换才搬草稿；会话 A → 会话 B 必须各归各的，
      // 否则 A 里打的字会被塞到 B 里（这是把条件写成「前缀相同」时踩到的坑）。
      const fromBlankTab =
        prevKey !== null && prevKey !== key && isBlankDraftKey(prevKey) && !isBlankDraftKey(key)
      const carried = toStored(attachmentsRef.current)
      if (!stored && fromBlankTab && isDirtyDraft(draftRef.current, carried)) {
        loadedKeyRef.current = key
        saveSigRef.current = draftSignature(draftRef.current, carried)
        filesSigRef.current = filesSignature(carried)
        await saveDraft(key, { text: draftRef.current, files: carried })
        return
      }

      // 用户在恢复回来之前已经动手输入了：保留他的内容，并让他这次的输入
      // 成为这份草稿（盘上旧的那份让位）。不清 loadedKey，否则之后打字都不再保存。
      if (userTouchedRef.current) {
        loadedKeyRef.current = key
        saveSigRef.current = ''
        pendingSaveRef.current = {
          key,
          draft: { text: draftRef.current, files: toStored(attachmentsRef.current) },
          keepFiles: false,
        }
        flushDraft()
        return
      }
      setDraft(stored?.text ?? '')
      const restoredFiles = stored?.files ?? []
      // 释放旧附件放在 updater 外：StrictMode 会把 updater 跑两遍，副作用不能进去。
      attachmentsRef.current.forEach(releaseAttachment)
      const idBase = Date.now()
      setAttachments(
        stored ? fromStored(stored.files, (index) => `att-restore-${idBase}-${index}`) : [],
      )
      loadedKeyRef.current = key
      saveSigRef.current = draftSignature(stored?.text ?? '', restoredFiles)
      filesSigRef.current = filesSignature(restoredFiles)
    })()
    return () => {
      alive = false
    }
  }, [draftKey, root])

  // 输入框变了就排队写盘：200ms 合并一次，别每敲一个键都发一个请求。
  // 附件没变时只发文字（keepFiles）：截图 base64 有几 MB，打字时重传太浪费。
  useEffect(() => {
    if (loadedKeyRef.current !== draftKey) return
    const files = toStored(attachments)
    const signature = draftSignature(draft, files)
    if (signature === saveSigRef.current) return
    const filesChanged = filesSigRef.current !== filesSignature(files)
    saveSigRef.current = signature
    filesSigRef.current = filesSignature(files)
    userTouchedRef.current = true
    pendingSaveRef.current = { key: draftKey, draft: { text: draft, files }, keepFiles: !filesChanged }
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      flushDraft()
    }, DRAFT_SAVE_DELAY_MS)
  }, [draft, attachments, draftKey, flushDraft])

  // 关窗口 / 切标签（Chat 卸载）时把还在队列里的那次写入落地
  useEffect(() => () => flushDraft(), [flushDraft])

  // 页面被隐藏（最小化、切到别的应用）时也落一次：窗口被直接关掉时
  // 卸载回调不一定来得及跑，visibilitychange 是最后一道保险。
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushDraft()
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('beforeunload', flushDraft)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('beforeunload', flushDraft)
    }
  }, [flushDraft])

  const modelsApi = useChatModels(root, connected)
  const purgeApi = usePurge(connected)
  const runningApi = useChatRunning(connected, currentID)
  const mcpApi = useMcpServers(root, connected)
  const formsApi = useChatForms(connected, currentID)
  const reloadForms = formsApi.reload

  // 斜杠命令菜单：agent 列表 + 当前目录的服务端命令（/goal、/swarm…）
  useEffect(() => {
    if (!connected) return
    let alive = true
    void listAgents(root)
      .then((list) => {
        if (alive) setAgents(list)
      })
      .catch(() => {})
    void listCommands(root)
      .then((list) => {
        if (alive) setServerCommands(list)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [connected, root, agentsVersion])

  const commands = useMemo(
    () => mergeCommands(BUILTIN_COMMANDS, serverCommands),
    [serverCommands],
  )

  /**
   * 流式事件队列：一帧合并一次 setMessages。
   *
   * 模型的 delta 频率远高于屏幕刷新率，逐条 setState 等于把同样的渲染
   * 重复做几十遍 —— 这是流式时主线程被占满、滚动掉帧的主要来源。
   *
   * 必须定义在 reloadMessages 之前：全量对账前先把队列落地，否则服务端
   * 快照会先覆盖、随后积压的 delta 又追加一遍，文字就重复了。
   */
  const streamQueue = useRef<StreamEvent[]>([])
  const streamFrame = useRef<number | null>(null)

  const flushStream = useCallback(() => {
    streamFrame.current = null
    const batch = streamQueue.current
    if (batch.length === 0) return
    streamQueue.current = []
    setMessages((prev) => {
      let next = prev
      for (const event of batch) next = applyStreamEvent(next, event)
      return next
    })
  }, [])

  /**
   * 增量刷新：只拉最新一页，和本地已有历史合并。
   *
   * 事件流里每个非增量事件都会触发一次刷新。这里如果整包覆盖，
   * 长会话的历史会被服务端默认的「最新 50 条」顶掉——这正是
   * 「聊多了之前的记录就没了」的直接原因。
   */
  const reloadMessages = useCallback(async (sessionID: string) => {
    try {
      // 手机上每轮对话都会走这里刷新：200 条要传 3.2MB，
      // 只合并最新 40 条就够（历史已在本地）。
      const page = await listMessagePage(
        sessionID,
        undefined,
        isMobileViewport() ? MOBILE_MESSAGE_LIMIT : undefined,
      )
      if (currentRef.current !== sessionID) return
      setMessages((prev) => mergeMessages(prev, page.messages))
      // 游标只记一次：用户已经翻到的位置不能被后续刷新覆盖
      if (!olderCursorRef.current && page.next) {
        olderCursorRef.current = page.next
        setHasOlder(true)
      }
    } catch (err) {
      if (currentRef.current === sessionID) setError((err as Error).message)
    }
  }, [])

  /**
   * 切会话（或首次进入）：先拉最近几页，剩下的留给往上滚时续拉。
   *
   * 单次请求只给 50 条，不翻页就只能看到最近一小段；但一次全拉又会让
   * 超大会话卡住首屏，所以这里先取 5 页（1000 条），到底了就没有「更早」。
   */
  const loadSession = useCallback(async (sessionID: string): Promise<ChatMessage[] | null> => {
    olderCursorRef.current = undefined
    try {
      const mobile = isMobileViewport()
      const { messages: all, hasMore, next } = await listMessages(
        sessionID,
        mobile ? MOBILE_INITIAL_PAGES : INITIAL_MESSAGE_PAGES,
        mobile ? MOBILE_MESSAGE_LIMIT : undefined,
      )
      // 会话已经切走了：不要用旧会话的消息覆盖界面，但要如实告诉调用方没拿到
      if (currentRef.current !== sessionID) return null
      setMessages(all)
      olderCursorRef.current = next
      setHasOlder(hasMore)
      return all
    } catch (err) {
      if (currentRef.current === sessionID) setError((err as Error).message)
      return null
    }
  }, [])

  // 消息和表单一起刷新：form.created 事件也会推过来。
  // 必须返回 Promise，useChatEvents 的串行闸要等它真的拉完才放行下一次。
  const refreshSession = useCallback(
    async (sessionID: string) => {
      // 先把攒在帧里的 delta 落地，全量对账再基于最新本地内容合并
      flushStream()
      await Promise.all([reloadMessages(sessionID), reloadForms(sessionID)])
    },
    [flushStream, reloadMessages, reloadForms],
  )

  /** 把新标题写回列表：顶部标题和下拉都从这份 state 读。 */
  const applyTitle = useCallback((sessionID: string, title: string) => {
    setSessions((prev) =>
      prev.map((item) => (item.id === sessionID && item.title !== title ? { ...item, title } : item)),
    )
  }, [])

  /**
   * 兜底起名：服务端迟迟不给标题时（首条消息报错、起名任务失败），
   * 用首条用户消息压一行写回服务端。返回算出来的标题，空 = 没有可用消息。
   */
  const deriveTitle = useCallback(async (sessionID: string): Promise<string> => {
    const title = titleFromText(await firstUserText(sessionID))
    if (!title) return ''
    await renameSession(sessionID, title)
    return title
  }, [])

  const titleTimers = useRef(new Map<string, number>())

  /**
   * 等标题。会话刚建时没有标题，服务端在第一条消息之后才生成摘要标题；
   * 前端拿不到推送，只能隔几秒问一次会话本身。拿到就换上，问不到就走兜底。
   */
  const watchTitle = useCallback(
    (sessionID: string) => {
      if (titleTimers.current.has(sessionID)) return
      let tries = 0
      let timer = 0
      const finish = () => {
        window.clearInterval(timer)
        titleTimers.current.delete(sessionID)
      }
      const tick = async () => {
        tries += 1
        try {
          const session = await getSession(sessionID)
          const title = session.title?.trim()
          if (title) {
            applyTitle(sessionID, title)
            finish()
            return
          }
        } catch {
          // 单次请求失败不算结束：下一拍再问
        }
        if (tries >= TITLE_POLL_TRIES) {
          finish()
          void deriveTitle(sessionID)
            .then((title) => {
              if (title) applyTitle(sessionID, title)
            })
            .catch(() => {})
        }
      }
      timer = window.setInterval(() => {
        if (pageVisible()) void tick()
      }, TITLE_POLL_INTERVAL)
      titleTimers.current.set(sessionID, timer)
    },
    [applyTitle, deriveTitle],
  )

  // 卸载时把还在等的定时器清掉，别让它们在页面关掉后继续跑
  useEffect(
    () => () => {
      titleTimers.current.forEach((timer) => window.clearInterval(timer))
      titleTimers.current.clear()
    },
    [],
  )

  /**
   * 历史会话补名字。老版本建会话时把「工作台会话」写死成标题，
   * 服务端因此不会自动取名。这里只认工作台自己建的、标题仍是占位符的会话，
   * 用首条用户消息压一行写回；点了 + 新会话却没发言的保持原样。
   */
  const backfillTitles = useCallback(
    async (list: SessionInfo[]) => {
      const targets = list
        .filter(
          (item) => isWorkbenchSession(item) && item.title?.trim() === LEGACY_PLACEHOLDER_TITLE,
        )
        .slice(0, TITLE_BACKFILL_LIMIT)
      const renamed: Record<string, string> = {}
      for (const session of targets) {
        try {
          const title = await deriveTitle(session.id)
          if (title) renamed[session.id] = title
        } catch {
          // 补名字是锦上添花：单个失败不影响列表
        }
      }
      // 一次提交：会话列表一变就会重拉当前会话的历史，逐条提交等于重拉好几遍
      if (Object.keys(renamed).length === 0) return
      setSessions((prev) =>
        prev.map((item) => (renamed[item.id] ? { ...item, title: renamed[item.id] } : item)),
      )
    },
    [deriveTitle],
  )

  /**
   * 流式增量：文本事件直接改本地那条消息，不重新拉整包。
   * 大会话一次全量 6MB+，原来每个 delta 都拉一遍，越聊越卡。
   */
  const applyStream = useCallback(
    (event: StreamEvent) => {
      streamQueue.current.push(event)
      if (streamFrame.current !== null) return
      streamFrame.current = window.requestAnimationFrame(flushStream)
    },
    [flushStream],
  )

  // 卸载时丢掉还没落地的积压，别在页面已经切走后还写一次 state
  useEffect(
    () => () => {
      if (streamFrame.current !== null) window.cancelAnimationFrame(streamFrame.current)
      streamFrame.current = null
      streamQueue.current = []
    },
    [],
  )

  // 连上（或 root 变化触发重挂载）时拉本目录的会话列表。
  // 不用 booted 守卫：StrictMode 会把 effect 跑两遍，守卫会让第二遍直接跳过、
  // 而第一遍的结果又被 alive 丢弃，导致列表永远为空。
  //
  // initialSessionID 有值 = 这是并排面板：只补自己那条会话的名字。
  // 几列同时开时一起跑补名字会对同一条会话发好几遍改名请求。
  useEffect(() => {
    if (!connected) return
    let alive = true
    ;(async () => {
      try {
        const list = await listSessions(SESSION_LIST_LIMIT, root)
        if (!alive) return
        setSessions(list)
        // 重连后列表刷新时保留用户正在看的会话，别强行跳到最新一条。
        // 优先落到工作台自己建的会话上：同目录里 CLI/审核脚本建的会话不该抢默认视图。
        setCurrentID((prev) => {
          if (prev && list.some((s) => s.id === prev)) return prev
          // 标签栏的「+ 新标签」是一个空槽位：不要自动挑一条最近的会话塞进去，
          // 否则会和已有标签指向同一条，看着像两个标签是同一份历史
          if (!autoPickSession) return prev
          const own = list.find(isWorkbenchSession)
          // 回退时也要跳过终端会话：否则 current 会落到「工作台终端」上，
          // 它既不该出现在下拉里，也不该接收聊天消息。
          return own?.id ?? list.find((item) => !isWorkbenchTerminal(item))?.id ?? null
        })
        // 老数据补名字：标题还是占位符的那些，用首条消息改写（后台跑，不挡列表）
        void backfillTitles(initialSessionID ? list.filter((s) => s.id === initialSessionID) : list)
      } catch (err) {
        if (alive) setError((err as Error).message)
      }
    })()
    return () => {
      alive = false
    }
  }, [connected, root, backfillTitles, initialSessionID, autoPickSession])

  // 会话切换：拉一次历史。
  //
  // 只认 currentID 和 connected：会话列表会随轮询不断换引用（灯要跟着亮），
  // 把它放进依赖会让历史每 1.5 秒重拉一遍。但断线期间漏掉的消息必须在
  // 重连后补回来，所以 connected 变 true 时也重拉一次。
  const syncSessionModel = modelsApi.syncSession
  useEffect(() => {
    if (!currentID) {
      setMessages([])
      return
    }
    if (!connected) return
    void loadSession(currentID)
  }, [currentID, connected, loadSession])

  // 会话元数据变化（换了模型/改了标题）时同步显示，但不重拉历史
  const currentSession = sessions.find((item) => item.id === currentID)
  useEffect(() => {
    syncSessionModel(currentSession)
  }, [currentSession, syncSessionModel])

  /**
   * 子会话（子智能体）不在顶层列表里：按 id 补查一次，供标题/标签用。
   * 查不到就把上一次的丢掉，别让标题粘在别的会话上。
   */
  useEffect(() => {
    if (!connected || !currentID) {
      setExtraSession(null)
      return
    }
    if (sessions.some((item) => item.id === currentID)) {
      setExtraSession(null)
      return
    }
    let alive = true
    void getSession(currentID)
      .then((session) => {
        if (alive) setExtraSession(session)
      })
      .catch(() => {
        if (alive) setExtraSession(null)
      })
    return () => {
      alive = false
    }
  }, [connected, currentID, sessions])

  /**
   * 只刷新会话列表（不切换当前会话）。
   *
   * 手机端 / CLI 在别的会话里发消息时，事件回调会调它 —— 以前这类事件被
   * 直接丢弃，电脑上的列表会一直停在打开时的那份快照上。
   *
   * 刷新只翻最新两页（POLL_PAGES）、只取 60 条（SESSION_POLL_LIMIT）而不是重拉 200 条：
   * 新会话只会出现在最前面，为凑够 200 条去翻满 12 页，等于每 30 秒白打十几次公网往返。
   * 拉回来的是子集，所以要和当前列表合并不是覆盖，否则用户刚翻出来的历史会缩水。
   */
  const reloadSessions = useCallback(async () => {
    try {
      const fresh = await listSessions(SESSION_POLL_LIMIT, root, { pages: POLL_PAGES })
      setSessions((prev) => mergeSessionList(fresh, prev, SESSION_LIST_LIMIT))
    } catch {
      // 静默：列表刷新失败不该打断正在进行的对话
    }
  }, [root])

  useChatEvents(connected, currentID, refreshSession, applyStream, reloadSessions)

  /**
   * 本地按回撤边界截断：删掉这条消息以及比它更新的内容。
   *
   * reloadMessages 走 mergeMessages，只增不删；服务端通过 revert/commit 删掉的
   * 那一轮会留在界面上，还会让 pendingRetry 继续把旧的 idle failed 当成现状。
   * 重投前后都要先截断一次，再让服务端数据合并进来。
   */
  const dropFromMessage = useCallback((sessionID: string, boundaryID: string) => {
    if (currentRef.current !== sessionID) return
    setMessages((prev) => {
      const index = prev.findIndex((message) => message.id === boundaryID)
      // 列表是倒序的（最新在前）：边界及其之前（索引更小）都是这一轮之后产生的
      return index < 0 ? prev : prev.slice(index + 1)
    })
  }, [])

  /**
   * 模型调用失败的自动重投（第二层，见 sendWithRetry 的注释）。
   *
   * 服务端把失败写成一条 idle 消息，界面上就是「发出去之后没有回复」。
   * 这里盯住当前会话的消息，一旦停在失败态就按同一个 message id 重投。
   *
   * suspended：正在压缩 / 用户点了停止 / 正在回撤时先不插手——那些操作
   * 本身就在改这一轮，自动重投会把它们的效果盖掉。
   */
  useChatAutoRetry({
    sessionID: currentID,
    messages,
    connected,
    maxAttempts: RETRY_ATTEMPTS,
    // 用户已经手动暂存了回撤：这时自动重投会把回撤边界一起改乱，先让位
    // 服务端还在跑（自己被重试救回、或别的客户端接手）时也不要动回撤
    suspended: compacting || busy || Boolean(revert) || runningApi.running,
    onStatus: (status) => {
      if (!status) {
        setNotice((prev) => (prev?.tone === 'info' ? null : prev))
        return
      }
      setNotice(status)
    },
    onRetried: (sessionID, boundaryID) => {
      runningApi.start(sessionID)
      // 服务端那一轮已经删掉重发了：本地先按同一个边界截断，再合并服务端数据，
      // 否则界面会残留失败气泡
      dropFromMessage(sessionID, boundaryID)
      void reloadMessages(sessionID)
    },
    // 回撤后没发出去：只把本地对齐到服务端，不启动生成态
    onResync: (sessionID, boundaryID) => {
      dropFromMessage(sessionID, boundaryID)
      void reloadMessages(sessionID)
    },
    // 回撤成功但重投没发出去：原文还给输入框，别让用户以为消息丢了。
    // 输入框已经有内容时不覆盖，**追加**到后面 —— 这一轮在服务端已经删了，
    // 原文只存在这里，丢掉就不可恢复。已经切走的话写回那个会话的草稿。
    onRestoreDraft: (sessionID, text) => {
      if (currentRef.current !== sessionID) {
        void saveDraft(draftKeyOf(root, sessionID, tabID), { text, files: [] }).catch(() => undefined)
        return true
      }
      setDraft((prev) => (prev.trim() ? `${prev}\n\n${text}` : text))
      return true
    },
  })

  // 兜底：事件偶尔会漏（SSE 重连的空档、别的客户端建会话时没有可识别的事件），
  // 30 秒强制对一次列表。页面在后台时不查，省掉没意义的请求。
  useEffect(() => {
    if (!connected) return
    const timer = window.setInterval(() => {
      if (!document.hidden) void reloadSessions()
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [connected, reloadSessions])

  const busyRef = useRef(busy)
  busyRef.current = busy
  const runningRef = useRef(runningApi.running)
  runningRef.current = runningApi.running
  const revertRef = useRef<SessionRevert | null>(revert)
  revertRef.current = revert

  /** 回撤期间显示的消息：把边界及其之后的内容藏起来（服务端 stage 不删消息）。 */
  const shownMessages = useMemo(
    () => sliceAtRevert(messages, revert?.messageID),
    [messages, revert],
  )

  /** 取消回撤：服务端什么都不删，消息恢复显示。 */
  const cancelRevert = useCallback(async () => {
    const sessionID = currentRef.current
    if (!sessionID || !revertRef.current) return
    try {
      await clearRevert(sessionID)
      if (currentRef.current !== sessionID) return
      setRevert(null)
      setNotice(null)
      await reloadMessages(sessionID)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [reloadMessages])

  /**
   * 切换会话时把服务端的回撤边界读回来。
   *
   * 回撤后关掉工作台、或切到别的会话再切回来，服务端还留着一个没落地的 revert：
   * 界面必须继续按边界截断，并给出「取消回撤」的提示，否则用户会以为消息凭空丢了；
   * 更糟的是下一条消息一发，服务端会静默提交这次回撤。
   */
  useEffect(() => {
    if (!connected || !currentID) {
      setRevert(null)
      return
    }
    // 请求回来之前先清掉旧会话的边界，免得拿上一条会话的状态去裁剪新会话
    setRevert(null)
    let alive = true
    void getSession(currentID)
      .then((session) => {
        if (!alive || currentRef.current !== currentID) return
        const value = session.revert
        if (value?.messageID) {
          setRevert(value)
          setNotice({
            tone: 'info',
            text: revertNoticeText(),
            detail: '上次的回撤还没发送；点「取消回撤」可以恢复这些消息',
            action: { label: '取消回撤', onClick: () => void cancelRevert() },
          })
        } else {
          setRevert(null)
          // 上一条会话的回撤提示别跟过来；压缩提示（没有 action）保留
          setNotice((prev) => (prev?.action ? null : prev))
        }
      })
      .catch((err) => {
        // 读不到不能当成「没有回撤」：服务端可能还留着边界，发下一条消息时会被
        // 静默提交。这里至少让用户看到这次读取失败了。
        if (alive && currentRef.current === currentID) {
          setError(`读取会话状态失败（可能还有没发送的回撤）：${(err as Error).message}`)
        }
      })
    return () => {
      alive = false
    }
  }, [connected, currentID, cancelRevert])


  /**
   * 回撤到某条用户消息：stage 一个可撤销的边界，原文和附件放回输入框。
   *
   * 真正删除发生在下一次发送（send() 里先 commit），所以这一步怎么点都能反悔。
   * withFiles=true 时连这条消息之后的文件改动一起还原（服务端快照）。
   */
  const revertTo = useCallback(
    async (messageID: string, text: string, files: MessageFile[], withFiles: boolean) => {
      const sessionID = currentRef.current
      if (!sessionID) return
      if (busyRef.current || runningRef.current) {
        setError('正在生成回复，先停止再回撤')
        return
      }
      try {
        const staged = await stageRevert(sessionID, messageID, withFiles)
        if (currentRef.current !== sessionID) return
        setRevert(staged)
        setError(null)
        setDraft((prev) => joinRevertedDraft(text, prev))
        const restored = messageFilesToAttachments(files)
        // 输入框已经有附件时不硬塞（会超上限），这一次只回填文字。
        // 释放 blob 是副作用，必须写在 updater 外面：StrictMode 会把 updater 跑两遍，
        // 而且 updater 可能被并发渲染丢弃，提前 revoke 会把还在用的预览图弄坏。
        if (restored.length > 0) {
          if (attachmentsRef.current.length > 0) {
            restored.forEach(releaseAttachment)
          } else {
            setAttachments((prev) => (prev.length > 0 ? prev : restored))
          }
        }
        setNotice({
          tone: 'info',
          text: revertNoticeText(),
          detail: withFiles
            ? '这条消息之后的文件改动也还原了；发送后才会真正删掉这些消息'
            : '文件没有改动；发送后才会真正删掉这些消息',
          action: { label: '取消回撤', onClick: () => void cancelRevert() },
        })
      } catch (err) {
        setError((err as Error).message)
      }
    },
    [cancelRevert],
  )

  /**
   * 「回到上一版」：一键撤回**最近一轮**，含它改过的代码文件。
   *
   * 和上面 revertTo 的区别只是「边界怎么选」：这里永远取最近一条用户消息，
   * 也就是最后一次让模型动手的那句命令 —— 撤回它之后，那一轮读写的文件
   * 全部回到动手前的样子。想选更早的某一轮，仍然用每条提问下面的「回撤」。
   */
  const undoLastTurn = useCallback(() => {
    const last = lastUserBoundary(messagesRef.current)
    if (!last) {
      setError('还没有可撤回的一轮：这个会话里没有你的提问')
      return
    }
    // 文件一定要一起还原：这才是「回到上一版」想做的事
    void revertTo(last.id, last.text ?? '', last.files ?? [], true)
  }, [revertTo])

  /**
   * 从「修改记录」面板回到某个节点。
   *
   * 面板里已经审核过那一轮的 diff 了，这里只管把边界和文件一起落下去；
   * 回撤本身仍然可以取消（服务端 stage 是可撤销的），所以不算危险操作。
   * 成功后面板自动关掉 —— 留着它会显示一个已经被隐藏的轮次，反而让人困惑。
   */
  const revertFromHistory = useCallback(
    (node: { messageID: string; text: string; files: MessageFile[] }) => {
      setHistoryOpen(false)
      void revertTo(node.messageID, node.text, node.files, true)
    },
    [revertTo],
  )

  /**
   * 有最近一轮提问、且当前不在生成/回撤状态时，才允许点「回到上一版」。
   *
   * 判据用「有没有用户消息」而不是「消息非空」：只有助手消息的会话（子智能体
   * 回报、压缩摘要）回撤它没有任何意义，点了只会弹一句报错。
   */
  const canUndo =
    Boolean(currentID) &&
    !busy &&
    !runningApi.running &&
    !revert &&
    lastUserBoundary(messages) !== null

  /**
   * 距底部多少像素以内算「贴底」。
   *
   * 只留几像素余量吸收亚像素误差。以前是 80px：往上滚了大半屏仍然算贴底，
   * 流式输出每来一段就被拽回底部 —— 这就是「翻不上去、一直被刷新」的根源。
   */
  const BOTTOM_SLACK = 12

  /**
   * 往更早翻一页：把旧记录补进列表，并保持视口不跳。
   *
   * 补进来的是列表上方的旧内容，滚动高度会变大；不补偏移的话
   * 用户会感觉画面被猛地拽走。
   */
  const loadOlder = useCallback(async () => {
    const sessionID = currentRef.current
    const cursor = olderCursorRef.current
    if (!sessionID || !cursor || loadingOlder) return
    setLoadingOlder(true)
    const el = scrollRef.current
    const fromBottom = el ? el.scrollHeight - el.scrollTop : 0
    try {
      const page = await listMessagePage(
        sessionID,
        cursor,
        isMobileViewport() ? MOBILE_MESSAGE_LIMIT : undefined,
      )
      if (currentRef.current !== sessionID) return
      if (page.messages.length === 0) {
        olderCursorRef.current = undefined
        setHasOlder(false)
        return
      }
      setMessages((prev) => mergeMessages(prev, page.messages))
      olderCursorRef.current = page.next
      setHasOlder(Boolean(page.next))
      requestAnimationFrame(() => {
        const node = scrollRef.current
        if (node && fromBottom > 0) node.scrollTop = node.scrollHeight - fromBottom
      })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoadingOlder(false)
    }
  }, [loadingOlder])

  /**
   * 滚动处理：读完布局信息立刻更新「是否贴底」。
   *
   * 原实现每次 scroll 都同步读 scrollHeight/clientHeight 再 setState。滚动事件
   * 一帧内可能来好几次，每次强制 layout 就是滚动卡顿的直接原因；这里压到每帧
   * 最多一次，而且只有贴底状态真的变了才写 state。
   */
  const scrollFrame = useRef<number | null>(null)
  const onBodyScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return

    /*
     * 「用户是否贴底」必须同步更新。
     *
     * 放到 rAF 里会晚一帧：这一帧的贴底跟随（messages 变化触发的滚动）先跑，
     * 把用户刚拉上去的位置又滚回底部，滚动事件这才到、判定「仍然贴底」，
     * 于是永远翻不上去。同步读一次 scrollTop 的开销远小于这个体验问题。
     */
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK

    if (scrollFrame.current !== null) return
    scrollFrame.current = window.requestAnimationFrame(() => {
      scrollFrame.current = null
      // 值没变时 setState 会被 React 直接跳过，不需要自己再比一次
      setAtBottom(stickRef.current)
      const node = scrollRef.current
      // 滚到接近顶部就自动续拉更早的记录（不用再点浮层里的按钮）
      if (node && node.scrollTop < 200) void loadOlder()
    })
  }, [loadOlder])

  useEffect(
    () => () => {
      if (scrollFrame.current !== null) window.cancelAnimationFrame(scrollFrame.current)
      scrollFrame.current = null
    },
    [],
  )

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    stickRef.current = true
    setAtBottom(true)
    // 离屏轮次的高度是估算值（content-visibility）：这一帧滚到底后，
    // 真实高度落定会让 scrollHeight 变大，再补一次才真的贴到底。
    window.requestAnimationFrame(() => {
      const node = scrollRef.current
      if (node && stickRef.current) node.scrollTop = node.scrollHeight
    })
  }, [])

  // 内容变化时只在「本来就贴底」的情况下跟随；翻上去看历史就原地不动。
  // 合并到下一帧：同一帧内多次 messages 变化只滚一次，别每次都强制同步布局。
  useEffect(() => {
    if (!stickRef.current) return
    const frame = window.requestAnimationFrame(() => {
      const el = scrollRef.current
      if (el && stickRef.current) el.scrollTop = el.scrollHeight
    })
    return () => window.cancelAnimationFrame(frame)
  }, [messages])

  // 内容还没撑满一屏时先自动补一页：否则「有更早的记录」却连滚动条都没有，
  // 触不到滚动事件就永远补不上。
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !hasOlder || loadingOlder) return
    if (el.scrollHeight <= el.clientHeight + BOTTOM_SLACK) void loadOlder()
  }, [hasOlder, loadingOlder, messages, loadOlder])

  // 切会话：新会话从头看起，直接回到最新一条。
  useEffect(() => {
    stickRef.current = true
    setAtBottom(true)
  }, [currentID])

  // 切会话时把该会话的压缩记录读回来：刷新页面、重开工作台都还在。
  useEffect(() => {
    setCompactLog(currentID ? loadCompactLog(currentID) : [])
  }, [currentID])

  /**
   * 没有当前会话就先建一个（命令和普通消息共用）。
   *
   * 不预置标题：标题交给服务端在首条消息后生成，和 TUI 一致。
   * 以前拿首句截前 20 字当标题，会出现一堆「https://github.com/c」这种半截串，
   * 而且从此再也不会被改名。
   */
  async function ensureSession(): Promise<string | null> {
    if (currentRef.current) return currentRef.current
    try {
      const session = await createSession(root, undefined, modelsApi.model ?? undefined)
      setSessions((prev) => [session, ...prev])
      // 先把「空标签」这份草稿搬到真会话键上，再切 currentID：
      // 上面那个恢复 effect 会用新键去读，读不到就会把输入框清空。
      const carriedText = draftRef.current
      const carriedFiles = toStored(attachmentsRef.current)
      if (isDirtyDraft(carriedText, carriedFiles)) {
        await saveDraft(draftKeyOf(root, session.id, tabID), {
          text: carriedText,
          files: carriedFiles,
        })
      }
      // 这一次恢复不是「切会话」，是「把当前内容搬进新会话」：跳过读回。
      skipRestoreRef.current = draftKeyOf(root, session.id, tabID)
      setCurrentID(session.id)
      currentRef.current = session.id
      return session.id
    } catch (err) {
      setError((err as Error).message)
      return null
    }
  }

  /** 工作台内置的斜杠命令。 */
  async function runBuiltin(name: string) {
    if (name === 'mcps') {
      setManage('mcps')
      return
    }
    if (name === 'skills') {
      setManage('skills')
      return
    }
    if (name === 'new' || name === 'clear') {
      await newSession()
      return
    }
    if (name === 'sessions') {
      setExpanded(true)
      return
    }
    if (name === 'copy') {
      const last = [...messages].reverse().find((message) => message.type === 'assistant')
      const text = (last?.content ?? [])
        .filter((part) => part.type === 'text' && part.text)
        .map((part) => part.text)
        .join('\n\n')
        .trim()
      if (text) await copyText(text)
      return
    }
    if (name === 'fork') {
      if (!currentRef.current) {
        setError('当前没有会话，先发一条消息再分叉')
        return
      }
      setBusy(true)
      setError(null)
      try {
        const forked = await forkSession(currentRef.current)
        setSessions((prev) => [forked, ...prev])
        setCurrentID(forked.id)
        currentRef.current = forked.id
        // 新会话是另一份历史：整份替换，别和原会话的消息合并
        await loadSession(forked.id)
      } catch (err) {
        setError((err as Error).message)
      } finally {
        setBusy(false)
      }
      return
    }
    if (name === 'compact') {
      await compactContext()
      return
    }
    if (name === 'agents') {
      setError('请用斜杠菜单选择 agent：输入 / 后选 agents')
    }
  }

  /**
   * 压缩上下文：长会话的出口之一。
   *
   * 压缩会把历史重写成摘要，成功后必须整份重拉；走合并会让原始消息
   * 和摘要混在一起，越看越乱。
   *
   * 整个过程是同步阻塞在服务端的一次 HTTP 上（几十秒到几分钟），所以三个
   * 阶段的反馈都得自己给：开始写一条进行中的提示、结束写压缩前后的 token
   * 数和耗时、失败写原因。浮层里那个「压缩中…」只在鼠标停在上面时可见，
   * 不能当唯一反馈。
   */
  async function compactContext() {
    const sessionID = currentRef.current
    if (!sessionID) {
      setError('当前没有会话，先发一条消息再压缩')
      return
    }
    if (compacting) return

    const startedAt = Date.now()
    const before = computeContextUsage(messages, 0).used
    setCompacting(true)
    setError(null)
    setNotice({
      tone: 'info',
      text: '正在压缩上下文…',
      detail:
        before > 0
          ? `当前约 ${formatTokens(before)} token；压缩期间会重写历史，别关页面`
          : '压缩期间会重写历史，别关页面',
    })
    try {
      await compactSession(sessionID)
      runningApi.start(sessionID)
      const fresh = await loadSession(sessionID)

      // 服务端可能回 200，但在新写出的 compaction 消息上带 error
      // （例如「Nothing to compact yet」）。不看它就会把失败当成功，
      // 界面还会显示「461k → 461k」这种什么都没发生的数字。
      const justNow = startedAt - 5_000
      const created = fresh?.find(
        (message) => message.type === 'compaction' && (message.time?.created ?? 0) >= justNow,
      )
      const failure = created?.error?.message?.trim()
      if (failure) throw new Error(failure)

      const finishedAt = Date.now()
      const after = fresh ? computeContextUsage(fresh, 0).used : 0
      const ms = finishedAt - startedAt
      // 记录先落盘再判断：压缩途中切走会话时，这一条仍属于原会话
      const next = appendCompactRecord(sessionID, {
        at: finishedAt,
        ok: true,
        before,
        after,
        ms,
      })
      if (currentRef.current !== sessionID) return
      setCompactLog(next)
      const seconds = Math.max(1, Math.round(ms / 1000))
      const size = before > 0 && after > 0 ? `${formatTokens(before)} → ${formatTokens(after)}` : null
      setNotice({
        tone: 'ok',
        text: size ? `上下文已压缩：${size}（${seconds}s）` : `上下文已压缩（${seconds}s）`,
        detail: '历史已重写成摘要，更早的原始消息不再进入下一次请求',
      })
    } catch (err) {
      const message = (err as Error).message
      const next = appendCompactRecord(sessionID, {
        at: Date.now(),
        ok: false,
        before,
        after: 0,
        ms: Date.now() - startedAt,
        error: message,
      })
      if (currentRef.current === sessionID) {
        setCompactLog(next)
        setNotice({ tone: 'fail', text: `压缩失败：${message}` })
      } else {
        setError(message)
      }
    } finally {
      setCompacting(false)
    }
  }

  /** 切换当前会话的 agent（界面上的「模式」）。 */
  async function pickAgent(id: string) {
    const sessionID = await ensureSession()
    if (!sessionID) return
    setError(null)
    try {
      await switchAgent(sessionID, id)
      setAgent(id)
      // 记到本地：切标签重挂载后服务端会话数据可能还没轮询回来，先用这份兜底
      rememberSessionAgent(sessionID, id)
      // agent 自己固定了模型时要顺手对齐会话模型：
      // 服务端是「会话 model 优先于 agent model」，不对齐会让 router-main 用上
      // 会话里上次选的便宜模型（新建会话默认就会带上当前模型）。
      const fixed = agents.find((item) => item.id === id)?.model
      if (fixed?.id && fixed.providerID) {
        const target = modelsApi.models.find(
          (item) => item.id === fixed.id && item.providerID === fixed.providerID,
        )
        if (target) {
          try {
            await modelsApi.pick(target, sessionID, fixed.variant)
          } catch {
            // 模型不可用时不阻塞切模式，继续用会话原模型
          }
        }
      }
      await reloadMessages(sessionID)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  /**
   * 加附件：先压缩/读成 data URL，再按「压缩后的真实体积」过数量与总量规则。
   *
   * 顺序不能反：以前先拿原始 file.size 过 6MB 上限，一张 8MB 截图会被直接拒掉，
   * 而它压成 JPEG 之后通常只有几百 KB。压缩前只挡 32MB 以上的原始文件（避免读爆内存）。
   */
  async function addFiles(files: File[]) {
    if (files.length === 0) return
    const usable: File[] = []
    const tooBig: string[] = []
    for (const file of files) {
      if (file.size > MAX_RAW_BYTES) tooBig.push(`${file.name || '文件'} 超过 32 MB，未读取`)
      else usable.push(file)
    }
    if (usable.length === 0) {
      setError(tooBig.join('；'))
      return
    }

    const { attachments: converted, errors } = await filesToAttachments(usable)
    const plan = planAttachments(
      attachments.map((item) => ({ name: item.name, bytes: item.bytes })),
      converted.map((item) => ({ name: item.name, bytes: item.bytes })),
    )
    const accepted = plan.accept.map((index) => converted[index]).filter(Boolean)
    const rejected = converted.filter((_, index) => !plan.accept.includes(index))
    rejected.forEach(releaseAttachment)
    if (accepted.length > 0) setAttachments((prev) => [...prev, ...accepted])

    const messages = [...tooBig, ...errors, plan.notice].filter(Boolean) as string[]
    if (messages.length > 0) setError(messages.join('；'))
  }

  function removeAttachment(id: string) {
    const target = attachments.find((item) => item.id === id)
    if (target) releaseAttachment(target)
    setAttachments((prev) => prev.filter((item) => item.id !== id))
  }

  /**
   * 发送前把暂存的回撤落地。
   *
   * 服务端收到新消息时也会自动 commit，这里显式做一次：提交完立刻整包重拉，
   * 界面变干净；commit 失败（例如会话忙）就直接报错、不发这条消息。
   *
   * 重拉必须在这里做、不能指望「发送成功之后的 reloadMessages」：
   * 那条路径只拉最新一页（200 条），发送失败时更是连一次都不会跑 ——
   * 旧实现先把 messages 清空，一失败聊天区就永久空白，连往上翻都翻不回来。
   */
  async function applyPendingRevert(sessionID: string) {
    if (!revertRef.current) return
    await commitRevert(sessionID)
    if (currentRef.current !== sessionID) return
    setRevert(null)
    await loadSession(sessionID)
  }

  /**
   * 把一条消息投递出去，投递本身失败就按退避重试。
   *
   * 和「模型调用失败自动重投」是两层：
   *   - 这一层管**投递**：网络抖动、服务刚重启、请求挂住，此时服务端还没收下消息，
   *     重投是唯一能把话送到的办法；
   *   - 下一层（useChatAutoRetry）管**模型调用**：服务端收下了但调用失败，
   *     它写一条失败消息，那一层再按同样的 id 重投。
   *
   * 两层共用一个 message id，所以不管在哪一层重试，用户的话都只会出现一次。
   * 不可恢复的错误（模型不存在、密钥错）一次都不重试，立刻把原因交给用户。
   */
  async function sendWithRetry(
    sessionID: string,
    text: string,
    files: PromptFile[],
    messageID: string,
  ): Promise<void> {
    let failures = 0
    for (;;) {
      try {
        await sendPromptWithRetry(sessionID, text, files, messageID, { maxAttempts: 1 })
        // 重试过就别把「正在重试」留在屏幕上
        if (failures > 0) setNotice(null)
        return
      } catch (err) {
        failures += 1
        const message = (err as Error).message
        // 用户切走了 / 不可恢复的失败：不重试
        if (currentRef.current !== sessionID) throw err
        if (!isRetryableError(err) || shouldGiveUp(failures, RETRY_ATTEMPTS)) throw err
        const delayMs = retryDelay(failures)
        setNotice({
          tone: 'info',
          text: retryNoticeText(failures, RETRY_ATTEMPTS),
          detail: `${Math.max(1, Math.round(delayMs / 1000))} 秒后重发（${message}）`,
        })
        await new Promise((resolve) => window.setTimeout(resolve, delayMs))
        // 等这会儿用户可能已经切走或发了别的：别再往旧会话里塞
        if (currentRef.current !== sessionID) throw err
      }
    }
  }

  async function send() {
    const text = draft.trim()
    const files = attachments
    // 发送前记下草稿键：建会话会让 currentID 变成新 id，事后算会算错键、
    // 把旧内容留在盘上，切回来又是这条已经发出去的文字。
    const keyAtSend = draftKey
    // 生成中不发送：界面上只有「停止」，按 Enter 也不该偷偷追加 steer
    if ((!text && files.length === 0) || busy || runningApi.running) return
    setError(null)
    // 用户已经继续往下走了：上一条压缩结果提示让位
    setNotice(null)
    // 斜杠命令只处理纯文本：带附件时按普通消息发，别把图片丢给 /command
    const parsed = files.length === 0 ? parseSlash(text) : null
    if (parsed) {
      const command = findCommand(commands, parsed.name)
      if (command?.disabled) {
        setError(
          command.note
            ? `/${command.name}：请用${command.note}`
            : `/${command.name} 仅在 TUI 可用`,
        )
        return
      }
      if (command?.builtin) {
        markDraftCleared(keyAtSend)
        setDraft('')
        await runBuiltin(command.builtin)
        return
      }
      if (command?.group === 'server') {
        const sessionID = await ensureSession()
        if (!sessionID) return
        markDraftCleared(keyAtSend)
        markDraftCleared(draftKeyOf(root, sessionID, tabID))
        setDraft('')
        setBusy(true)
        try {
          await applyPendingRevert(sessionID)
          await runSessionCommand(sessionID, command.name, parsed.args)
          runningApi.start(sessionID)
          await reloadMessages(sessionID)
        } catch (err) {
          setError((err as Error).message)
        } finally {
          setBusy(false)
        }
        return
      }
    }

    const sessionID = await ensureSession()
    if (!sessionID) return
    setBusy(true)
    // 只发 uri：source 里再带一份同样的 data URL 会把请求体翻倍，
    // 外壳 10MB 上限下 4MB 以上的非图片附件必被 413 拒
    const promptFiles: PromptFile[] = files.map((file) => ({
      uri: file.dataUrl,
      name: file.name,
    }))
    // 这一条消息的 id 在整轮重试里保持不变：服务端按 id 幂等，
    // 重投不会把用户的话发两遍，但会重新调度模型调用。
    const messageID = newMessageID()
    try {
      await applyPendingRevert(sessionID)
      await sendWithRetry(sessionID, text, promptFiles, messageID)
      // 会话是刚建的：占位键和真会话键都清掉（建会话那一下会把草稿搬到新键上）
      markDraftCleared(keyAtSend)
      markDraftCleared(draftKeyOf(root, sessionID, tabID))
      setDraft('')
      files.forEach(releaseAttachment)
      setAttachments([])
      // 还没有标题的会话：服务端会在这一轮之后生成，期间盯着点
      if (!sessionsRef.current.find((item) => item.id === sessionID)?.title?.trim()) {
        watchTitle(sessionID)
      }
      runningApi.start(sessionID)
      setNotice(null)
      await reloadMessages(sessionID)
    } catch (err) {
      // 发送失败时草稿和附件必须留着：以前清空草稿再失败，用户要重打一遍。
      // 这里什么都没清，输入框原样保留，点一次就能再发。
      const message = (err as Error).message
      setError(message)
      setNotice({
        tone: 'fail',
        text: '消息没有发出去',
        detail: '草稿和附件都还在，检查连接后可以直接再发一次',
      })
    } finally {
      setBusy(false)
    }
  }

  /**
   * 后台化：把卡住前台的工具调用挪走，会话立刻解锁。
   *
   * 服务端只回 204（空闲时也是 204 的 no-op），拿不到「挪走了几条」；
   * 当前没有阻塞工具时点它什么都「不会发生」，所以文案必须是条件句
   * （有命令才会转后台），不能写成「已挪走 N 条」。
   */
  async function moveToBackground() {
    const id = currentID
    if (!id || !runningApi.running) return
    setError(null)
    try {
      await backgroundSession(id)
      setNotice({
        tone: 'ok',
        text: '已请求后台化：有卡住的命令会转到后台继续跑，你可以接着输入',
      })
    } catch (err) {
      setError((err as Error).message)
    }
  }

  /** 停止当前回复：只有后端确认中断才清状态，否则保留「停止」让用户能重试。 */
  async function stop() {
    if (!currentID || !runningApi.running) return
    setError(null)
    try {
      const ok = await interruptSession(currentID)
      if (ok) {
        runningApi.stop()
      } else {
        setError('停止请求没有生效（可能已经结束了）')
        const session = await getSession(currentID)
        if (!isSessionBusy(session)) runningApi.stop()
      }
      await reloadMessages(currentID)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  // Ctrl+B：把前台阻塞的工具挪到后台（对齐 TUI 的 session.background）。
  // 输入框里的 Ctrl+B 是「光标左移」，所以只在焦点不在可编辑元素时才接管。
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!runningApi.running) return
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return
      if (event.key !== 'b' && event.key !== 'B') return
      const target = event.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'TEXTAREA' || tag === 'INPUT' || target?.isContentEditable) return
      event.preventDefault()
      void moveToBackground()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [runningApi.running, currentID])

  /** 提表单：成功后模型继续跑；失败把错误抛回表单，让它恢复可提交状态。 */
  async function answerForm(form: FormInfo, answer: Record<string, unknown>) {
    setError(null)
    try {
      await replyForm(form.sessionID, form.id, answer)
      await Promise.all([reloadMessages(form.sessionID), reloadForms(form.sessionID)])
      runningApi.start(form.sessionID)
    } catch (err) {
      setError((err as Error).message)
      await reloadForms(form.sessionID)
      throw err
    }
  }

  /** 跳过表单：模型会收到取消原因，不再等。 */
  async function skipForm(form: FormInfo) {
    setError(null)
    try {
      await cancelForm(form.sessionID, form.id, '用户在工作台跳过')
      await Promise.all([reloadMessages(form.sessionID), reloadForms(form.sessionID)])
    } catch (err) {
      setError((err as Error).message)
      await reloadForms(form.sessionID)
    }
  }

  /** 选模型：同 id+provider 时保留原 variant；成功后同步会话列表里的 model。 */
  async function pickModel(next: ModelInfo) {
    const keep =
      modelsApi.model?.id === next.id && modelsApi.model.providerID === next.providerID
        ? modelsApi.model.variant
        : undefined
    try {
      const key = await modelsApi.pick(next, currentID, keep)
      if (currentID) {
        setSessions((prev) => prev.map((item) => (item.id === currentID ? { ...item, model: key } : item)))
      }
    } catch (err) {
      setError((err as Error).message)
    }
  }

  /** 选模型 + 思考强度：variant 为空 = 该模型默认档位。 */
  async function pickModelVariant(next: ModelInfo, variant?: string) {
    try {
      const key = await modelsApi.pickVariant(next, currentID, variant)
      if (currentID) {
        setSessions((prev) => prev.map((item) => (item.id === currentID ? { ...item, model: key } : item)))
      }
    } catch (err) {
      setError((err as Error).message)
    }
  }

  /** 新会话：不带标题建，等服务端在第一条消息后自动起名（和 TUI 一样）。 */
  async function newSession() {
    try {
      const session = await createSession(root, undefined, modelsApi.model ?? undefined)
      setSessions((prev) => [session, ...prev])
      setCurrentID(session.id)
      setExpanded(false)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  // 当前模型的上下文上限：没有它就算不出百分比
  const modelInfo = useMemo(
    () =>
      modelsApi.models.find(
        (model) =>
          model.id === modelsApi.model?.id && model.providerID === modelsApi.model?.providerID,
      ),
    [modelsApi.models, modelsApi.model],
  )
  const usage = useMemo(
    () => computeContextUsage(messages, modelInfo?.limit?.context ?? 0),
    [messages, modelInfo],
  )
  // 输入框下方的统计条：轮/步、token 总量、缓存命中、tok/s。
  //
  // 生成过程中光靠消息变化推不动读数：tokens 要等这一步结束才落地，模型思考时
  // 连 delta 都没有。所以跑着的时候每 500ms 走一次心跳，让时间和速度跟着走。
  //
  // 心跳条件看「有没有未完成的 assistant 消息」，不只看 running 轮询：轮询有
  // 延迟，漏一拍读数就整段冻住。算的时候一律用 Date.now()，不拿旧的时间戳凑。
  const streaming = useMemo(
    () =>
      messages.some(
        (message) => message.type === 'assistant' && typeof message.time?.completed !== 'number',
      ),
    [messages],
  )
  const [statsNow, setStatsNow] = useState(() => Date.now())
  useEffect(() => {
    if (!runningApi.running && !streaming) return
    setStatsNow(Date.now())
    const timer = window.setInterval(() => {
      if (pageVisible()) setStatsNow(Date.now())
    }, 500)
    return () => window.clearInterval(timer)
  }, [runningApi.running, streaming])

  /**
   * 统计输入用「节流后的快照」，不是每个 delta 都算一遍。
   *
   * computeSessionStats 要遍历所有消息的 parts：长会话里一次 1~4ms，
   * 流式 30~50 delta/s 就是每步累计上千毫秒的主线程占用。读数本来就只需要
   * 看得清变化，150ms 一次足够，心跳仍是 500ms。
   */
  const [statsSource, setStatsSource] = useState<ChatMessage[]>(messages)
  useEffect(() => {
    if (!runningApi.running && !streaming) {
      setStatsSource(messages)
      return
    }
    const timer = window.setTimeout(() => setStatsSource(messages), 150)
    return () => window.clearTimeout(timer)
  }, [messages, runningApi.running, streaming])
  const stats = useMemo(() => computeSessionStats(statsSource, Date.now()), [statsSource, statsNow])

  // 当前会话：顶层列表里有就用它，没有就用补查到的子会话信息
  const current =
    sessions.find((session) => session.id === currentID) ??
    (extraSession && extraSession.id === currentID ? extraSession : undefined)
  // 收窄视图（「只看工作台会话」）用的子集；当前正在看的会话即使是外部会话也保留，
  // 否则顶部标题和高亮会消失。默认视图是全部会话，见 showAllSessions 的初值。
  const ownSessions = sessions.filter(
    (session) => isWorkbenchSession(session) || session.id === currentID,
  )
  // 终端会话既不是用户会话、也不该被算成「外部会话」：默认视图和计数都跳过它
  const hiddenCount = sessions.filter(
    (session) =>
      !isWorkbenchSession(session) && !isWorkbenchTerminal(session) && session.id !== currentID,
  ).length
  const visibleSessions = showAllSessions
    ? sessions.filter((session) => !isWorkbenchTerminal(session))
    : ownSessions

  /**
   * 每条会话恢复它自己的模式。
   *
   * Chat 是按标签 key 挂载的：切走再切回来 agent 会回到空串、显示成第一个 agent（build），
   * 而服务端那条会话还在 ask/plan/debug 上跑。这里在会话数据到手后恢复一次；
   * syncedAgentRef 记住已经同步过哪条，之后用户手动换模式不会被抢回去。
   */
  const syncedAgentRef = useRef('')
  useEffect(() => {
    if (!currentID) {
      syncedAgentRef.current = ''
      setAgent('')
      return
    }
    // 会话数据还没到：先别把 agent 写成空串，等 current 出现再同步
    if (current?.id !== currentID) return
    if (syncedAgentRef.current === currentID) return
    syncedAgentRef.current = currentID
    setAgent(resolveSessionAgent(current.agent, recallSessionAgent(currentID)))
  }, [currentID, current])

  // 把当前会话信息报给标签栏：子会话不在轮询列表里，标题和灯只能从这儿来
  useEffect(() => {
    if (current) onSessionInfo?.(current)
  }, [current, onSessionInfo])

  // 生成状态也报一份：标签上的黄灯对子会话同样要准
  useEffect(() => {
    if (currentID) onSessionRunning?.(currentID, runningApi.running)
  }, [currentID, runningApi.running, onSessionRunning])

  // 卸载（切到别的标签）时上报「不知道」：否则最后一帧的黄灯会永久留在那个标签上
  const reportRunningRef = useRef(onSessionRunning)
  reportRunningRef.current = onSessionRunning
  useEffect(() => {
    if (!currentID) return
    return () => reportRunningRef.current?.(currentID, null)
  }, [currentID])

  return (
    <div className="chat">
      <ChatHeader
        sessions={visibleSessions}
        lights={lights}
        hiddenCount={hiddenCount}
        showAll={showAllSessions}
        agents={agents}
        currentAgent={agent || agents[0]?.id || ''}
        onPickAgent={(id) => void pickAgent(id)}
        onToggleShowAll={() => setShowAllSessions((value) => !value)}
        current={current}
        expanded={expanded}
        models={modelsApi.models}
        modelsLoading={modelsApi.loading}
        modelsError={modelsApi.error}
        onRetryModels={() => void modelsApi.reload()}
        onRefreshModels={() => void modelsApi.refresh()}
        currentModel={modelsApi.model}
        connected={connected}
        onToggleSessions={() => setExpanded((value) => !value)}
        onPickSession={(id) => {
          setCurrentID(id)
          setExpanded(false)
        }}
        onNewSession={() => void newSession()}
        onOpenInPanel={onOpenInPanel}
        panelIDs={panelIDs}
        onPickModel={(next) => void pickModel(next)}
        onPickVariant={(next, variant) => void pickModelVariant(next, variant)}
        context={{
          usage,
          compacting,
          onCompact: () => void compactContext(),
        }}
        purge={purgeApi}
        root={root}
        onRouterApplied={() => setAgentsVersion((value) => value + 1)}
      />

      {error ? <div className="chat-warn">{error}</div> : null}

      <div className="chat-body-wrap">
        <div className="chat-body" ref={scrollRef} onScroll={onBodyScroll}>
          {shownMessages.length === 0 ? (
            <div className="chat-placeholder">
              {!connected
                ? '等待后端连接…'
                : revert
                  ? '已回撤到这条消息，改完在下面重新发送'
                  : '还没有消息，直接在下面输入'}
            </div>
          ) : (
            <MessageList
              messages={shownMessages}
              running={runningApi.running}
              root={root}
              onOpenFile={onOpenFile}
              scrollRef={scrollRef}
              onRevert={revertTo}
              revertDisabled={Boolean(revert)}
            />
          )}
          {/* 压缩记录放在消息流末尾：历史被重写之后，这里还能看到压过几次、各是多大 */}
          <CompactLog
            records={compactLog}
            onClear={() => {
              const sessionID = currentRef.current
              if (!sessionID) return
              clearCompactLog(sessionID)
              setCompactLog([])
            }}
          />
        </div>
        {shownMessages.length > 0 && !atBottom ? (
          <button type="button" className="chat-jump" onClick={jumpToBottom} title="跳到最新一条">
            ↓ 回到最新
          </button>
        ) : null}
      </div>

      {notice ? (
        <div className={`chat-notice ${notice.tone}`} role="status" aria-live="polite">
          {notice.tone === 'info' && !notice.action ? (
            <span className="chat-notice-spin" aria-hidden />
          ) : null}
          <span className="chat-notice-text">{notice.text}</span>
          {notice.detail ? <span className="chat-notice-detail">{notice.detail}</span> : null}
          {notice.action ? (
            <button type="button" className="chat-notice-action" onClick={notice.action.onClick}>
              {notice.action.label}
            </button>
          ) : null}
          <button
            type="button"
            className="chat-notice-close"
            title="关闭提示"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      ) : null}

      {formsApi.forms.length > 0 ? (
        <div className="chat-forms">
          {formsApi.forms.map((form) => (
            <QuestionForm
              key={form.id}
              form={form}
              onSubmit={(answer) => answerForm(form, answer)}
              onSkip={() => void skipForm(form)}
            />
          ))}
        </div>
      ) : null}

      {historyOpen ? (
        <RevertPanel
          sessionID={currentID}
          messages={messages}
          root={root}
          busy={busy || runningApi.running}
          reverted={Boolean(revert)}
          onRevert={revertFromHistory}
          onClose={() => setHistoryOpen(false)}
        />
      ) : null}

      {manage ? (
        <ManagePanel
          kind={manage}
          root={root}
          connected={connected}
          mcp={mcpApi}
          onInsert={(text) => {
            userTouchedRef.current = true
            setDraft((prev) => (prev.trim() ? `${prev.trim()}\n${text}` : text))
            setManage(null)
          }}
          onClose={() => setManage(null)}
        />
      ) : null}

      <ChatInput
        draft={draft}
        busy={busy}
        running={runningApi.running}
        connected={connected}
        commands={commands}
        agents={agents}
        attachments={attachments}
        // 用户一动手就标记：恢复还没回来时，不能让盘上的旧草稿盖掉他刚打的字
        onDraftChange={(value) => {
          userTouchedRef.current = true
          setDraft(value)
        }}
        onSend={() => void send()}
        onBackground={() => void moveToBackground()}
        onUndo={undoLastTurn}
        undoDisabled={!canUndo}
        undoTitle={
          canUndo
            ? '把最近一轮的代码改动撤回（连带文件一起还原，可再取消）'
            : busy || runningApi.running
              ? '正在生成回复，先停止再撤回'
              : revert
                ? '已经在回撤状态，先取消回撤或直接发送'
                : '还没有可撤回的一轮'
        }
        onHistory={() => setHistoryOpen((open) => !open)}
        historyDisabled={!canUndo}
        historyTitle={canUndo ? '查看最近 10 个修改节点，先审核再回到某一版' : '还没有可回溯的修改'}
        onFindFiles={async (query) => {
          if (!root) return []
          const hits = await findMentions(root, query)
          // type 要带上去：目录选完可以继续往下选（office 里就是这么用的）
          return hits.map((hit) => ({
            path: hit.path,
            type: hit.type === 'directory' ? ('directory' as const) : ('file' as const),
          }))
        }}
        onStop={() => void stop()}
        onBuiltin={(name) => void runBuiltin(name)}
        onPickAgent={(id) => void pickAgent(id)}
        onAddFiles={(files) => {
          userTouchedRef.current = true
          void addFiles(files)
        }}
        onRemoveAttachment={(id) => {
          userTouchedRef.current = true
          removeAttachment(id)
        }}
        footer={<SessionStatsBar stats={stats} mcp={mcpApi} connected={connected} />}
      />
    </div>
  )
}
