import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Menu } from '../types'

/*
 * switchyard-model-claude: local LLM endpoints (llama.cpp, vLLM, any server that speaks the
 * Anthropic Messages API on /v1/messages) as Claude Code models.
 *
 * Principle: nothing that touches authentication changes in the process environment.
 * The claude.ai login stays active (voice, web search). The mod only intercepts the
 * inference requests the engine sends (http.fetch event, origin "engine") and only
 * rewrites those whose model is a local-* alias. The OAuth token is never sent to the
 * local server.
 */

type Api = any

// Interactive /endpoint menu: one pane and its state (mode, last answer, confirmation, redraw counter)
const PANE = 'endpoints'
const menu = atom(
  { plugin: 'switchyard-model-claude', key: 'menu' } as const,
  { mode: 'list', sel: '', msg: '', confirm: '', tick: 0 } satisfies Menu,
  { shape: 'menu-2' },
)

type ModelInfo = {
  id: string
  alias: string
  label: string
  description: string
  ctx?: number
}

type Endpoint = {
  name: string
  url: string
  key?: string
  enabled: boolean
  models: ModelInfo[]
  refreshedAt?: number
  error?: string
  // Forced context window (tokens), for when /v1/models does not report it or you want to cap it
  ctxOverride?: number
}

type Prefs = {
  // Side requests (titles, summaries, Haiku subagents...) follow the active local model
  captureBackground: boolean
  // Claude model that runs the real server-side web search while the session is on a local model
  webSearchModel: string
  // Inference request log (routing decision, never the message content)
  debug?: boolean
  // MCP tools sent to the local model: auto (all if the window is >= 200k, none otherwise), all, none, or a regex on the name
  mcpTools?: string
  // Write the "Local" rows into modelPicker (settings.json): on by default, off removes them
  picker?: boolean
}

type Stored = { endpoints: Endpoint[]; prefs: Prefs }

type RawModel = { id: string; ctx?: number; description: string; owner?: string }

const PREFIX = 'local-'
const DEFAULT_PREFS: Prefs = { captureBackground: true, webSearchModel: 'claude-haiku-5-5' }
const CACHE_MS = 5000

// Only these top-level fields go to a local server: the rest (metadata, data_flow, thread,
// diagnostics, context_management, output_config, safeguards...) is specific to Anthropic's API or identifies the account.
const ALLOWED_TOP = [
  'model',
  'messages',
  'system',
  'tools',
  'tool_choice',
  'max_tokens',
  'temperature',
  'top_p',
  'top_k',
  'stop_sequences',
  'stream',
  'thinking',
]

// Claude model that renders the auto-mode security classifier's verdict (its requests never go to the local model)
const GUARD_MODEL = 'claude-sonnet-5-5'

let cache: { at: number; data: Stored } | null = null
let appliedCtx: number | undefined
// Characters per token, measured on the local server's responses (a Claude Code request's JSON runs around 4)
let charsPerToken = 3.6
let lastBodyChars = 0
// Tool weight per MCP server in the last main request seen (for /endpoint tools)
let toolStats: { at: number; model: string; perServer: Record<string, { count: number; chars: number }>; systemChars: number; messagesChars: number } | null = null
let incrementalOff = false
// Last non-local model used in the main session: the one we go back to when the local model disappears
let lastClaude: string | undefined

// ---------------------------------------------------------------- storage

async function load($: Api): Promise<Stored> {
  const now = (await $.clock.now()) as number
  if (cache && now - cache.at < CACHE_MS) return cache.data
  const raw = (await $.store.get('state')) as Partial<Stored> | undefined
  const data: Stored = {
    endpoints: raw?.endpoints ?? [],
    prefs: { ...DEFAULT_PREFS, ...(raw?.prefs ?? {}) },
  }
  cache = { at: now, data }
  return data
}

async function save($: Api, data: Stored): Promise<void> {
  cache = { at: (await $.clock.now()) as number, data }
  await $.store.set('state', data)
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function aliasOf(epName: string, modelId: string): string {
  return (PREFIX + slug(epName) + '-' + slug(modelId)).slice(0, 90)
}

function findTarget(data: Stored, alias: string): { ep: Endpoint; m: ModelInfo } | undefined {
  if (!alias.startsWith(PREFIX)) return undefined
  for (const ep of data.endpoints) {
    if (!ep.enabled) continue
    for (const m of ep.models) if (m.alias === alias) return { ep, m }
  }
  return undefined
}

async function debugLog($: Api, data: Stored, line: unknown): Promise<void> {
  if (!data.prefs.debug) return
  try {
    const path = (await configDir($)) + '/switchyard-debug.log'
    const old = (await $.fs.exists(path)) ? ((await $.fs.read(path)) as string) : ''
    const keep = old.length > 200_000 ? old.slice(-100_000) : old
    await $.fs.write(path, keep + JSON.stringify(line) + '\n')
  } catch {
    /* not important */
  }
}

function describeRequest(body: any): any {
  return {
    model: body?.model,
    stream: body?.stream,
    maxTokens: body?.max_tokens,
    tools: Array.isArray(body?.tools) ? body.tools.map((t: any) => t?.type ?? t?.name).slice(0, 30) : 0,
    toolChoice: body?.tool_choice?.type,
    system: Array.isArray(body?.system)
      ? body.system.map((b: any) => String(b?.text ?? '').slice(0, 90))
      : typeof body?.system === 'string'
        ? [body.system.slice(0, 90)]
        : [],
    messages: Array.isArray(body?.messages) ? body.messages.length : 0,
    safeguards: body?.safeguards ? JSON.stringify(body.safeguards).slice(0, 300) : undefined,
    thinking: body?.thinking?.type,
    last: Array.isArray(body?.messages)
      ? body.messages.slice(-2).map((m: any) => ({
          role: m?.role,
          text: (typeof m?.content === 'string'
            ? m.content
            : (m?.content ?? []).map((b: any) => b?.text ?? b?.type + ':' + (b?.name ?? '')).join(' | ')
          ).slice(0, 220),
        }))
      : [],
    thread: body?.thread === undefined ? undefined : JSON.stringify(body.thread).slice(0, 400),
    dataFlow: body?.data_flow === undefined ? undefined : JSON.stringify(body.data_flow).slice(0, 200),
    diagnostics: body?.diagnostics === undefined ? undefined : JSON.stringify(body.diagnostics).slice(0, 300),
    keys: Object.keys(body ?? {}),
  }
}

// ---------------------------------------------------------------- discovery

function fmtCtx(n?: number): string {
  if (!n) return ''
  if (n >= 1_000_000) return Math.round(n / 1_048_576) + 'M'
  return Math.round(n / 1000) + 'k'
}

function readModels(json: any): RawModel[] {
  const list: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : []
  const seen = new Set<string>()
  const out: RawModel[] = []
  for (const m of list) {
    const id = typeof m?.id === 'string' ? m.id : typeof m?.name === 'string' ? m.name : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const meta = m.meta ?? {}
    const ctx = Number(
      meta.n_ctx ?? meta.n_ctx_train ?? m.max_model_len ?? m.context_length ?? m.context_window ?? m.max_context_length ?? 0,
    )
    const parts: string[] = []
    if (m.owned_by) parts.push(String(m.owned_by))
    if (ctx) parts.push('ctx ' + fmtCtx(ctx))
    const params = Number(meta.n_params ?? 0)
    const idSize = /(\d+(?:\.\d+)?)\s*[bB](?![a-z])/.exec(id)
    if (params) parts.push(Math.round(params / 1e9) + 'B params')
    else if (idSize) parts.push(idSize[1] + 'B')
    const bytes = Number(meta.size ?? 0)
    if (bytes) parts.push((bytes / 1073741824).toFixed(1) + ' GB')
    const st = m.status?.value
    if (typeof st === 'string') parts.push(st)
    if (m.asleep === true) parts.push('asleep')
    out.push({ id, ctx: ctx || undefined, description: parts.join(' · '), owner: m.owned_by })
  }
  return out
}

async function fetchModels($: Api, ep: Pick<Endpoint, 'url' | 'key'>): Promise<{ raws?: RawModel[]; error?: string }> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (ep.key) {
    headers['authorization'] = 'Bearer ' + ep.key
    headers['x-api-key'] = ep.key
  }
  try {
    const r = await $.http.fetch(ep.url + '/v1/models', { headers, timeoutMs: 4000 })
    if (!r.ok) return { error: 'HTTP ' + r.status }
    const raws = readModels(JSON.parse(r.text))
    if (!raws.length) return { error: 'no model in /v1/models' }
    // llama.cpp: /v1/models reports the server's total context, but one request only gets one slot's context
    // (total / number of slots, unless the KV cache is unified). /props gives that per-slot context: keep the smaller one.
    try {
      const p = await $.http.fetch(ep.url + '/props', { headers, timeoutMs: 3000 })
      if (p.ok) {
        const props = JSON.parse(p.text)
        const slotCtx = Number(props?.default_generation_settings?.n_ctx ?? 0)
        const slots = Number(props?.total_slots ?? 0)
        for (const r of raws) {
          if (slotCtx > 0 && (!r.ctx || slotCtx < r.ctx)) {
            r.ctx = slotCtx
            r.description = r.description.replace(/ctx \S+/, 'ctx ' + fmtCtx(slotCtx) + ' per slot')
          }
          if (slots > 1) r.description += ' · ' + slots + ' slots'
        }
      }
    } catch {
      /* not a llama.cpp server: keep what /v1/models reports */
    }
    return { raws }
  } catch (err: any) {
    return { error: String(err?.message ?? err).slice(0, 120) }
  }
}

function applyModels(ep: Endpoint, raws: RawModel[]): void {
  ep.models = raws.map((r) => ({
    id: r.id,
    alias: aliasOf(ep.name, r.id),
    label: 'Local · ' + ep.name + ' · ' + r.id,
    description: (r.description || 'local model') + (ep.ctxOverride ? ' · forced ctx ' + fmtCtx(ep.ctxOverride) : ''),
    ctx: ep.ctxOverride ?? r.ctx,
  }))
}

// ---------------------------------------------------------------- environment

async function configDir($: Api): Promise<string> {
  const custom = await $.env.get('CLAUDE_CONFIG_DIR')
  if (custom) return custom
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
  return home + '/.claude'
}

// Claude Code only reads modelPicker from settings (user, managed, --settings), never from a mod: to make the local
// models appear in /model, we write our rows into ~/.claude/settings.json. Only rows whose model starts with "local-"
// are ours; the user's other settings and rows are left alone.
// /endpoint set picker off removes them all and stops writing.
async function syncPicker($: Api, data: Stored): Promise<string | undefined> {
  const path = (await configDir($)) + '/settings.json'
  let obj: any = {}
  if (await $.fs.exists(path)) {
    // a leading BOM (Windows editors) is not valid JSON: ignore it
    const text = ((await $.fs.read(path)) as string).replace(/^\uFEFF/, '')
    try {
      obj = text.trim() ? JSON.parse(text) : {}
    } catch {
      return "settings.json is unreadable: the /model list was not updated"
    }
  }
  const before = JSON.stringify(obj)
  const rows =
    data.prefs.picker === false
      ? []
      : data.endpoints
          .filter((e) => e.enabled)
          .flatMap((ep) => ep.models.map((m) => ({ model: m.alias, label: m.label, description: m.description })))
  const mp: any = obj.modelPicker && typeof obj.modelPicker === 'object' ? obj.modelPicker : {}
  const kept = (Array.isArray(mp.options) ? mp.options : []).filter(
    (o: any) => !(typeof o?.model === 'string' && o.model.startsWith(PREFIX)),
  )
  const options = [...kept, ...rows]
  if (options.length) {
    obj.modelPicker = { ...mp, options }
  } else if (obj.modelPicker) {
    delete mp.options
    if (Object.keys(mp).length) obj.modelPicker = mp
    else delete obj.modelPicker
  }
  if (JSON.stringify(obj) === before) return undefined
  await $.fs.write(path, JSON.stringify(obj, null, 2) + '\n')
  return undefined
}

// ---------------------------------------------------------------- request conversion

function systemText(body: any): string {
  if (typeof body?.system === 'string') return body.system
  if (Array.isArray(body?.system)) return body.system.map((b: any) => String(b?.text ?? '')).join('\n')
  return ''
}

// Auto-mode security classifier: it allows or blocks tool calls, and it stays on Claude
function isGuardRequest(body: any): boolean {
  return systemText(body).includes('You are a security monitor for autonomous AI coding agents')
}

function jsonAnswer(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { 'content-type': 'application/json' },
    text: JSON.stringify(body),
  }
}

function apiError(type: string, message: string) {
  return { type: 'error', error: { type, message } }
}

function cleanBlock(b: any): any {
  if (!b || typeof b !== 'object') return b
  const { cache_control, ...rest } = b
  void cache_control
  return rest
}

// Messages go out as Claude Code builds them (including a mid-conversation "system" role: if the
// server's chat template rejects it, the template has to handle it). Only Anthropic-specific bits are removed.
function normalizeMessages(msgs: any[]): any[] {
  return msgs.map((m) => {
    if (typeof m.content === 'string') return m
    const content = (m.content ?? []).filter((b: any) => b?.type !== 'redacted_thinking').map(cleanBlock)
    return { ...m, content }
  })
}

function convert(body: any, m: ModelInfo, prefs: Prefs): { body: any; est: number; chars: number } {
  const out: any = {}
  for (const k of ALLOWED_TOP) if (body[k] !== undefined) out[k] = body[k]
  out.model = m.id
  if (out.thinking?.type === 'adaptive') delete out.thinking
  if (Array.isArray(out.system)) {
    out.system = out.system
      .filter((b: any) => !(typeof b?.text === 'string' && b.text.startsWith('x-anthropic-billing-header')))
      .map(cleanBlock)
  }
  if (Array.isArray(out.tools)) {
    const mode = prefs.mcpTools ?? 'auto'
    const keepAllMcp = mode === 'all' || (mode === 'auto' && (m.ctx ?? 0) >= 200_000)
    let mcpRx: RegExp | null = null
    if (mode !== 'auto' && mode !== 'all' && mode !== 'none') {
      try {
        mcpRx = new RegExp(mode)
      } catch {
        mcpRx = null
      }
    }
    const tools = out.tools
      .filter((t: any) => !t?.type || t.type === 'custom')
      .filter((t: any) => !String(t?.name ?? '').startsWith('mcp__') || keepAllMcp || (mcpRx !== null && mcpRx.test(t.name)))
      .map((t: any) => {
        const { cache_control, defer_loading, strict, eager_input_streaming, ...rest } = t
        void cache_control
        void defer_loading
        void strict
        void eager_input_streaming
        return rest
      })
    if (tools.length) out.tools = tools
    else {
      delete out.tools
      delete out.tool_choice
    }
  }
  out.messages = normalizeMessages(Array.isArray(out.messages) ? out.messages : [])
  const chars = JSON.stringify(out).length
  const est = Math.ceil(chars / charsPerToken)
  if (typeof out.max_tokens === 'number' && m.ctx) {
    out.max_tokens = Math.min(out.max_tokens, Math.max(64, m.ctx - est - 128))
  }
  if (out.thinking?.budget_tokens && out.thinking.budget_tokens >= (out.max_tokens ?? Infinity)) delete out.thinking
  return { body: out, est, chars }
}

// ---------------------------------------------------------------- engine environment

// Two engine settings depend on the active model, and neither touches authentication (voice and web search stay intact):
//  - the context window: the engine assumes 1M tokens for an unknown model id, which would prevent autocompaction.
//    CLAUDE_CODE_MAX_CONTEXT_TOKENS is ignored for Claude models, so there is no need to remove it.
//  - the incremental request body: with Anthropic's API the engine only sends the new messages ("thread" field)
//    and the server remembers the rest. A local server is stateless: this is turned off while a local model is active.
async function syncEnv($: Api, model: string): Promise<void> {
  const data = await load($)
  const t = findTarget(data, model)
  if (t) {
    if (!incrementalOff) {
      incrementalOff = true
      await $.store.set('incrementalOff', true)
      await $.env.set('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS', '1')
    }
    const ctx = t.m.ctx
    if (ctx && ctx !== appliedCtx) {
      appliedCtx = ctx
      await $.env.set('CLAUDE_CODE_MAX_CONTEXT_TOKENS', String(ctx))
    }
    return
  }
  // Back on a Claude model: give the engine its incremental mode back
  if (incrementalOff || (await $.store.get('incrementalOff'))) {
    incrementalOff = false
    await $.store.delete('incrementalOff')
    await $.env.set('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS', undefined)
  }
}

// ---------------------------------------------------------------- back to Claude

// Switch as if the user had typed /model <name>, through $.command.run (prompt.submit refuses text starting with "/").
// Deferred a moment: called from a command.run hook it would wait on the turn that hook holds.
// On failure, the cause is shown and logged.
function switchModel($: Api, target: string): void {
  $.clock.after(150, () => {
    $.command.run({ command: 'model', args: target }).catch((err: unknown) => {
      const why = err instanceof Error ? err.message : String(err)
      $.ui.toast('Switch refused: ' + why.slice(0, 140) + ' - type /model ' + target)
      void load($).then((d) => debugLog($, d, 'switchModel ' + target + ' : ' + why))
    })
  })
}

// Is the active model one of the given list? If so, switch back live to the previous model (or the default).
async function fallbackIfActive($: Api, gone: ModelInfo[], why: string): Promise<boolean> {
  let current: string
  try {
    current = await $.session.model()
  } catch {
    return false
  }
  if (!gone.some((m) => m.alias === current)) return false
  const target = lastClaude ?? 'default'
  switchModel($, target)
  $.ui.toast('switchyard: ' + why + ', back on ' + (lastClaude ?? 'the default model'))
  return true
}

// ---------------------------------------------------------------- refresh

async function refreshOne($: Api, ep: Endpoint): Promise<boolean> {
  const res = await fetchModels($, ep)
  const now = (await $.clock.now()) as number
  const before = JSON.stringify([ep.models, ep.error])
  ep.refreshedAt = now
  if (res.raws) {
    ep.error = undefined
    applyModels(ep, res.raws)
  } else {
    ep.error = res.error
  }
  return JSON.stringify([ep.models, ep.error]) !== before
}

async function refreshAll($: Api, only?: string): Promise<{ changed: boolean; failed: string[] }> {
  const data = await load($)
  const beforeModels = data.endpoints.flatMap((e) => (e.enabled ? e.models : []))
  let changed = false
  const failed: string[] = []
  await Promise.all(
    data.endpoints
      .filter((e) => e.enabled && (!only || e.name === only))
      .map(async (ep) => {
        if (await refreshOne($, ep)) changed = true
        if (ep.error) failed.push(ep.name + ' (' + ep.error + ')')
      }),
  )
  await save($, data)
  if (changed) {
    await syncPicker($, data)
    const nowAliases = new Set(data.endpoints.flatMap((e) => (e.enabled ? e.models.map((m) => m.alias) : [])))
    await fallbackIfActive($, beforeModels.filter((m) => !nowAliases.has(m.alias)), 'model gone from the server')
  }
  return { changed, failed }
}

// ---------------------------------------------------------------- /endpoint command

const HELP = [
  '/endpoint: local models (servers compatible with the Anthropic Messages API: llama.cpp, vLLM...)',
  '',
  '  /endpoint add <url> [name] [--key KEY]  add a server and read its models from /v1/models',
  '  /endpoint list                          list servers and their models',
  '  /endpoint use <name|alias>              switch live to a local model (same as /model)',
  '  /endpoint use claude                    go back to the default Claude model',
  '  /endpoint disable|enable <name>         disable or re-enable a server',
  '  /endpoint remove <name>                 remove a server',
  '  /endpoint refresh [name]                re-read /v1/models',
  '  /endpoint tools                         weight of the prompt, messages and each MCP server (what eats the context)',
  '  /endpoint set background on|off         side requests (titles, subagents) on the local model',
  '  /endpoint set websearch <model>         Claude model that runs web search',
  '  /endpoint set ctx <name> <64k|auto>     force a server\'s context window (autocompaction follows it)',
  '  /endpoint set tools auto|all|none|REGEX MCP tools sent to the local model (auto: all if window >= 200k, none otherwise)',
  '  /endpoint set picker on|off             write or remove the "Local" rows of /model in settings.json',
  '',
  'Models appear in /model ("Local · ..." rows written to settings.json); /endpoint set picker off removes them.',
].join('\n')

function normalizeUrl(s: string): string | undefined {
  let u = s.trim()
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u
  try {
    const p = new URL(u)
    const path = p.pathname.replace(/\/+$/, '').replace(/\/models$/, '').replace(/\/v1$/, '')
    return p.origin + path
  } catch {
    return undefined
  }
}

function parseArgs(tokens: string[]): { pos: string[]; flags: Record<string, string> } {
  const pos: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? ''
    if (t.startsWith('--')) {
      const eq = t.indexOf('=')
      if (eq > 0) flags[t.slice(2, eq)] = t.slice(eq + 1)
      else flags[t.slice(2)] = tokens[++i] ?? ''
    } else pos.push(t)
  }
  return { pos, flags }
}

function uniqueName(data: Stored, wanted: string): string {
  const base = slug(wanted) || 'local'
  let name = base
  let n = 2
  while (data.endpoints.some((e) => e.name === name)) name = base + '-' + n++
  return name
}

function ago(ms?: number, now?: number): string {
  if (!ms || !now) return 'never'
  const s = Math.max(0, Math.round((now - ms) / 1000))
  return s < 90 ? s + ' s' : Math.round(s / 60) + ' min'
}

function render(data: Stored, current: string, now: number): string {
  if (!data.endpoints.length) return 'No endpoint yet. Add one: /endpoint add http://host:port'
  const lines = ['Local endpoints · current model: ' + current, '']
  data.endpoints.forEach((ep, i) => {
    lines.push(
      (i + 1) + '. ' + (ep.enabled ? '●' : '○') + ' ' + ep.name + '  ' + ep.url + (ep.key ? '  (key)' : '') +
        '  · read ' + ago(ep.refreshedAt, now) + ' ago' + (ep.enabled ? '' : '  · DISABLED') + (ep.error ? '  · ERROR: ' + ep.error : ''),
    )
    for (const m of ep.models) lines.push('     ' + m.id + '  →  ' + m.alias + (m.description ? '  · ' + m.description : ''))
    if (!ep.models.length) lines.push('     (no known model)')
  })
  return lines.join('\n')
}

async function runCommand($: Api, args: string): Promise<string> {
  const tokens = args.trim().split(/\s+/).filter(Boolean)
  const sub = (tokens.shift() ?? 'list').toLowerCase()
  const data = await load($)
  const now = (await $.clock.now()) as number
  const find = (name?: string) => data.endpoints.find((e) => e.name === slug(name ?? '') || e.name === name)

  switch (sub) {
    case 'help':
    case '?':
      return HELP

    case 'list':
    case 'ls': {
      let current = '?'
      try {
        current = await $.session.model()
      } catch {
        /* not important */
      }
      return render(data, current, now)
    }

    case 'add': {
      const { pos, flags } = parseArgs(tokens)
      const rawUrl = pos[0]
      if (!rawUrl) return 'Usage: /endpoint add <url> [name] [--key KEY]'
      const url = normalizeUrl(rawUrl)
      if (!url) return 'Invalid URL: ' + rawUrl
      const dup = data.endpoints.find((e) => e.url === url)
      if (dup) return 'Already added as "' + dup.name + '". /endpoint refresh ' + dup.name + ' to re-read its models.'
      const res = await fetchModels($, { url, key: flags.key })
      if (!res.raws) return 'Could not read ' + url + '/v1/models (' + res.error + '). Nothing was added.'
      const host = new URL(url)
      const ep: Endpoint = {
        name: uniqueName(data, pos[1] ?? res.raws[0]?.owner ?? host.hostname + '-' + host.port),
        url,
        key: flags.key || undefined,
        enabled: true,
        models: [],
        refreshedAt: now,
      }
      applyModels(ep, res.raws)
      data.endpoints.push(ep)
      await save($, data)
      const warn = await syncPicker($, data)
      return (
        'Added: ' + ep.name + ' (' + url + ')\n' +
        ep.models.map((m) => '  ' + m.id + '  →  ' + m.alias + (m.description ? '  · ' + m.description : '')).join('\n') +
        '\n\nSwitch: /model ("Local · ' + ep.name + '" rows), /endpoint (menu) or /model ' + (ep.models[0]?.alias ?? '<alias>') +
        (warn ? '\n⚠ ' + warn : '')
      )
    }

    case 'remove':
    case 'rm':
    case 'delete': {
      const ep = find(tokens[0])
      if (!ep) return 'Unknown endpoint: ' + (tokens[0] ?? '(name missing)')
      data.endpoints = data.endpoints.filter((e) => e !== ep)
      await save($, data)
      const warn = await syncPicker($, data)
      const back = await fallbackIfActive($, ep.models, 'endpoint ' + ep.name + ' removed')
      return 'Removed: ' + ep.name + (back ? ' (back on ' + (lastClaude ?? 'the default model') + ')' : '') + (warn ? '\n⚠ ' + warn : '')
    }

    case 'enable':
    case 'disable': {
      const ep = find(tokens[0])
      if (!ep) return 'Unknown endpoint: ' + (tokens[0] ?? '(name missing)')
      ep.enabled = sub === 'enable'
      if (ep.enabled) await refreshOne($, ep)
      await save($, data)
      const warn = await syncPicker($, data)
      const back = ep.enabled ? false : await fallbackIfActive($, ep.models, 'endpoint ' + ep.name + ' disabled')
      return (ep.enabled ? 'Enabled: ' : 'Disabled: ') + ep.name + (back ? ' (back on ' + (lastClaude ?? 'the default model') + ')' : '') + (warn ? '\n⚠ ' + warn : '')
    }

    case 'refresh':
    case 'reload': {
      if (tokens[0] && !find(tokens[0])) return 'Unknown endpoint: ' + tokens[0]
      const r = await refreshAll($, tokens[0] ? find(tokens[0])?.name : undefined)
      const d = await load($)
      await syncPicker($, d)
      return (r.failed.length ? '⚠ Failed: ' + r.failed.join(', ') + '\n\n' : '') + render(d, '', now)
    }

    case 'use':
    case 'switch': {
      const want = (tokens[0] ?? '').toLowerCase()
      if (!want) return 'Usage: /endpoint use <name|alias>   (or /endpoint use claude)'
      let model: string | undefined
      if (want === 'claude' || want === 'default' || want === 'off') model = 'default'
      else {
        for (const ep of data.endpoints) {
          if (!ep.enabled) continue
          if (ep.name === want) {
            model = (ep.models.find((m) => m.description.includes('loaded')) ?? ep.models[0])?.alias
            break
          }
          const hit = ep.models.find((m) => m.alias === want || m.id.toLowerCase() === want || (ep.name + '/' + m.id).toLowerCase() === want)
          if (hit) {
            model = hit.alias
            break
          }
        }
      }
      if (!model) return 'No active local model matches "' + want + '". /endpoint list'
      // Runs as if you had typed /model <alias>, once the session is idle
      switchModel($, model)
      return 'Switch requested: /model ' + model
    }

    case 'tools': {
      if (!toolStats) return 'No request seen yet: send a message, then run /endpoint tools again.'
      const tok = (c: number) => Math.round(c / charsPerToken)
      const rows = Object.entries(toolStats.perServer).sort((a, b) => b[1].chars - a[1].chars)
      const total = rows.reduce((n, [, r]) => n + r.chars, 0)
      const mode = data.prefs.mcpTools ?? 'auto'
      const lines = [
        'Context of the last request (model ' + toolStats.model + ', ~' + charsPerToken.toFixed(1) + ' chars/token):',
        '  system prompt : ~' + tok(toolStats.systemChars) + ' tokens',
        '  messages      : ~' + tok(toolStats.messagesChars) + ' tokens',
        '  tools         : ~' + tok(total) + ' tokens, of which:',
      ]
      for (const [name, r] of rows.slice(0, 25)) {
        lines.push('     ' + String(tok(r.chars)).padStart(7) + ' tokens  ' + name + '  (' + r.count + ' tools)')
      }
      lines.push('', 'Sent to local models: /endpoint set tools ' + mode + '  (auto = all MCP tools if the window is >= 200k, none otherwise)')
      lines.push('To keep only some: /endpoint set tools mcp__server1|mcp__server2   (regex on the full tool name)')
      lines.push('Claude Code\'s own breakdown: /context')
      return lines.join('\n')
    }

    case 'set': {
      const key = (tokens[0] ?? '').toLowerCase()
      const val = tokens[1]
      if (key === 'background' && (val === 'on' || val === 'off')) {
        data.prefs.captureBackground = val === 'on'
        await save($, data)
        return 'Side requests on the local model: ' + val
      }
      if (key === 'websearch' && val) {
        data.prefs.webSearchModel = val
        await save($, data)
        return 'Web search model: ' + val
      }
      if (key === 'ctx' && val) {
        const ep = find(val)
        if (!ep) return 'Unknown endpoint: ' + val
        const raw = (tokens[2] ?? '').toLowerCase()
        const n = raw === 'auto' ? 0 : Math.round(parseFloat(raw) * (raw.endsWith('k') ? 1000 : raw.endsWith('m') ? 1_000_000 : 1))
        if (raw !== 'auto' && !(n >= 4000)) return 'Usage: /endpoint set ctx <name> <tokens|64k|auto>'
        ep.ctxOverride = n || undefined
        await refreshOne($, ep)
        // refreshOne only reapplies models when they were re-read: force it
        const res = await fetchModels($, ep)
        if (res.raws) applyModels(ep, res.raws)
        else for (const mm of ep.models) mm.ctx = ep.ctxOverride ?? mm.ctx
        appliedCtx = undefined
        await save($, data)
        await syncPicker($, data)
        return ep.name + ': context window ' + (ep.ctxOverride ? fmtCtx(ep.ctxOverride) + ' (forced)' : 'read from the server')
      }
      if (key === 'tools' && val) {
        data.prefs.mcpTools = tokens.slice(1).join(' ')
        await save($, data)
        return 'MCP tools sent to local models: ' + data.prefs.mcpTools
      }
      if (key === 'picker' && (val === 'on' || val === 'off')) {
        data.prefs.picker = val === 'on'
        await save($, data)
        const warn = await syncPicker($, data)
        return (val === 'on' ? '"Local" rows added to /model (settings.json).' : '"Local" rows removed from /model and settings.json: nothing is written there anymore.') + (warn ? '\n⚠ ' + warn : '')
      }
      if (key === 'debug' && (val === 'on' || val === 'off')) {
        data.prefs.debug = val === 'on'
        await save($, data)
        return 'Routing log ' + val + ': ' + (await configDir($)) + '/switchyard-debug.log'
      }
      return 'Usage: /endpoint set background on|off  |  set websearch <claude model>  |  set tools auto|all|none|<regex>  |  set ctx <nom> <tokens|auto>  |  set picker on|off  |  set debug on|off'
    }

    default:
      return 'Unknown subcommand: ' + sub + '\n\n' + HELP
  }
}

// ---------------------------------------------------------------- module

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: 'endpoint',
        description: 'Local models: add, list, switch and disable LLM endpoints',
        argumentHint: '[add|list|use|enable|disable|remove|refresh|tools|set|help]',
        aliases: ['endpoints'],
        immediate: true,
      })
    } catch {
      /* name already taken: the mod stays usable through /model */
    }
    try {
      const m = await $.session.model()
      if (m && !m.startsWith(PREFIX)) lastClaude = m
    } catch {
      /* model not known yet */
    }
    $.clock.after(300, () => {
      refreshAll($)
        .then(async (r) => {
          if (r.failed.length) $.ui.toast('switchyard: ' + r.failed.join(', '))
          try {
            await syncPicker($, await load($))
          } catch {
            /* not important */
          }
          try {
            await syncEnv($, await $.session.model())
          } catch {
            /* model not known yet */
          }
        })
        .catch(() => {})
    })
    $.clock.every(300_000, () => {
      refreshAll($).catch(() => {})
    })
    return next(e)
  })

  // Complements the /model rows: typing in the prompt box suggests the local models.
  //   /mo or /model          -> one "/model <alias>" row per local model
  //   /model loc, /model qw  -> the aliases that contain what was typed
  on('prompt.autocomplete', async ($, e, next) => {
    const base = await next(e)
    const before = e.text.slice(0, e.cursor)
    const tok = e.token.toLowerCase()
    const asCommand = e.start === 0 && tok.length >= 2 && '/model'.startsWith(tok)
    const asArgument = e.start > 0 && /^\/model\s+\S*$/.test(before)
    if (!asCommand && !asArgument) return base
    const data = await load($)
    const mine = data.endpoints
      .filter((x) => x.enabled)
      .flatMap((ep) => ep.models.map((m) => ({ ep, m })))
      .filter(({ m }) => asCommand || m.alias.includes(tok) || m.id.toLowerCase().includes(tok))
      .slice(0, 8)
      .map(({ ep, m }) => ({
        text: asCommand ? '/model ' + m.alias : m.alias,
        label: asCommand ? '/model ' + m.alias : m.alias,
        description: 'Local · ' + ep.name + ' · ' + m.description,
      }))
    return { suggestions: [...base.suggestions, ...mine] }
  })

  // The menu pane, modelled on /plugin: a list, a detail view per server, a way back
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const st = await read($, menu)
    const data = await load($)
    const now = (await $.clock.now()) as number
    let current = ''
    try {
      current = await $.session.model()
    } catch {
      /* not important */
    }
    const go = (patch: Partial<Menu>) => update($, menu, (m): Menu => ({ ...m, ...patch }))
    // An action: run it, keep its answer, redraw
    const act = (fn: () => Promise<string | void>, patch: Partial<Menu> = {}) => async () => {
      let msg = ''
      try {
        msg = String((await fn()) ?? '')
      } catch (err: any) {
        msg = 'Error: ' + String(err?.message ?? err)
      }
      msg = msg.split('\n').slice(0, 4).join('\n')
      await update($, menu, (m): Menu => ({ ...m, msg, confirm: '', tick: m.tick + 1, ...patch }))
    }
    const age = (t?: number) => (t ? Math.max(0, Math.round((now - t) / 1000)) + ' s' : '?')
    const note = st.msg ? (
      <Box marginTop={1}>
        <Text color={/^(Error|⚠)/.test(st.msg) ? 'error' : 'success'}>{st.msg}</Text>
      </Box>
    ) : null

    // Add: one field, like a /plugin prompt
    if (st.mode === 'add') {
      return (
        <Box flexDirection="column">
          <Text bold color="claude">Add a server</Text>
          <Text dimColor>Server URL, then optional name and key: http://host:port [name] [--key KEY]</Text>
          <Input
            key="add-url"
            label="URL"
            placeholder="http://localhost:8080"
            submitLabel="add"
            autoFocus
            onSubmit={(v) => {
              if (!v.trim()) return
              return act(() => runCommand($, 'add ' + v.trim()), { mode: 'list' })()
            }}
          />
          <Box marginTop={1}>
            <Button key="back" label="← Back" hotkey="b" onPress={() => go({ mode: 'list', msg: '' })} />
          </Box>
        </Box>
      )
    }

    // A server's detail: its models (a press switches to one) and its actions
    const ep = data.endpoints.find((x) => x.name === st.sel)
    if (st.mode === 'detail' && ep) {
      return (
        <Box flexDirection="column">
          <Text>
            <Text color={ep.enabled ? 'success' : 'inactive'}>{ep.enabled ? '●' : '○'} </Text>
            <Text bold>{ep.name}</Text>
            <Text dimColor>  {ep.url}  ·  read {age(ep.refreshedAt)} ago</Text>
          </Text>
          {ep.error && <Text color="error">{ep.error}</Text>}
          <Box marginTop={1} flexDirection="column">
            <Text dimColor>Models: press Enter to switch to one</Text>
            {ep.models.map((m) => (
              <Button key={'use:' + m.alias} onPress={act(() => runCommand($, 'use ' + m.alias))}>
                <Text color="suggestion" bold>{m.alias === current ? '► ' : '  '}</Text>
                {m.id} <Text dimColor>· {m.description}</Text>
              </Button>
            ))}
          </Box>
          <Box marginTop={1} flexDirection="column">
            <Button key={'toggle:' + ep.name} label={ep.enabled ? 'Disable' : 'Enable'} onPress={act(() => runCommand($, (ep.enabled ? 'disable ' : 'enable ') + ep.name))} />
            <Button key={'refresh:' + ep.name} label="Refresh" onPress={act(() => runCommand($, 'refresh ' + ep.name))} />
            {st.confirm === ep.name ? (
              <Button key={'remove:' + ep.name} label="Confirm removal" onPress={act(() => runCommand($, 'remove ' + ep.name), { mode: 'list', sel: '' })} />
            ) : (
              <Button key={'remove:' + ep.name} label="Remove" onPress={() => go({ confirm: ep.name, msg: '' })} />
            )}
            <Button key="back" label="← Back" hotkey="b" onPress={() => go({ mode: 'list', sel: '', msg: '', confirm: '' })} />
          </Box>
          {note}
        </Box>
      )
    }

    // Server list
    return (
      <Box flexDirection="column">
        <Text>
          <Text bold color="claude">Local servers</Text>
          <Text dimColor>  ·  active model: {current || '?'}</Text>
        </Text>
        {data.endpoints.length === 0 && (
          <Box marginTop={1}>
            <Text dimColor>No server yet.</Text>
          </Box>
        )}
        <Box marginTop={1} flexDirection="column">
          {data.endpoints.map((x) => (
            <Button key={'open:' + x.name} onPress={() => go({ mode: 'detail', sel: x.name, msg: '', confirm: '' })}>
              <Text color={x.enabled ? 'success' : 'inactive'}>{x.enabled ? '●' : '○'} </Text>
              {x.name} <Text dimColor>{x.url} · {x.models.length} model{x.models.length > 1 ? 's' : ''}</Text>
              {x.models.some((m) => m.alias === current) && <Text color="suggestion" bold> · active</Text>}
            </Button>
          ))}
          <Button key="add" label="+ Add a server" hotkey="a" onPress={() => go({ mode: 'add', msg: '' })} />
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Button key="claude" label="Back to Claude" hotkey="c" onPress={act(() => runCommand($, 'use claude'))} />
          <Button key="refresh-all" label="Refresh all" hotkey="r" onPress={act(() => runCommand($, 'refresh'))} />
        </Box>
        {note}
        <Box marginTop={1}>
          <Text dimColor>↑↓ navigate · Enter select · Esc close</Text>
        </Box>
      </Box>
    )
  })

  on('command.run', { command: 'endpoint' }, async ($, e) => {
    // Bare /endpoint: the interactive menu (with no surface to show it, the text list)
    if (!(e.args ?? '').trim()) {
      try {
        await update($, menu, (m): Menu => ({ ...m, mode: 'list', sel: '', msg: '', confirm: '', tick: m.tick + 1 }))
        const opened = await $.ui.open({ id: PANE, title: 'Local servers', focus: true, closeOnEscape: true, rows: 16 })
        if (opened.isPlaced) return { text: 'Menu opened (Esc to close it). /endpoint help lists the subcommands.', isTextDisplayOnly: true }
      } catch {
        /* no surface: fall back to the list */
      }
    }
    let text: string
    try {
      text = await runCommand($, e.args ?? '')
    } catch (err: any) {
      text = 'Error: ' + String(err?.message ?? err)
    }
    return { text, isTextDisplayOnly: true }
  })

  // One turn step = one model request: align the engine environment on the active model
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId && !e.model.startsWith(PREFIX)) lastClaude = e.model
    if (!e.agentId) {
      try {
        await syncEnv($, e.model)
      } catch {
        /* not important */
      }
    }
    const result = yield* next(e)
    if (!e.agentId && e.model.startsWith(PREFIX) && result?.usage && lastBodyChars > 0) {
      const u: any = result.usage
      const real = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      if (real > 500) charsPerToken = Math.min(5, Math.max(2.2, lastBodyChars / real))
    }
    return result
  })

  // The core: only the engine's inference requests whose model is local are rewritten.
  on('http.fetch', async ($, e, next) => {
    if (next.origin.plugin !== 'engine') return next(e)
    let path: string
    try {
      path = new URL(e.url).pathname
    } catch {
      return next(e)
    }
    const isMsgs = /^\/v1\/messages\/?$/.test(path)
    const isCount = /^\/v1\/messages\/count_tokens\/?$/.test(path)
    const modelGet = /^\/v1\/models\/([^/]+)$/.exec(path)
    if (!isMsgs && !isCount && !modelGet) return next(e)

    const data = await load($)

    // Model existence check: answer for local aliases
    if (modelGet) {
      const id = decodeURIComponent(modelGet[1] ?? '')
      const t = findTarget(data, id)
      if (!t) return next(e)
      return { value: jsonAnswer(200, { type: 'model', id, display_name: t.m.label, created_at: '2026-01-01T00:00:00Z' }) }
    }

    const raw = e.init?.body
    if (typeof raw !== 'string') return next(e)
    let body: any
    try {
      body = JSON.parse(raw)
    } catch {
      return next(e)
    }

    const asked = String(body.model ?? '')
    if (Array.isArray(body.tools) && body.tools.length > 8) {
      const perServer: Record<string, { count: number; chars: number }> = {}
      for (const t of body.tools) {
        const name = String(t?.name ?? '')
        const key = name.startsWith('mcp__') ? (name.split('__')[1] ?? '?') : '(built-in tools)'
        const row = (perServer[key] ??= { count: 0, chars: 0 })
        row.count++
        row.chars += JSON.stringify(t).length
      }
      toolStats = {
        at: (await $.clock.now()) as number,
        model: asked,
        perServer,
        systemChars: systemText(body).length,
        messagesChars: JSON.stringify(body.messages ?? []).length,
      }
    }
    const hasServerSearch =
      Array.isArray(body.tools) && body.tools.some((t: any) => typeof t?.type === 'string' && t.type.startsWith('web_search'))
    const isGuard = isGuardRequest(body)
    const needsClaude = hasServerSearch || isGuard || Boolean(body.output_config?.format)
    let target = findTarget(data, asked)
    let extra: Record<string, unknown> = {}
    const done = async (route: string, result: any) => {
      if (data.prefs.debug) {
        const h = e.init?.headers ?? {}
        const betaKey = Object.keys(h).find((k) => k.toLowerCase() === 'anthropic-beta')
        await debugLog($, data, { at: await $.clock.now(), path, route, ...extra, beta: betaKey ? h[betaKey] : undefined, req: describeRequest(body) })
      }
      return result
    }

    if (!target) {
      // Local alias but the endpoint was removed or disabled: answer here, nothing goes to Anthropic
      if (asked.startsWith(PREFIX)) {
        return done('refused', {
          value: jsonAnswer(404, apiError('not_found_error', 'Local model "' + asked + '" not found or endpoint disabled (/endpoint list).')),
        })
      }
      // Side request of a local session (title, summary, Haiku subagent...): it follows the local model
      if (!data.prefs.captureBackground || needsClaude) return done('claude', next(e))
      let current = ''
      try {
        current = await $.session.model()
      } catch {
        return done('claude', next(e))
      }
      target = findTarget(data, current)
      if (!target) return done('claude', next(e))
    } else if (needsClaude) {
      // Server-side web search, security verdict: run by a Claude model with the claude.ai login
      body.model = hasServerSearch ? data.prefs.webSearchModel : GUARD_MODEL
      return done('claude-swap', next({ ...e, init: { ...e.init, body: JSON.stringify(body) } }))
    }

    const { ep, m } = target
    const converted = convert(body, m, data.prefs)
    lastBodyChars = converted.chars
    extra = { est: converted.est, ctx: m.ctx, maxTokens: converted.body.max_tokens }

    if (isCount) return { value: jsonAnswer(200, { input_tokens: converted.est }) }

    // Too long for the server's window: same message as the API, so the engine compacts the conversation
    if (m.ctx && converted.est + 512 > m.ctx) {
      return done('too-long', {
        value: jsonAnswer(400, apiError('invalid_request_error', 'prompt is too long: ' + converted.est + ' tokens > ' + m.ctx + ' maximum')),
      })
    }

    // Fresh headers: no session identifier or OAuth token goes to the local server
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      accept: converted.body.stream ? 'text/event-stream' : 'application/json',
    }
    if (ep.key) {
      headers['x-api-key'] = ep.key
      headers['authorization'] = 'Bearer ' + ep.key
    }
    return done('local', next({
      ...e,
      url: ep.url + '/v1/messages',
      init: { ...e.init, headers, body: JSON.stringify(converted.body), compress: undefined },
    }))
  }).catch(($, e, next) => {
    // If the hook fails, a request meant for a local model must not go to Anthropic
    if (next.called) return next(e)
    const raw = typeof e.init?.body === 'string' ? e.init.body : ''
    if (raw.includes('"model":"' + PREFIX)) {
      return { value: jsonAnswer(502, apiError('api_error', 'switchyard: routing failed, request not sent.')) }
    }
    return next(e)
  })
}
