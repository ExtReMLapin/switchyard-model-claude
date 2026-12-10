import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Menu } from '../types'

/*
 * switchyard-model-claude : des endpoints LLM locaux (llama.cpp, vLLM, tout serveur qui parle
 * l'API Anthropic Messages sur /v1/messages) comme modeles de Claude Code.
 *
 * Principe : rien ne change dans l'environnement du processus qui touche a
 * l'authentification. Le login claude.ai reste actif (voix, WebSearch). Le mod
 * intercepte seulement les requetes d'inference que le moteur envoie
 * (evenement http.fetch, origine "engine"), et ne reecrit que celles dont le
 * modele est un alias local-*. Le jeton OAuth n'est jamais envoye au serveur local.
 */

type Api = any

// Menu interactif de /endpoint : un panneau, et son etat (mode, derniere reponse, confirmation, compteur de redessin)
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
  // Fenetre de contexte forcee (tokens), quand /v1/models ne la donne pas ou qu'on veut la limiter
  ctxOverride?: number
}

type Prefs = {
  // Les requetes annexes (titres, resumes, sous-agents Haiku...) suivent le modele local actif
  captureBackground: boolean
  // Modele Claude qui execute la vraie recherche web serveur quand la session est sur un modele local
  webSearchModel: string
  // Journal des requetes d'inference (decision de routage, jamais le contenu des messages)
  debug?: boolean
  // Outils MCP envoyes au modele local : auto (tous si la fenetre >= 200k, aucun sinon), all, none, ou une regex sur le nom
  mcpTools?: string
  // Ecrire les lignes « Local » dans modelPicker (settings.json) : true par defaut, off les retire
  picker?: boolean
}

type Stored = { endpoints: Endpoint[]; prefs: Prefs }

type RawModel = { id: string; ctx?: number; description: string; owner?: string }

const PREFIX = 'local-'
const DEFAULT_PREFS: Prefs = { captureBackground: true, webSearchModel: 'claude-haiku-5-5' }
const CACHE_MS = 5000

// Seuls ces champs de premier niveau partent vers un serveur local : le reste (metadata, data_flow, thread,
// diagnostics, context_management, output_config, safeguards...) est specifique a l'API d'Anthropic ou identifie le compte.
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

// Modele Claude qui rend le verdict du classificateur de securite de l'auto mode (ses requetes ne vont jamais au modele local)
const GUARD_MODEL = 'claude-sonnet-5-5'

let cache: { at: number; data: Stored } | null = null
let appliedCtx: number | undefined
// Caracteres par token, mesure sur les reponses du serveur local (le JSON d'une requete Claude Code tourne autour de 4)
let charsPerToken = 3.6
let lastBodyChars = 0
// Poids des outils par serveur MCP dans la derniere requete principale vue (pour /endpoint tools)
let toolStats: { at: number; model: string; perServer: Record<string, { count: number; chars: number }>; systemChars: number; messagesChars: number } | null = null
let incrementalOff = false
// Dernier modele non local utilise dans la session principale : celui qu'on retrouve quand le modele local disparait
let lastClaude: string | undefined

// ---------------------------------------------------------------- stockage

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
    /* sans importance */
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

// ---------------------------------------------------------------- decouverte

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
    if (bytes) parts.push((bytes / 1073741824).toFixed(1) + ' Go')
    const st = m.status?.value
    if (typeof st === 'string') parts.push(st)
    if (m.asleep === true) parts.push('en veille')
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
    if (!raws.length) return { error: 'aucun modele dans /v1/models' }
    // llama.cpp : /v1/models donne le contexte total du serveur, mais une requete n'a droit qu'au contexte d'un slot
    // (total / nombre de slots, sauf cache KV unifie). /props donne ce contexte par slot : on garde le plus petit.
    try {
      const p = await $.http.fetch(ep.url + '/props', { headers, timeoutMs: 3000 })
      if (p.ok) {
        const props = JSON.parse(p.text)
        const slotCtx = Number(props?.default_generation_settings?.n_ctx ?? 0)
        const slots = Number(props?.total_slots ?? 0)
        for (const r of raws) {
          if (slotCtx > 0 && (!r.ctx || slotCtx < r.ctx)) {
            r.ctx = slotCtx
            r.description = r.description.replace(/ctx \S+/, 'ctx ' + fmtCtx(slotCtx) + ' par slot')
          }
          if (slots > 1) r.description += ' · ' + slots + ' slots'
        }
      }
    } catch {
      /* pas un serveur llama.cpp : on garde ce que /v1/models annonce */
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
    description: (r.description || 'modele local') + (ep.ctxOverride ? ' · ctx force ' + fmtCtx(ep.ctxOverride) : ''),
    ctx: ep.ctxOverride ?? r.ctx,
  }))
}

// ---------------------------------------------------------------- environnement

async function configDir($: Api): Promise<string> {
  const custom = await $.env.get('CLAUDE_CONFIG_DIR')
  if (custom) return custom
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
  return home + '/.claude'
}

// Claude Code ne lit modelPicker que dans les reglages (utilisateur, geres, --settings), jamais depuis un mod : pour que
// les modeles locaux figurent dans /model, on ecrit nos lignes dans ~/.claude/settings.json. Seules les lignes dont le
// modele commence par « local- » sont les notres ; les autres reglages et lignes de l'utilisateur ne sont pas touches.
// /endpoint set picker off les retire toutes et arrete d'ecrire.
async function syncPicker($: Api, data: Stored): Promise<string | undefined> {
  const path = (await configDir($)) + '/settings.json'
  let obj: any = {}
  if (await $.fs.exists(path)) {
    // un BOM en tete (editeurs Windows) n'est pas du JSON valide : on l'ignore
    const text = ((await $.fs.read(path)) as string).replace(/^\uFEFF/, '')
    try {
      obj = text.trim() ? JSON.parse(text) : {}
    } catch {
      return "settings.json illisible : la liste de /model n'a pas ete mise a jour"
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

// ---------------------------------------------------------------- conversion de requete

function systemText(body: any): string {
  if (typeof body?.system === 'string') return body.system
  if (Array.isArray(body?.system)) return body.system.map((b: any) => String(b?.text ?? '')).join('\n')
  return ''
}

// Classificateur de securite de l'auto mode : c'est lui qui autorise ou bloque les appels d'outils, il reste sur Claude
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

// Les messages partent tels que Claude Code les construit (y compris un role "system" en cours de conversation :
// si le chat template du serveur le refuse, c'est au template de le gerer). On retire seulement ce qui est propre a l'API d'Anthropic.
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

// ---------------------------------------------------------------- environnement du moteur

// Deux reglages du moteur dependent du modele actif, et aucun ne touche a l'authentification (voix et recherche web intactes) :
//  - la fenetre de contexte : le moteur suppose 1M tokens pour un identifiant inconnu, ce qui empecherait l'autocompactage.
//    CLAUDE_CODE_MAX_CONTEXT_TOKENS est ignoree pour les modeles Claude, inutile de la retirer.
//  - le corps de requete incremental : avec l'API d'Anthropic, le moteur n'envoie que les nouveaux messages (champ "thread")
//    et le serveur retient le reste. Un serveur local n'a aucun etat : on le desactive tant qu'un modele local est actif.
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
  // Retour sur un modele Claude : on rend au moteur son mode incremental
  if (incrementalOff || (await $.store.get('incrementalOff'))) {
    incrementalOff = false
    await $.store.delete('incrementalOff')
    await $.env.set('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS', undefined)
  }
}

// ---------------------------------------------------------------- retour sur Claude

// Bascule comme si l'utilisateur avait tape /model <nom>, via $.command.run (prompt.submit refuse les textes en « / »).
// En cas d'echec, la cause est affichee et journalisee.
// Decalee d'un instant : appelee depuis un hook command.run, elle attendrait le tour que ce hook retient.
function switchModel($: Api, target: string): void {
  $.clock.after(150, () => {
    $.command.run({ command: 'model', args: target }).catch((err: unknown) => {
      const why = err instanceof Error ? err.message : String(err)
      $.ui.toast('Bascule refusee : ' + why.slice(0, 140) + ' - tape /model ' + target)
      void load($).then((d) => debugLog($, d, 'switchModel ' + target + ' : ' + why))
    })
  })
}

// Le modele actif est-il l'un de ceux de la liste donnee ? Si oui on repasse sur le modele d'avant (ou le defaut), en direct.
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
  $.ui.toast('switchyard : ' + why + ', retour sur ' + (lastClaude ?? 'le modele par defaut'))
  return true
}

// ---------------------------------------------------------------- rafraichissement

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
    await fallbackIfActive($, beforeModels.filter((m) => !nowAliases.has(m.alias)), 'modele disparu du serveur')
  }
  return { changed, failed }
}

// ---------------------------------------------------------------- commande /endpoint

const HELP = [
  '/endpoint : modeles locaux (serveurs compatibles API Anthropic Messages : llama.cpp, vLLM...)',
  '',
  '  /endpoint add <url> [nom] [--key CLE]   ajoute un serveur et lit ses modeles via /v1/models',
  '  /endpoint list                          liste les serveurs et leurs modeles',
  '  /endpoint use <nom|alias>               bascule en direct sur un modele local (equivaut a /model)',
  '  /endpoint use claude                    revient au modele Claude par defaut',
  '  /endpoint disable|enable <nom>          desactive ou reactive un serveur',
  '  /endpoint remove <nom>                  supprime un serveur',
  '  /endpoint refresh [nom]                 relit /v1/models',
  '  /endpoint tools                         poids du prompt, des messages et de chaque serveur MCP (qui mange le contexte)',
  '  /endpoint set background on|off         requetes annexes (titres, sous-agents) sur le modele local',
  '  /endpoint set websearch <modele>        modele Claude qui execute la recherche web',
  '  /endpoint set ctx <nom> <64k|auto>      force la fenetre de contexte d un serveur (l autocompactage s y cale)',
  '  /endpoint set tools auto|all|none|REGEX outils MCP envoyes au modele local (auto : tous si fenetre >= 200k, aucun sinon)',
  '',
  'Les modeles figurent dans /model (lignes « Local · ... » ecrites dans settings.json) ; /endpoint set picker off les retire.',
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
  if (!ms || !now) return 'jamais'
  const s = Math.max(0, Math.round((now - ms) / 1000))
  return s < 90 ? s + ' s' : Math.round(s / 60) + ' min'
}

function render(data: Stored, current: string, now: number): string {
  if (!data.endpoints.length) return 'Aucun endpoint. Ajoute-en un : /endpoint add http://hote:port'
  const lines = ['Endpoints locaux · modele courant : ' + current, '']
  data.endpoints.forEach((ep, i) => {
    lines.push(
      (i + 1) + '. ' + (ep.enabled ? '●' : '○') + ' ' + ep.name + '  ' + ep.url + (ep.key ? '  (cle)' : '') +
        '  · lu il y a ' + ago(ep.refreshedAt, now) + (ep.enabled ? '' : '  · DESACTIVE') + (ep.error ? '  · ERREUR : ' + ep.error : ''),
    )
    for (const m of ep.models) lines.push('     ' + m.id + '  →  ' + m.alias + (m.description ? '  · ' + m.description : ''))
    if (!ep.models.length) lines.push('     (aucun modele connu)')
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
        /* sans importance */
      }
      return render(data, current, now)
    }

    case 'add': {
      const { pos, flags } = parseArgs(tokens)
      const rawUrl = pos[0]
      if (!rawUrl) return 'Usage : /endpoint add <url> [nom] [--key CLE]'
      const url = normalizeUrl(rawUrl)
      if (!url) return 'URL invalide : ' + rawUrl
      const dup = data.endpoints.find((e) => e.url === url)
      if (dup) return 'Deja ajoute sous le nom « ' + dup.name + ' ». /endpoint refresh ' + dup.name + ' pour relire ses modeles.'
      const res = await fetchModels($, { url, key: flags.key })
      if (!res.raws) return 'Lecture de ' + url + '/v1/models impossible (' + res.error + '). Rien n\'a ete ajoute.'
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
        'Ajoute : ' + ep.name + ' (' + url + ')\n' +
        ep.models.map((m) => '  ' + m.id + '  →  ' + m.alias + (m.description ? '  · ' + m.description : '')).join('\n') +
        '\n\nBascule : /model (lignes « Local · ' + ep.name + ' »), /endpoint (menu) ou /model ' + (ep.models[0]?.alias ?? '<alias>') +
        (warn ? '\n⚠ ' + warn : '')
      )
    }

    case 'remove':
    case 'rm':
    case 'delete': {
      const ep = find(tokens[0])
      if (!ep) return 'Endpoint inconnu : ' + (tokens[0] ?? '(nom manquant)')
      data.endpoints = data.endpoints.filter((e) => e !== ep)
      await save($, data)
      const warn = await syncPicker($, data)
      const back = await fallbackIfActive($, ep.models, 'endpoint ' + ep.name + ' supprime')
      return 'Supprime : ' + ep.name + (back ? ' (retour sur ' + (lastClaude ?? 'le modele par defaut') + ')' : '') + (warn ? '\n⚠ ' + warn : '')
    }

    case 'enable':
    case 'disable': {
      const ep = find(tokens[0])
      if (!ep) return 'Endpoint inconnu : ' + (tokens[0] ?? '(nom manquant)')
      ep.enabled = sub === 'enable'
      if (ep.enabled) await refreshOne($, ep)
      await save($, data)
      const warn = await syncPicker($, data)
      const back = ep.enabled ? false : await fallbackIfActive($, ep.models, 'endpoint ' + ep.name + ' desactive')
      return (ep.enabled ? 'Active : ' : 'Desactive : ') + ep.name + (back ? ' (retour sur ' + (lastClaude ?? 'le modele par defaut') + ')' : '') + (warn ? '\n⚠ ' + warn : '')
    }

    case 'refresh':
    case 'reload': {
      if (tokens[0] && !find(tokens[0])) return 'Endpoint inconnu : ' + tokens[0]
      const r = await refreshAll($, tokens[0] ? find(tokens[0])?.name : undefined)
      const d = await load($)
      await syncPicker($, d)
      return (r.failed.length ? '⚠ Echec : ' + r.failed.join(', ') + '\n\n' : '') + render(d, '', now)
    }

    case 'use':
    case 'switch': {
      const want = (tokens[0] ?? '').toLowerCase()
      if (!want) return 'Usage : /endpoint use <nom|alias>   (ou /endpoint use claude)'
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
      if (!model) return 'Aucun modele local actif ne correspond a « ' + want + ' ». /endpoint list'
      // Soumis comme si tu avais tape /model <alias> : file d'attente, execute quand la session est libre
      switchModel($, model)
      return 'Bascule demandee : /model ' + model
    }

    case 'tools': {
      if (!toolStats) return 'Aucune requete vue pour le moment : envoie un message, puis relance /endpoint tools.'
      const tok = (c: number) => Math.round(c / charsPerToken)
      const rows = Object.entries(toolStats.perServer).sort((a, b) => b[1].chars - a[1].chars)
      const total = rows.reduce((n, [, r]) => n + r.chars, 0)
      const mode = data.prefs.mcpTools ?? 'auto'
      const lines = [
        'Contexte de la derniere requete (modele ' + toolStats.model + ', ~' + charsPerToken.toFixed(1) + ' car./token) :',
        '  prompt systeme : ~' + tok(toolStats.systemChars) + ' tokens',
        '  messages       : ~' + tok(toolStats.messagesChars) + ' tokens',
        '  outils         : ~' + tok(total) + ' tokens, dont :',
      ]
      for (const [name, r] of rows.slice(0, 25)) {
        lines.push('     ' + String(tok(r.chars)).padStart(7) + ' tokens  ' + name + '  (' + r.count + ' outils)')
      }
      lines.push('', 'Envoi aux modeles locaux : /endpoint set tools ' + mode + '  (auto = tous les outils MCP si la fenetre >= 200k, sinon aucun)')
      lines.push('Pour n\'en garder que certains : /endpoint set tools mcp__gmod|mcp__foretrex   (regex sur le nom complet)')
      lines.push('Detail cote Claude Code : /context')
      return lines.join('\n')
    }

    case 'set': {
      const key = (tokens[0] ?? '').toLowerCase()
      const val = tokens[1]
      if (key === 'background' && (val === 'on' || val === 'off')) {
        data.prefs.captureBackground = val === 'on'
        await save($, data)
        return 'Requetes annexes sur le modele local : ' + val
      }
      if (key === 'websearch' && val) {
        data.prefs.webSearchModel = val
        await save($, data)
        return 'Modele de recherche web : ' + val
      }
      if (key === 'ctx' && val) {
        const ep = find(val)
        if (!ep) return 'Endpoint inconnu : ' + val
        const raw = (tokens[2] ?? '').toLowerCase()
        const n = raw === 'auto' ? 0 : Math.round(parseFloat(raw) * (raw.endsWith('k') ? 1000 : raw.endsWith('m') ? 1_000_000 : 1))
        if (raw !== 'auto' && !(n >= 4000)) return 'Usage : /endpoint set ctx <nom> <tokens|64k|auto>'
        ep.ctxOverride = n || undefined
        await refreshOne($, ep)
        // refreshOne ne reapplique les modeles que s'ils ont ete relus : on force
        const res = await fetchModels($, ep)
        if (res.raws) applyModels(ep, res.raws)
        else for (const mm of ep.models) mm.ctx = ep.ctxOverride ?? mm.ctx
        appliedCtx = undefined
        await save($, data)
        await syncPicker($, data)
        return ep.name + ' : fenetre de contexte ' + (ep.ctxOverride ? fmtCtx(ep.ctxOverride) + ' (forcee)' : 'lue sur le serveur')
      }
      if (key === 'tools' && val) {
        data.prefs.mcpTools = tokens.slice(1).join(' ')
        await save($, data)
        return 'Outils MCP envoyes aux modeles locaux : ' + data.prefs.mcpTools
      }
      if (key === 'picker' && (val === 'on' || val === 'off')) {
        data.prefs.picker = val === 'on'
        await save($, data)
        const warn = await syncPicker($, data)
        return (val === 'on' ? 'Lignes « Local » ajoutees a /model (settings.json).' : 'Lignes « Local » retirees de /model et de settings.json : plus rien n\'y est ecrit.') + (warn ? '\n⚠ ' + warn : '')
      }
      if (key === 'debug' && (val === 'on' || val === 'off')) {
        data.prefs.debug = val === 'on'
        await save($, data)
        return 'Journal de routage ' + val + ' : ' + (await configDir($)) + '/switchyard-debug.log'
      }
      return 'Usage : /endpoint set background on|off  |  set websearch <modele claude>  |  set tools auto|all|none|<regex>  |  set ctx <nom> <tokens|auto>  |  set picker on|off  |  set debug on|off'
    }

    default:
      return 'Sous-commande inconnue : ' + sub + '\n\n' + HELP
  }
}

// ---------------------------------------------------------------- module

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: 'endpoint',
        description: 'Modeles locaux : ajouter, lister, basculer, desactiver des endpoints LLM',
        argumentHint: '[add|list|use|enable|disable|remove|refresh|tools|set|help]',
        aliases: ['endpoints'],
        immediate: true,
      })
    } catch {
      /* nom deja pris : le mod reste utilisable via /model */
    }
    try {
      const m = await $.session.model()
      if (m && !m.startsWith(PREFIX)) lastClaude = m
    } catch {
      /* modele pas encore connu */
    }
    $.clock.after(300, () => {
      refreshAll($)
        .then(async (r) => {
          if (r.failed.length) $.ui.toast('switchyard : ' + r.failed.join(', '))
          try {
            await syncPicker($, await load($))
          } catch {
            /* sans importance */
          }
          try {
            await syncEnv($, await $.session.model())
          } catch {
            /* modele pas encore connu */
          }
        })
        .catch(() => {})
    })
    $.clock.every(300_000, () => {
      refreshAll($).catch(() => {})
    })
    return next(e)
  })

  // Claude Code ne laisse pas un mod ajouter de lignes au selecteur /model : on les propose dans la completion de la saisie.
  //   /mo ou /model          -> une ligne « /model <alias> » par modele local
  //   /model loc, /model qw  -> les alias qui contiennent ce debut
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

  // Le panneau du menu, a la maniere de /plugin : une liste, un detail par serveur, un retour
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const st = await read($, menu)
    const data = await load($)
    const now = (await $.clock.now()) as number
    let current = ''
    try {
      current = await $.session.model()
    } catch {
      /* sans importance */
    }
    const go = (patch: Partial<Menu>) => update($, menu, (m): Menu => ({ ...m, ...patch }))
    // Une action : on l'execute, on garde sa reponse, on redessine
    const act = (fn: () => Promise<string | void>, patch: Partial<Menu> = {}) => async () => {
      let msg = ''
      try {
        msg = String((await fn()) ?? '')
      } catch (err: any) {
        msg = 'Erreur : ' + String(err?.message ?? err)
      }
      msg = msg.split('\n').slice(0, 4).join('\n')
      await update($, menu, (m): Menu => ({ ...m, msg, confirm: '', tick: m.tick + 1, ...patch }))
    }
    const age = (t?: number) => (t ? Math.max(0, Math.round((now - t) / 1000)) + ' s' : '?')
    const note = st.msg ? (
      <Box marginTop={1}>
        <Text color={/^(Erreur|⚠)/.test(st.msg) ? 'error' : 'success'}>{st.msg}</Text>
      </Box>
    ) : null

    // Ajout : un champ, comme une saisie de /plugin
    if (st.mode === 'add') {
      return (
        <Box flexDirection="column">
          <Text bold color="claude">Ajouter un serveur</Text>
          <Text dimColor>URL du serveur, puis nom et clé en option : http://hôte:port [nom] [--key CLÉ]</Text>
          <Input
            key="add-url"
            label="URL"
            placeholder="http://localhost:8080"
            submitLabel="ajouter"
            autoFocus
            onSubmit={(v) => {
              if (!v.trim()) return
              return act(() => runCommand($, 'add ' + v.trim()), { mode: 'list' })()
            }}
          />
          <Box marginTop={1}>
            <Button key="back" label="← Retour" hotkey="b" onPress={() => go({ mode: 'list', msg: '' })} />
          </Box>
        </Box>
      )
    }

    // Detail d'un serveur : ses modeles (un appui = bascule) et ses actions
    const ep = data.endpoints.find((x) => x.name === st.sel)
    if (st.mode === 'detail' && ep) {
      return (
        <Box flexDirection="column">
          <Text>
            <Text color={ep.enabled ? 'success' : 'inactive'}>{ep.enabled ? '●' : '○'} </Text>
            <Text bold>{ep.name}</Text>
            <Text dimColor>  {ep.url}  ·  lu il y a {age(ep.refreshedAt)}</Text>
          </Text>
          {ep.error && <Text color="error">{ep.error}</Text>}
          <Box marginTop={1} flexDirection="column">
            <Text dimColor>Modèles : Entrée pour basculer dessus</Text>
            {ep.models.map((m) => (
              <Button key={'use:' + m.alias} onPress={act(() => runCommand($, 'use ' + m.alias))}>
                <Text color="suggestion" bold>{m.alias === current ? '► ' : '  '}</Text>
                {m.id} <Text dimColor>· {m.description}</Text>
              </Button>
            ))}
          </Box>
          <Box marginTop={1} flexDirection="column">
            <Button key={'toggle:' + ep.name} label={ep.enabled ? 'Désactiver' : 'Activer'} onPress={act(() => runCommand($, (ep.enabled ? 'disable ' : 'enable ') + ep.name))} />
            <Button key={'refresh:' + ep.name} label="Rafraîchir" onPress={act(() => runCommand($, 'refresh ' + ep.name))} />
            {st.confirm === ep.name ? (
              <Button key={'remove:' + ep.name} label="Confirmer la suppression" onPress={act(() => runCommand($, 'remove ' + ep.name), { mode: 'list', sel: '' })} />
            ) : (
              <Button key={'remove:' + ep.name} label="Supprimer" onPress={() => go({ confirm: ep.name, msg: '' })} />
            )}
            <Button key="back" label="← Retour" hotkey="b" onPress={() => go({ mode: 'list', sel: '', msg: '', confirm: '' })} />
          </Box>
          {note}
        </Box>
      )
    }

    // Liste des serveurs
    return (
      <Box flexDirection="column">
        <Text>
          <Text bold color="claude">Serveurs locaux</Text>
          <Text dimColor>  ·  modèle actif : {current || '?'}</Text>
        </Text>
        {data.endpoints.length === 0 && (
          <Box marginTop={1}>
            <Text dimColor>Aucun serveur pour l'instant.</Text>
          </Box>
        )}
        <Box marginTop={1} flexDirection="column">
          {data.endpoints.map((x) => (
            <Button key={'open:' + x.name} onPress={() => go({ mode: 'detail', sel: x.name, msg: '', confirm: '' })}>
              <Text color={x.enabled ? 'success' : 'inactive'}>{x.enabled ? '●' : '○'} </Text>
              {x.name} <Text dimColor>{x.url} · {x.models.length} modèle{x.models.length > 1 ? 's' : ''}</Text>
              {x.models.some((m) => m.alias === current) && <Text color="suggestion" bold> · actif</Text>}
            </Button>
          ))}
          <Button key="add" label="+ Ajouter un serveur" hotkey="a" onPress={() => go({ mode: 'add', msg: '' })} />
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Button key="claude" label="Revenir sur Claude" hotkey="c" onPress={act(() => runCommand($, 'use claude'))} />
          <Button key="refresh-all" label="Tout rafraîchir" hotkey="r" onPress={act(() => runCommand($, 'refresh'))} />
        </Box>
        {note}
        <Box marginTop={1}>
          <Text dimColor>↑↓ naviguer · Entrée choisir · Échap fermer</Text>
        </Box>
      </Box>
    )
  })

  on('command.run', { command: 'endpoint' }, async ($, e) => {
    // /endpoint seul : le menu interactif (sans surface pour l'afficher, la liste en texte)
    if (!(e.args ?? '').trim()) {
      try {
        await update($, menu, (m): Menu => ({ ...m, mode: 'list', sel: '', msg: '', confirm: '', tick: m.tick + 1 }))
        const opened = await $.ui.open({ id: PANE, title: 'Serveurs locaux', focus: true, closeOnEscape: true, rows: 16 })
        if (opened.isPlaced) return { text: 'Menu ouvert (Échap pour le fermer). /endpoint help liste les sous-commandes.', isTextDisplayOnly: true }
      } catch {
        /* pas de surface : on retombe sur la liste */
      }
    }
    let text: string
    try {
      text = await runCommand($, e.args ?? '')
    } catch (err: any) {
      text = 'Erreur : ' + String(err?.message ?? err)
    }
    return { text, isTextDisplayOnly: true }
  })

  // Un pas de tour = une requete modele : on cale l'environnement du moteur sur le modele actif
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId && !e.model.startsWith(PREFIX)) lastClaude = e.model
    if (!e.agentId) {
      try {
        await syncEnv($, e.model)
      } catch {
        /* sans importance */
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

  // Le coeur : seules les requetes d'inference du moteur dont le modele est local sont reecrites.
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

    // Verification d'existence d'un modele : on repond pour les alias locaux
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
        const key = name.startsWith('mcp__') ? (name.split('__')[1] ?? '?') : '(outils integres)'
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
      // Alias local mais endpoint supprime ou desactive : on repond ici, rien ne part vers Anthropic
      if (asked.startsWith(PREFIX)) {
        return done('refused', {
          value: jsonAnswer(404, apiError('not_found_error', 'Modele local « ' + asked + ' » introuvable ou endpoint desactive (/endpoint list).')),
        })
      }
      // Requete annexe d'une session locale (titre, resume, sous-agent Haiku...) : elle suit le modele local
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
      // Recherche web serveur, verdict de securite : executes par un modele Claude avec le login claude.ai
      body.model = hasServerSearch ? data.prefs.webSearchModel : GUARD_MODEL
      return done('claude-swap', next({ ...e, init: { ...e.init, body: JSON.stringify(body) } }))
    }

    const { ep, m } = target
    const converted = convert(body, m, data.prefs)
    lastBodyChars = converted.chars
    extra = { est: converted.est, ctx: m.ctx, maxTokens: converted.body.max_tokens }

    if (isCount) return { value: jsonAnswer(200, { input_tokens: converted.est }) }

    // Trop long pour la fenetre du serveur : meme message que l'API, le moteur compacte alors la conversation
    if (m.ctx && converted.est + 512 > m.ctx) {
      return done('too-long', {
        value: jsonAnswer(400, apiError('invalid_request_error', 'prompt is too long: ' + converted.est + ' tokens > ' + m.ctx + ' maximum')),
      })
    }

    // En-tetes neufs : aucun identifiant de session ni jeton OAuth ne part vers le serveur local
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
    // En cas de panne du hook, une requete a destination d'un modele local ne doit pas partir chez Anthropic
    if (next.called) return next(e)
    const raw = typeof e.init?.body === 'string' ? e.init.body : ''
    if (raw.includes('"model":"' + PREFIX)) {
      return { value: jsonAnswer(502, apiError('api_error', 'switchyard : le routage a echoue, requete non envoyee.')) }
    }
    return next(e)
  })
}
