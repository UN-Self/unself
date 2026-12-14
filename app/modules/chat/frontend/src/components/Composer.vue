<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Mic, Paperclip, SendHorizontal, Smile, Square, X } from 'lucide-vue-next'

import { clearDraft, loadDraft, saveDraft, type DraftPart } from '../lib/draft'
import { replyAuthorOf, replyPreviewOf } from '../lib/reply-preview'
import { textMentionsName } from '../lib/mention-text'
import { UButton, UCard, URichInput, type RichInputPart } from '@unself/ui'
import type { Message, UserSummary } from '../lib/types'
import { createVoiceRecorder, isVoiceSupported } from '../lib/voice-recorder'
import type { VoiceRecorder, VoiceRecording } from '../lib/voice-recorder'
import { formatVoiceDuration } from '../lib/waveform'
import type { ComposerDocument } from '../lib/composer-document'
import { COMMON_EMOJI } from '../lib/emoji'

/**
 * 消息输入区（#218 C 路）：文本（markdown 语法由渲染端处理）+ @选择器 + 文件
 * 预览 + 语音录制 + 草稿 + 回复条。上传/发送的网络行为归 store（主会话集成），
 * 本组件管理本地草稿，确认发送后才调用父级的提交接口。
 */
export interface ComposerProps {
  /** 禁用输入（如未连上房间）。 */
  disabled?: boolean
  /** 发送进行中（父级持有，防双击重发）。 */
  sending?: boolean
  /** 文件上传进行中（父级传回，防止重复提交）。 */
  uploading?: boolean
  /** 正在回复的消息（非空显示回复条）。 */
  replyTo?: Message | null
  /** 输入区占位文案。 */
  placeholder?: string
  /** @候选联系人（父级传房间成员/联系人）。DM 不提供 @ 提及（契约 4.1）：父层在 DM 传空，候选为空则不弹浮层。 */
  contacts?: UserSummary[]
  /** 当前登录用户 id：@候选排除自己（0/未定 = 不过滤，不另造身份源）。 */
  currentUserId?: number
  /** @all（@所有人）可用（契约 4.1）：仅频道/群聊群主（myRole === 'owner'，canManage 含 admin 口径更宽，不用它）。 */
  canMentionAll?: boolean
  /** 草稿与录制复位键（`kind:id`），切换房间时换草稿、停录制。 */
  contextKey: string
  /** 点击发送后执行；失败须 reject，以保留附件与说明文字。 */
  submitDocument?: (document: ComposerDocument, mentionUserIds: number[], mentionAll: boolean, signal: AbortSignal) => Promise<void>
}

const props = withDefaults(defineProps<ComposerProps>(), {
  disabled: false,
  sending: false,
  uploading: false,
  replyTo: null,
  placeholder: '输入消息…',
  contacts: () => [],
  currentUserId: 0,
  canMentionAll: false,
})

const emit = defineEmits<{
  /** 文本发送：内容 + 本次文本中被 @ 的联系人 id（去重、随文本增删）+ @all chip 标记（手打不算）。 */
  send: [text: string, mentionUserIds: number[], mentionAll: boolean]
  /** 语音发送：录制产物（file/durationMs/waveform）。 */
  'send-voice': [recording: VoiceRecording]
  /** 回复条取消。 */
  'cancel-reply': []
}>()

// ---------- 文本与草稿 ----------

const text = ref('')
const editor = ref<InstanceType<typeof URichInput> | null>(null)
const documentParts = ref<RichInputPart[]>([])
const draftFiles = new Map<string, File>()
const draftUrls = new Map<string, string>()
const hasAttachments = computed(() => documentParts.value.some(part => part.type === 'attachment'))
function releaseFiles(): void {
  for (const url of draftUrls.values()) URL.revokeObjectURL(url)
  draftFiles.clear()
  draftUrls.clear()
  documentParts.value = []
}
const emojiOpen = ref(false)

/** 提及状态：随文本编辑同步增删（本次文本中真实被 @ 的联系人集合）。 */
const mentionUserIds = ref<number[]>([])
/** #347 @all：只认 chip（选中候选插入），手打 `@所有人` 文本不算。 */
const mentionAllRequested = ref(false)
const MENTION_ALL_NAME = '所有人'

/**
 * #230 提及词边界口径已抽到 lib/mention-text.ts（与 MessageContent 气泡高亮、
 * worker mentions.js 三处同源）。本组件只负责「文本里出现哪些提及」的回填。
 */

/**
 * #230 回填：core JIT 身份下 username=`core:<sub>`（含冒号）。口径（#347 定案）：手打不算
 * 提及，选中候选插入 chip 才算——chip 的 id 直接采信；文本匹配只兜底手打完整 username token
 * 与草稿恢复（token 序列化后与 chip 文本不可区分，且服务端 username 复核本来也认它）。
 * displayName 手打不产出 id（服务端也不认，前端不再乐观计入）。
 */
function syncMentionsFromText(value: string, tokenIds: number[] = []): void {
  // id<=0 是 @all chip 的占位（无真实用户），不进 mentionUserIds（避免发给服务端一条注定为空的成员复核）。
  const valid = new Set<number>(tokenIds.filter((id) => id > 0))
  for (const contact of props.contacts) {
    if (textMentionsName(value, contact.username)) valid.add(contact.id)
  }
  mentionUserIds.value = [...valid]
}

const submittingFile = ref(false)
const fileError = ref('')
let fileSubmission: AbortController | null = null
const busy = computed(() => props.sending || props.uploading || submittingFile.value)
const sendable = computed(() => !props.disabled && !busy.value && (text.value.trim().length > 0 || hasAttachments.value))

function onDocumentChange(parts: RichInputPart[], value: string, caret: number): void {
  documentParts.value = parts
  text.value = value
  // chip 的 id 直接采信（点选产出的 token），文本匹配兜底手打 @username / 草稿恢复的场景。
  const tokenIds = parts.filter((part): part is Extract<RichInputPart, { type: 'mention' }> => part.type === 'mention').map((part) => part.id)
  syncMentionsFromText(value.replaceAll('\uFFFC', '\n'), tokenIds)
  mentionAllRequested.value = parts.some(part => part.type === 'mention' && part.username === MENTION_ALL_NAME)
  // 草稿存结构化 part（#347 治本）：chip/@all 标记随房往返；附件不入草稿（saveDraft 内也会滤）。
  if (contextRoom.value) saveDraft(contextRoom.value.kind, contextRoom.value.id, documentParts.value.filter((part): part is DraftPart => part.type !== 'attachment'))
  maybeOpenMentionMenu(value, caret)
}

// ---------- 中文输入法：composition 期间 Enter 不发送 ----------

const composing = ref(false)

// ---------- @选择器 ----------

const mentionMenuOpen = ref(false)
const mentionQuery = ref('')
const mentionActiveIndex = ref(0)
const mentionTriggerPos = ref(-1)

/**
 * 副文本句柄（#提及身份）：core 身份优先显真实登录账号（worker 投影 loginName）；
 * 纯 chat 本地账号 username 本身可读，沿用它；`core:<sub>` 是 JIT 幂等锚点，绝不外露。
 */
function mentionHandle(contact: { username: string; loginName?: string | null }): string {
  if (contact.loginName) return contact.loginName
  return contact.username.startsWith('core:') ? '' : contact.username
}

/**
 * chip 显示文本（只动显示层）：昵称 + 登录账号；序列化 token 仍是 username（由 URichInput 负责）。
 * 只有 core 身份投影出 loginName 时才补句柄：本地账号的 username 本就是用户可见名，
 * 拼出来只是把名字写两遍；没有 loginName 的 core 身份也不拼（`core:<sub>` 绝不外露）。
 * 展示名与句柄相同时同样不重复拼接。
 */
function mentionChipLabel(contact: { username: string; displayName: string; loginName?: string | null }): string {
  const handle = contact.loginName ?? ''
  const name = contact.displayName || mentionHandle(contact)
  if (!handle || !name || name === handle) return name
  return `${name} (@${handle})`
}

// #230：username / displayName 双向匹配——core 身份下 username=`core:<sub>`（含冒号）、
// 展示名为中文，查询片段对任一字段前缀命中即出候选。候选排除自己（「我」不需要 @ 自己）。
const mentionCandidates = computed(() => {
  const query = mentionQuery.value.toLowerCase()
  return props.contacts.filter((contact) => {
    if (contact.id === props.currentUserId) return false
    if (query === '') return true
    return (
      contact.username.toLowerCase().startsWith(query) ||
      contact.displayName.toLowerCase().startsWith(query)
    )
  })
})

/**
 * @all（@所有人）候选（契约 4.1）：仅群主（canMentionAll）可见，置顶在候选首位；
 * query 为空或命中「所有人/all」前缀时出现。服务端仍会按 owner 角色 + 文本边界复核。
 */
const mentionHasAll = computed(() => {
  if (!props.canMentionAll) return false
  const query = mentionQuery.value.toLowerCase()
  return query === '' || MENTION_ALL_NAME.startsWith(query) || 'all'.startsWith(query)
})
/** 浮层条目总数：@所有人 置顶 + 联系人候选。键盘 ↑↓/Enter 按这个总数导航。 */
const mentionItemCount = computed(() => (mentionHasAll.value ? 1 : 0) + mentionCandidates.value.length)

/**
 * @all 也走 chip（#347 定案：手打不算，选中候选才算）：插入 username=所有人 的 chip，
 * mentionAllRequested 由 onDocumentChange 从 parts 回填；服务端仍复核 owner 角色 + 文本边界。
 */
function applyMentionAll(): void {
  const caret = editor.value?.selection() ?? text.value.length
  editor.value?.insertMention(
    { id: 0, username: MENTION_ALL_NAME, displayName: MENTION_ALL_NAME },
    mentionTriggerPos.value >= 0 ? mentionTriggerPos.value : caret,
    caret,
  )
  mentionMenuOpen.value = false
  mentionQuery.value = ''
}

function maybeOpenMentionMenu(value: string, caret: number): void {
  const before = value.slice(0, caret)
  // #230：query 取 `@` 之后任意非空白片段（放行冒号与非 ASCII；旧 ASCII 白名单会让 `@走` 关浮层）。
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before)
  if (match) {
    mentionTriggerPos.value = caret - (match[1]?.length ?? 0) - 1
    mentionQuery.value = match[1] ?? ''
    mentionActiveIndex.value = 0
    mentionMenuOpen.value = true
  } else {
    mentionMenuOpen.value = false
    mentionTriggerPos.value = -1
    mentionQuery.value = ''
  }
}

/** #347 插入提及改 chip（token 与显示分离）：编辑器里显示 昵称 + 登录账号，序列化输出 @username。 */
function applyMention(contact: UserSummary): void {
  const caret = editor.value?.selection() ?? text.value.length
  editor.value?.insertMention(
    { id: contact.id, username: contact.username, displayName: mentionChipLabel(contact) },
    mentionTriggerPos.value >= 0 ? mentionTriggerPos.value : caret,
    caret,
  )
  mentionMenuOpen.value = false
  mentionQuery.value = ''

}

/**
 * #347 外部插入提及（右键头像 @、引用回复补 @）：插入 mention chip（显示与候选行同口径，序列化为
 * @username），mentions 由 onDocumentChange 从 parts 自动回填。前文非边界时补一个
 * 空格，否则序列化出的 `@username` 粘连前文会被前后端边界口径同时判否（提及失效）。
 * 编辑器禁用期间（发送中/连接出错）编辑器会丢弃插入——先挂起，恢复可编辑后再插。
 */
type ExternalMention = { id: number; username: string; displayName: string; loginName?: string | null }
let pendingMention: ExternalMention | null = null

/**
 * 外部插入入口（右键头像 @、引用补 @）：chip 显示与候选行同口径（昵称 + 登录账号），
 * 序列化 token 仍是 username（core:<sub> 只进 token，不进显示）。
 */
function insertMention(mention: ExternalMention): void {
  if (!mention.username) return
  const chip = { ...mention, displayName: mentionChipLabel(mention) }
  if (props.disabled || busy.value) {
    pendingMention = chip
    return
  }
  const prefix = text.value.length > 0 && !/\s$/.test(text.value) ? ' ' : ''
  if (prefix) editor.value?.insertText(prefix)
  editor.value?.insertMention(chip)
}

watch(
  () => props.disabled || busy.value,
  (blocked) => {
    if (blocked || !pendingMention) return
    const mention = pendingMention
    pendingMention = null
    insertMention(mention)
  },
  // 渲染后再执行：默认时机早于 RichInput 收到新的 disabled，插入仍会被它丢弃
  { flush: 'post' },
)

/**
 * 统一键盘处理：@浮层打开时 ↑↓/Enter/Esc 归浮层；否则 Enter 发送、
 * Shift+Enter 换行；composition 期间一律不发送。
 */
function onKeydown(event: KeyboardEvent): void {
  if (mentionMenuOpen.value && mentionItemCount.value > 0) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      mentionActiveIndex.value = (mentionActiveIndex.value + 1) % mentionItemCount.value
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      mentionActiveIndex.value =
        (mentionActiveIndex.value - 1 + mentionItemCount.value) % mentionItemCount.value
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (mentionHasAll.value && mentionActiveIndex.value === 0) {
        applyMentionAll()
        return
      }
      const contact = mentionCandidates.value[mentionActiveIndex.value - (mentionHasAll.value ? 1 : 0)]
      if (contact) applyMention(contact)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      mentionMenuOpen.value = false
    }
    return
  }
  if (event.key === 'Enter' && !event.shiftKey && !composing.value && !event.isComposing) {
    event.preventDefault()
    sendText()
  }
}

// ---------- 发送 ----------

async function sendText(): Promise<void> {
  if (!sendable.value || composing.value) return
  if (mentionMenuOpen.value && mentionItemCount.value > 0) return
  const trimmed = text.value.trim()
  if (hasAttachments.value) {
    const document: ComposerDocument = { parts: documentParts.value.map(part => ({ ...part })), files: new Map(draftFiles) }
    const context = props.contextKey
    submittingFile.value = true
    fileSubmission = new AbortController()
    fileError.value = ''
    try {
      if (!props.submitDocument) throw new Error('附件发送暂不可用')
      await props.submitDocument(document, [...mentionUserIds.value], mentionAllRequested.value, fileSubmission.signal)
      if (props.contextKey !== context) return
      clearSentText()
      return
    } catch (error) {
      if (props.contextKey === context) fileError.value = error instanceof Error ? error.message : '发送失败，请重试'
      return
    } finally {
      submittingFile.value = false
      fileSubmission = null
    }
  } else {
    emit('send', trimmed, [...mentionUserIds.value], mentionAllRequested.value)
  }
  clearSentText()
}

function clearSentText(): void {
  text.value = ''
  editor.value?.setText('')
  releaseFiles()
  mentionUserIds.value = []
  mentionAllRequested.value = false
  if (contextRoom.value) clearDraft(contextRoom.value.kind, contextRoom.value.id)
  // #339①：发送期间输入区 disabled（busy）会按 HTML 规范强制失焦——busy 解除后把焦点还给输入区，
  // 连续聊天零点击。TipTap focus() 自带光标归位（末尾）。
  editor.value?.focus()
}

function insertEmoji(emoji: string): void {
  editor.value?.insertText(emoji)
  emojiOpen.value = false
}

// ---------- 本地附件：只有点击发送后才上传 ----------
const fileInput = ref<HTMLInputElement | null>(null)
function pickFile(): void { fileInput.value?.click() }
function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement
  addFiles(Array.from(input.files ?? []))
  input.value = ''
}
function addFiles(files: File[]): void {
  if (busy.value || props.disabled) return
  const count = documentParts.value.filter(part => part.type === 'attachment').length
  if (count + files.length > 10) { fileError.value = '一条消息最多添加 10 个附件'; return }
  fileError.value = ''
  for (const file of files) {
    const id = crypto.randomUUID()
    const image = file.type.startsWith('image/')
    const src = image ? URL.createObjectURL(file) : ''
    draftFiles.set(id, file)
    if (src) draftUrls.set(id, src)
    editor.value?.insertAttachment({ id, src, name: file.name, image })
  }
}

// ---------- 语音录制 ----------

const recorder = ref<VoiceRecorder | null>(null)
const recording = ref(false)
/** 挂载时探测一次（运行时失败由 start 的 catch 兑现为提示）。 */
const recordUnsupported = ref(!isVoiceSupported())
const recordElapsedMs = ref(0)
let recordTick: ReturnType<typeof setInterval> | null = null
let recordStartedAt = 0

function startRecording(): void {
  if (recording.value || props.disabled) return
  const instance = createVoiceRecorder()
  recorder.value = instance
  instance
    .start()
    .then(() => {
      recording.value = true
      recordStartedAt = Date.now()
      recordTick = setInterval(() => {
        recordElapsedMs.value = Date.now() - recordStartedAt
      }, 200)
    })
    .catch(() => {
      // 运行时失败（权限拒绝等）：不进入录制态即可；重按 Mic 可重试
    })
}

async function stopRecording(): Promise<void> {
  const instance = recorder.value
  if (!instance || !recording.value) return
  const result = await instance.stop()
  teardownRecording()
  emit('send-voice', result)
}

function cancelRecording(): void {
  recorder.value?.cancel()
  teardownRecording()
}

function teardownRecording(): void {
  if (recordTick !== null) {
    clearInterval(recordTick)
    recordTick = null
  }
  recording.value = false
  recordElapsedMs.value = 0
  recorder.value = null
}

const recordLabel = computed(() => formatVoiceDuration(recordElapsedMs.value))

// ---------- contextKey：草稿切换 + 录制复位 ----------

const contextRoom = computed<{ kind: string; id: number } | null>(() => {
  const dot = props.contextKey.indexOf('.')
  if (dot <= 0) return null
  const kind = props.contextKey.slice(0, dot)
  const id = Number(props.contextKey.slice(dot + 1))
  return Number.isNaN(id) ? null : { kind, id }
})

// #339①：发送期间输入区 disabled（busy）会按 HTML 规范强制失焦——busy 解除后把焦点还给输入区，
// 连续聊天零点击。父层 sending 置位发生在 emit('send') 之后（子组件同步 return 前还看不到），
// 单在 sendText 里 refocus 会被随后的 disable 抢走——所以监听 busy 下降沿（覆盖所有 busy 转换）。
// TipTap focus() 自带光标归位（末尾）；jsdom 下 view.dom.focus 兑底。
watch(busy, (now, was) => {
  if (was && !now) editor.value?.focus()
})

// #339② 吞入段：发送瞬间（busy 上升沿）composer 本体「吞下」消息——快速缩小淡出一瞬
// （150ms=duration-fast），随后类自动摘除回弹。真实浏览器才有观感；reduced-motion 全局禁用。
const swallowing = ref(false)
let swallowTimer: ReturnType<typeof setTimeout> | null = null
watch(busy, (now, was) => {
  if (!was && now) {
    swallowing.value = true
    if (swallowTimer) clearTimeout(swallowTimer)
    swallowTimer = setTimeout(() => { swallowing.value = false }, 260)
  }
})
onBeforeUnmount(() => { if (swallowTimer) clearTimeout(swallowTimer) })

defineExpose({ /** #347 右键头像 @ 的外部插入入口（父层 App.vue 调用）。 */ insertMention })

watch(
  contextRoom,
  (room, previous) => {
  if (previous?.kind === room?.kind && previous?.id === room?.id) return
  fileSubmission?.abort()
  if (recording.value) cancelRecording()
  releaseFiles()
  fileError.value = ''
  emojiOpen.value = false
  if (room) {
    // #347 治本：草稿按结构化 part 恢复——mention chip 与 @all 标记可完整往返。
    const parts = loadDraft(room.kind, room.id)
    documentParts.value = parts
    text.value = parts.map((part) => (part.type === 'text' ? part.text : part.type === 'mention' ? `@${part.username}` : '\uFFFC')).join('')
    syncMentionsFromText(text.value, parts.filter(part => part.type === 'mention').map(part => part.id))
    mentionAllRequested.value = parts.some(part => part.type === 'mention' && part.username === MENTION_ALL_NAME)
    editor.value?.setParts(parts)
    return
  }
  text.value = ''
  documentParts.value = []
  mentionUserIds.value = []
  mentionAllRequested.value = false
  editor.value?.setText('')
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  releaseFiles()
  fileSubmission?.abort()
  if (recording.value) cancelRecording()
})

// ---------- 回复条 ----------

/** 引文：取 content 第一行，超 60 字省略；纯附件消息回退附件名（与消息气泡引用块同源）。 */
const replyPreview = computed(() => replyPreviewOf(props.replyTo) ?? '')
</script>

<template>
  <div class="composer" :class="{ 'composer-swallow': swallowing }" data-test="composer">
    <!-- 回复条：发言人灰字一行 + 引文第一行 -->
    <div v-if="replyTo" class="composer-reply" data-test="reply-bar">
      <span class="composer-reply-text">
        <span class="composer-reply-author" data-test="reply-author">{{ replyAuthorOf(replyTo) }}</span>
        <span class="composer-reply-quote" data-test="reply-preview">{{ replyPreview }}</span>
      </span>
      <button
        type="button"
        class="composer-icon-btn"
        data-test="cancel-reply"
        aria-label="取消回复"
        @click="emit('cancel-reply')"
      >
        <X :size="16" aria-hidden="true" />
      </button>
    </div>

    <p v-if="fileError" role="alert" class="composer-error">{{ fileError }}</p>

    <!-- @选择浮层：@所有人 置顶（仅群主可见），其后是联系人候选 -->
    <div v-if="mentionMenuOpen && mentionItemCount > 0" class="composer-mentions" data-test="mention-menu" role="listbox" aria-label="提及候选人">
      <button
        v-if="mentionHasAll"
        type="button"
        class="composer-mention-item"
        :class="{ 'composer-mention-item-active': mentionActiveIndex === 0 }"
        role="option"
        :aria-selected="mentionActiveIndex === 0"
        data-test="mention-option-all"
        @mousedown.prevent="applyMentionAll"
        @mousemove="mentionActiveIndex = 0"
      >
        <span class="composer-mention-name">@所有人</span>
        <span class="composer-mention-username">全体成员</span>
      </button>
      <button
        v-for="(contact, index) in mentionCandidates"
        :key="contact.id"
        type="button"
        class="composer-mention-item"
        :class="{ 'composer-mention-item-active': index + (mentionHasAll ? 1 : 0) === mentionActiveIndex }"
        role="option"
        :aria-selected="index + (mentionHasAll ? 1 : 0) === mentionActiveIndex"
        :data-test="`mention-option-${contact.username}`"
        @mousedown.prevent="applyMention(contact)"
        @mousemove="mentionActiveIndex = index + (mentionHasAll ? 1 : 0)"
      >
        <span class="composer-mention-name">{{ contact.displayName }}</span>
        <span v-if="mentionHandle(contact)" class="composer-mention-username">@{{ mentionHandle(contact) }}</span>
      </button>
    </div>

    <!-- 录制条 -->
    <div v-if="recording" class="composer-recording" data-test="recording-bar" role="status" :aria-label="`正在录音 ${recordLabel}`">
      <span class="composer-recording-dot" aria-hidden="true" />
      <span class="composer-recording-time" data-test="recording-time">{{ recordLabel }}</span>
      <button type="button" class="composer-icon-btn" data-test="record-stop" aria-label="停止并发送" @click="stopRecording">
        <Square :size="16" aria-hidden="true" />
      </button>
      <button type="button" class="composer-icon-btn" data-test="record-cancel" aria-label="取消录音" @click="cancelRecording">
        <X :size="16" aria-hidden="true" />
      </button>
    </div>

    <!-- 主输入行 -->
    <div class="composer-row">
      <div class="composer-emoji-wrap">
        <button
          type="button"
          class="composer-icon-btn"
          data-test="emoji-toggle"
          aria-label="插入表情"
          :aria-expanded="emojiOpen"
          :disabled="disabled || recording || busy"
          @click="emojiOpen = !emojiOpen"
        >
          <Smile :size="18" aria-hidden="true" />
        </button>
        <UCard v-if="emojiOpen" padding="none" class="composer-emoji-popover" data-test="emoji-picker" role="grid" aria-label="表情">
          <button
            v-for="emoji in COMMON_EMOJI"
            :key="emoji"
            type="button"
            class="composer-emoji-item"
            role="gridcell"
            :aria-label="`插入${emoji}`"
            @click="insertEmoji(emoji)"
          >{{ emoji }}</button>
        </UCard>
      </div>
      <button
        type="button"
        class="composer-icon-btn"
        data-test="attach-file"
        aria-label="附加文件"
        :disabled="disabled || recording || busy"
        @click="pickFile"
      >
        <Paperclip :size="18" aria-hidden="true" />
      </button>
      <input ref="fileInput" type="file" multiple class="composer-file-input" aria-hidden="true" tabindex="-1" @change="onFileChange" />

      <URichInput
        ref="editor"
        :initial-text="text"
        :initial-parts="documentParts"
        :placeholder="placeholder"
        :disabled="disabled || busy"
        @change="onDocumentChange"
        @files="addFiles"
        @keydown="onKeydown"
        @compositionstart="composing = true"
        @compositionend="composing = false"
      />

      <button
        v-if="!recording && !hasAttachments && text.trim().length === 0"
        type="button"
        class="composer-icon-btn"
        data-test="record-start"
        aria-label="开始录音"
        :disabled="disabled || busy || recordUnsupported"
        :title="recordUnsupported ? '当前浏览器不支持语音录制' : undefined"
        @click="startRecording"
      >
        <Mic :size="18" aria-hidden="true" />
      </button>
      <UButton
        v-show="text.trim().length > 0 || hasAttachments"
        variant="primary"
        size="sm"
        type="button"
        class="composer-send-btn"
        data-test="send"
        aria-label="发送消息"
        :disabled="!sendable"
        @click="sendText"
      >
        <SendHorizontal :size="18" aria-hidden="true" />
      </UButton>
    </div>
  </div>
</template>

<style scoped>
.composer {
  /* @选择浮层的定位锚（Composer.vue 模板里浮层与 .composer-row 同级）：
     没有 relative 时 absolute 一路找到初始包含块，bottom:100% 把浮层推出视口顶（真机不可见，jsdom 测不出）。 */
  position: relative;
  border-top: 1px solid var(--unself-color-border);
  padding: var(--unself-space-2) var(--unself-space-3) var(--unself-space-3);
  background: var(--unself-color-bg);
}
.composer-row {
  position: relative;
  display: flex;
  align-items: flex-end;
  gap: var(--unself-space-1);
  padding: 0;
}
.composer-emoji-wrap {
  position: relative;
}
.composer-emoji-popover {
  position: absolute;
  z-index: 2;
  bottom: calc(100% + var(--unself-space-3));
  left: 0;
  display: grid;
  grid-template-columns: repeat(8, minmax(2rem, 1fr));
  gap: var(--unself-space-1);
  width: min(20rem, calc(100vw - 2rem));
  max-height: 14rem;
  overflow-y: auto;
  padding: var(--unself-space-2);
  box-shadow: var(--unself-shadow-pop);
}
.composer-emoji-item {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--unself-touch-target);
  min-height: var(--unself-touch-target);
  border: 0;
  border-radius: var(--unself-radius-sm);
  background: transparent;
  font-size: 1.25rem;
  cursor: pointer;
}
.composer-emoji-item:hover,
.composer-emoji-item:focus-visible {
  background: var(--unself-color-surface-hover);
}
.composer-error { color: var(--unself-color-text-secondary); font-size: var(--unself-font-size-sm); }
.composer-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  min-width: 40px;
  min-height: 40px;
  border: none;
  border-radius: var(--unself-radius-full);
  background: transparent;
  color: var(--unself-color-text-secondary);
  cursor: pointer;
  transition: background-color var(--unself-duration-fast) var(--unself-ease-out);
}
.composer-icon-btn:hover:not(:disabled) {
  background: var(--unself-color-surface-hover);
  color: var(--unself-color-text);
}
.composer-icon-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.composer-icon-btn:focus-visible,
.composer-send-btn:focus-visible,
.composer-mention-item:focus-visible {
  outline: var(--unself-focus-ring);
  outline-offset: 1px;
}
.composer-send-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  min-width: 40px;
  min-height: 40px;
  padding: 0;
  border: 0;
  border-radius: var(--unself-radius-full);
  background: var(--unself-color-primary);
  color: var(--unself-color-bg);
  cursor: pointer;
  transition:
    background-color var(--unself-duration-fast) var(--unself-ease-out),
    transform var(--unself-duration-fast) var(--unself-ease-out);
}
.composer-send-btn:hover:not(:disabled) {
  background: var(--unself-color-primary-hover);
}
.composer-send-btn:active:not(:disabled) {
  transform: scale(0.95);
}
.composer-send-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.composer-file-input {
  display: none;
}
.composer-reply {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  margin-bottom: var(--unself-space-2);
  padding: var(--unself-space-2) var(--unself-space-3);
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-sm);
  background: var(--unself-color-surface);
}
.composer-reply-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
}
.composer-reply-author {
  display: block;
  font-size: var(--unself-font-size-xs);
  color: var(--unself-color-text-tertiary);
  margin-bottom: 1px;
}
.composer-reply-quote {
  display: block;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-text-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
}
.composer-mentions {
  position: absolute;
  bottom: 100%;
  left: var(--unself-space-3);
  right: var(--unself-space-3);
  /* 盖过消息流（气泡自带层叠上下文）；对齐 emoji 弹层的写法 */
  z-index: 2;
  max-height: 240px;
  overflow-y: auto;
  border: 1px solid var(--unself-color-border);
  border-radius: var(--unself-radius-md);
  background: var(--unself-color-bg);
  box-shadow: var(--unself-shadow-pop);
}
.composer-mention-item {
  display: flex;
  align-items: center;
  gap: var(--unself-space-2);
  width: 100%;
  padding: var(--unself-space-2) var(--unself-space-3);
  border: none;
  background: transparent;
  color: var(--unself-color-text);
  font-size: var(--unself-font-size-sm);
  text-align: left;
  cursor: pointer;
}
.composer-mention-item-active {
  background: var(--unself-color-surface);
}
.composer-mention-name {
  font-weight: 500;
}
.composer-mention-username {
  color: var(--unself-color-text-tertiary);
}
.composer-recording {
  display: flex;
  align-items: center;
  gap: var(--unself-space-3);
  padding: var(--unself-space-2) var(--unself-space-3);
  border-bottom: 1px solid var(--unself-color-border);
  background: var(--unself-color-danger-soft);
}
.composer-recording-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--unself-radius-full);
  background: var(--unself-color-danger);
}
.composer-recording-time {
  font-variant-numeric: tabular-nums;
  font-size: var(--unself-font-size-sm);
  color: var(--unself-color-danger);
}

/* #339② 吞入段：发送瞬间 composer 把消息「吞」进去——快速缩淡一瞬后回弹（不是消失：
   只到 0.96/半透明，不影响连续输入的可用性）。时长/缩放出契约 tokens。 */
.composer-swallow {
  animation: composer-swallow var(--unself-duration-fast) var(--unself-ease-out);
}
@keyframes composer-swallow {
  30% { opacity: 0.35; transform: scale(0.92) translateY(var(--unself-motion-lift-y)); }
  100% { opacity: 1; transform: none; }
}
</style>
