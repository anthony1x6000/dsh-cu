/**
 * Computer use on KDE Plasma for DeepSeek Harness.
 *
 * Registers the model-facing tool surface — windows, screenshots, pointer and
 * keyboard input, the accessibility tree, app launch, flatpak, clipboard — and
 * delegates every desktop operation to a bundled Python bridge
 * (`bin/dsh-cu-bridge`) that it spawns once and keeps resident.
 *
 * Why a bridge instead of doing the work here:
 *
 * * Input injection is EIS over a socket that KWin hands out with a cookie;
 *   libei (a C library) speaks that protocol, and the handshake must be kept
 *   alive across calls.
 * * PyGObject's AT-SPI binding binds its D-Bus connections once per process, so
 *   the accessibility tree wants a long-lived process too.
 *
 * The two halves of the flatpak story live on both sides of this boundary and
 * are the reason the plugin exists: KWin reports a sandboxed app's own pid while
 * AT-SPI reports the sandbox's `xdg-dbus-proxy` pid, and only the instance's
 * `app-flatpak-<app-id>-<n>.scope` cgroup ties them together. Window listing and
 * the accessibility tree therefore report a `flatpakAppId`, and app launch waits
 * for the window whose scope belongs to the app it started instead of guessing.
 *
 * Definitions are built by hand against the registry's raw JSON Schema contract
 * (the same shape `@deepseek-ai/dsh-mcp-client` builds MCP tools from), so this
 * file imports no package — only Node builtins — and can be loaded from a
 * profile patch with no install step, exactly like the reference plugin.
 *
 * Derived from kwin-mcp (MIT, Copyright (c) 2026 Byeonghoon Yoo) — see NOTICE.
 *
 * @module dsh-cu
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'computer-use-plasma'

/** The tool registry is the one hard dependency; the bridge is loaded from config. */
export const inject = ['tools']

/** Default interpreter used to launch the bridge. */
export const DEFAULT_PYTHON = 'python3'

/** Relative path of the bridge launcher inside this package. */
export const LAUNCHER_RELATIVE_PATH = 'bin/dsh-cu-bridge'

/** Package specifier of the harness tools module, used only to validate schemas. */
export const TOOLS_SPECIFIER = '@deepseek-ai/dsh-tools'

/** Default prefix every registered tool name starts with. */
export const DEFAULT_TOOL_PREFIX = 'cu_'

/** Default per-request budget for a bridge operation (ms). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

/** Default budget for `cu_launch`, which waits for a window to appear (ms). */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000

/** Default long-edge bound for screenshots; 0 keeps the capture at full size. */
export const DEFAULT_SCREENSHOT_MAX_EDGE = 0

/** Default minutes before a remote-desktop agent is asked whether it still needs the desktop. */
export const DEFAULT_STILL_USING_MINUTES = 30

/** Default Tailcat session lifetime (24 hours). */
export const DEFAULT_TAILCAT_SESSION_MAX_RUNTIME_SEC = 86_400

/** Default lead time before Tailcat expiry for the renewal reminder (1 hour). */
export const DEFAULT_TAILCAT_WARNING_LEAD_SEC = 3_600

/** How long a disposed bridge gets to exit on its own before it is killed (ms). */
export const DISPOSE_GRACE_MS = 2_000

/**
 * Plugin configuration. Every field is optional; the environment fills the gaps
 * (`DSH_CU_PYTHON`, `DSH_CU_SCRIPT_DIR`, `DSH_CU_STATE_DIR`,
 * `DSH_CU_SCREENSHOT_DIR`).
 */
export interface Config {
  /** Interpreter used to run the bridge. Default `python3`. */
  python?: string
  /** Absolute path to the launcher, when it was moved out of this package. */
  bridgePath?: string
  /**
   * Argv of an external bridge process, when the bridge does not run from this
   * package. The command must speak the bridge protocol on stdio (`--serve` for
   * the bundled launcher). The first element is the executable; the rest are
   * passed verbatim. A tailcat client that reaches
   * `tailcat serve exec -- dsh-cu-bridge --serve` is one example. Mutually
   * exclusive with `bridgePath`.
   */
  bridgeCommand?: string[]
  /**
   * Directory KWin can read for the temporary scripts window control needs.
   * Set this when the harness runs with a private `/tmp` (a sandbox), because
   * KWin is a different process and cannot see a private mount.
   */
  scriptDir?: string
  /** Directory for bridge logs and the default screenshot location. */
  stateDir?: string
  /**
   * Directory screenshots are written to. A local bridge writes there; with a
   * `bridgeCommand` the fetched remote frame is saved there on the DSH host.
   */
  screenshotDir?: string
  /** Per-request budget in milliseconds. Default 60000. */
  requestTimeoutMs?: number
  /** Budget for launching an app and waiting for its window. Default 20000. */
  launchTimeoutMs?: number
  /**
   * Prefix for every tool name. Default `cu_`. A remote desktop with a
   * `desktopName` appends `_<desktopName>` to every tool name.
   */
  toolPrefix?: string
  /**
   * Register the input, launch, and clipboard tools. Default true. Set false to
   * expose an observation-only surface (windows, screenshots, accessibility).
   */
  enableInput?: boolean
  /** Register the bundled skill that explains the observe/act/verify loop. Default true. */
  enableSkill?: boolean
  /**
   * Name of the remote desktop. Appended to every remote tool name and every
   * fetched screenshot filename (`cu_screenshot_ally`, `shot_ally.jpg`) and
   * shown in tool descriptions, results and the idle check-in. Must match
   * `[A-Za-z0-9_-]+`. Ignored for a local bridge.
   */
  desktopName?: string
  /**
   * Actual machine behind the remote bridge, such as `ally`. Shown in the
   * remote banner and status payload while `desktopName` stays generic.
   * Must match `[A-Za-z0-9_-]+`. Ignored for a local bridge.
   */
  machineName?: string
  /**
   * Minutes after the last remote computer-use call before the agent is asked
   * whether it still needs the remote desktop. Default 30; 0 disables. Only a
   * `bridgeCommand` (remote) deployment arms the timer.
   */
  stillUsingMinutes?: number
  /**
   * Lifetime of the remote Tailcat session in seconds. Default 86400 (24 hours).
   * Around one hour before this lifetime ends, agents that used the remote
   * desktop are asked whether to renew. Ignored for a local bridge.
   */
  tailcatSessionMaxRuntimeSec?: number
  /**
   * Seconds before the Tailcat lifetime ends when the renewal reminder fires.
   * Default 3600 (one hour). 0 fires at expiry. Ignored for a local bridge.
   */
  tailcatWarningLeadSec?: number
  /** Extra environment variables for the bridge, merged last. */
  env?: Record<string, string>
}

/** The subset of the Cordis context this plugin uses. */
export interface PluginContext {
  tools: {
    register(definition: unknown): () => void
    /** Optional registry lookup, used to detect a mounted `rw_tailcat` tool. */
    get?(name: string): unknown
  }
  get?(service: string): unknown
  /** Injectable one-shot scheduler; defaults to ref'd `setTimeout`. */
  schedule?(callback: () => void, ms: number): unknown
  /** Cancel a handle returned by `schedule`. */
  clearSchedule?(handle: unknown): void
  logger?: {
    info(message: string, ...rest: unknown[]): void
    warn(message: string, ...rest: unknown[]): void
    error(message: string, ...rest: unknown[]): void
  }
  on?(event: string, listener: (...args: unknown[]) => void): () => void
}

/** Resolved configuration, with every default applied and every type checked. */
export interface ResolvedConfig {
  python: string
  bridgePath: string | undefined
  bridgeCommand: string[] | undefined
  scriptDir: string | undefined
  stateDir: string | undefined
  screenshotDir: string | undefined
  requestTimeoutMs: number
  launchTimeoutMs: number
  toolPrefix: string
  enableInput: boolean
  enableSkill: boolean
  desktopName: string | undefined
  machineName: string | undefined
  stillUsingMinutes: number
  tailcatSessionMaxRuntimeSec: number
  tailcatWarningLeadSec: number
  env: Record<string, string>
}

/** How a screenshot result from an external bridge is made readable locally. */
export interface ScreenshotTransfer {
  /** Fetch the frame over the bridge instead of trusting the returned path. */
  fetch: boolean
  /** Local directory fetched frames are written to. */
  directory: string
}

/** One JSON-RPC request awaiting its response frame. */
interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

/** A transport- or operation-level failure, carrying the bridge's own code. */
export class BridgeError extends Error {
  /** Machine-routable code from the bridge (`NO_SUCH_WINDOW`, `EIS_UNAVAILABLE`, ...). */
  readonly code: string
  /** Optional structured detail from the bridge. */
  readonly detail: unknown

  /**
   * @param message - human-readable failure.
   * @param code - machine-routable code.
   * @param detail - optional structured detail.
   */
  constructor(message: string, code = 'BRIDGE_ERROR', detail?: unknown) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.detail = detail
  }
}

/** Read a positive integer out of plugin config, or fall back. */
function positiveInt(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`dsh-cu: ${label} must be a positive number, got ${String(value)}`)
  }
  return value
}

/** Read a non-negative number out of plugin config, or fall back. */
function nonNegativeNumber(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`dsh-cu: ${label} must be a non-negative number, got ${String(value)}`)
  }
  return value
}

/** Read an optional string out of plugin config. */
function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`dsh-cu: ${label} must be a string`)
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Read an optional argv list; every token is one process argument. */
function optionalCommand(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string')) {
    throw new Error(`dsh-cu: ${label} must be a non-empty array of strings`)
  }
  const argv = value as string[]
  if (argv[0].length === 0) {
    throw new Error(`dsh-cu: ${label} must start with an executable`)
  }
  if (argv.some((item) => item.includes('\0'))) {
    throw new Error(`dsh-cu: ${label} must not contain a NUL byte`)
  }
  return [...argv]
}

/**
 * Apply defaults and validate one plugin config object.
 * @param config - raw plugin config, possibly empty.
 * @returns the resolved configuration.
 */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(config.env ?? {})) {
    env[key] = String(value)
  }
  const prefix = config.toolPrefix ?? DEFAULT_TOOL_PREFIX
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/u.test(prefix)) {
    throw new Error(`dsh-cu: toolPrefix must match [A-Za-z][A-Za-z0-9_-]*, got ${JSON.stringify(prefix)}`)
  }
  const desktopName = optionalString(config.desktopName, 'desktopName')
  if (desktopName !== undefined && !/^[A-Za-z0-9_-]+$/u.test(desktopName)) {
    throw new Error(`dsh-cu: desktopName must match [A-Za-z0-9_-]+, got ${JSON.stringify(desktopName)}`)
  }
  const machineName = optionalString(config.machineName, 'machineName')
  if (machineName !== undefined && !/^[A-Za-z0-9_-]+$/u.test(machineName)) {
    throw new Error(`dsh-cu: machineName must match [A-Za-z0-9_-]+, got ${JSON.stringify(machineName)}`)
  }
  const bridgePath = optionalString(config.bridgePath, 'bridgePath')
  const bridgeCommand = optionalCommand(config.bridgeCommand, 'bridgeCommand')
  if (bridgePath !== undefined && bridgeCommand !== undefined) {
    throw new Error('dsh-cu: bridgeCommand and bridgePath cannot both be set')
  }
  return {
    python: config.python ?? process.env.DSH_CU_PYTHON ?? DEFAULT_PYTHON,
    bridgePath,
    bridgeCommand,
    scriptDir: optionalString(config.scriptDir, 'scriptDir') ?? optionalString(process.env.DSH_CU_SCRIPT_DIR, 'DSH_CU_SCRIPT_DIR'),
    stateDir: optionalString(config.stateDir, 'stateDir') ?? optionalString(process.env.DSH_CU_STATE_DIR, 'DSH_CU_STATE_DIR'),
    screenshotDir: optionalString(config.screenshotDir, 'screenshotDir')
      ?? optionalString(process.env.DSH_CU_SCREENSHOT_DIR, 'DSH_CU_SCREENSHOT_DIR'),
    requestTimeoutMs: positiveInt(config.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 'requestTimeoutMs'),
    launchTimeoutMs: positiveInt(config.launchTimeoutMs, DEFAULT_LAUNCH_TIMEOUT_MS, 'launchTimeoutMs'),
    toolPrefix: prefix,
    enableInput: config.enableInput !== false,
    enableSkill: config.enableSkill !== false,
    desktopName,
    machineName,
    stillUsingMinutes: nonNegativeNumber(config.stillUsingMinutes, DEFAULT_STILL_USING_MINUTES, 'stillUsingMinutes'),
    tailcatSessionMaxRuntimeSec: positiveInt(
      config.tailcatSessionMaxRuntimeSec,
      DEFAULT_TAILCAT_SESSION_MAX_RUNTIME_SEC,
      'tailcatSessionMaxRuntimeSec',
    ),
    tailcatWarningLeadSec: nonNegativeNumber(
      config.tailcatWarningLeadSec,
      DEFAULT_TAILCAT_WARNING_LEAD_SEC,
      'tailcatWarningLeadSec',
    ),
    env,
  }
}

/** Identity of the desktop behind a remote bridge. */
export interface RemoteDesktop {
  /** Hostname of the DSH host; bash and file tools act there. */
  host: string
  /** Configured remote desktop name, such as `remote_access`. */
  name?: string
  /** Actual machine behind the bridge, such as `ally`. */
  machineName?: string
}

/**
 * Resolve the remote desktop identity from a configuration.
 * @param config - resolved plugin configuration.
 * @param localHost - hostname of the DSH host.
 * @returns undefined for a local bridge.
 */
export function remoteDesktopInfo(config: ResolvedConfig, localHost: string): RemoteDesktop | undefined {
  if (config.bridgeCommand === undefined) return undefined
  const desktop: RemoteDesktop = { host: localHost }
  if (config.desktopName !== undefined) desktop.name = config.desktopName
  if (config.machineName !== undefined) desktop.machineName = config.machineName
  return desktop
}

/**
 * The suffix appended to remote tool names and fetched screenshot filenames.
 * @param desktop - remote desktop identity.
 * @returns `_<name>`, or an empty string when the remote desktop has no name.
 */
export function remoteDesktopSuffix(desktop: RemoteDesktop | undefined): string {
  return desktop?.name === undefined ? '' : `_${desktop.name}`
}

/**
 * The kebab-case suffix appended to the remote skill name. Tool names may use
 * underscores, but the skill registry requires lowercase kebab-case.
 * @param desktop - remote desktop identity.
 * @returns `-<kebab-name>`, or an empty string when the remote desktop has no name.
 */
export function remoteDesktopSkillSuffix(desktop: RemoteDesktop | undefined): string {
  if (desktop?.name === undefined) return ''
  const kebab = desktop.name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
  return kebab.length === 0 ? '' : `-${kebab}`
}

/**
 * Short identity line carried by every remote tool description and result.
 * @param desktop - remote desktop identity.
 * @param prefix - tool-name prefix.
 * @returns the banner text.
 */
export function remoteDesktopBanner(desktop: RemoteDesktop, prefix: string = DEFAULT_TOOL_PREFIX): string {
  const who = desktop.name === undefined ? 'Remote desktop' : `Remote desktop "${desktop.name}"`
  const machine = desktop.machineName === undefined ? '' : ` (machine: ${desktop.machineName})`
  const tools = desktop.name === undefined ? `${prefix}*` : `${prefix}*_${desktop.name}`
  return `${who}${machine} — NOT this machine; bash/file = ${desktop.host}. ${tools} drive that desktop only. Do not mix.`
}

/**
 * Rewrite the literal `cu_*` tool names in model-facing text to the names this
 * deployment actually registers, so a remote desktop with a suffix never tells
 * an agent to call a bare `cu_screenshot` that does not exist.
 * @param text - description, skill body, or parameter description.
 * @param desktop - remote desktop identity.
 * @param prefix - tool-name prefix.
 * @returns text with every known tool name replaced.
 */
export function rewriteToolNames(text: string, desktop: RemoteDesktop | undefined, prefix: string): string {
  if (desktop === undefined) return text
  const suffix = remoteDesktopSuffix(desktop)
  const names = new Map(TOOL_SPECS.map((spec) => [`cu_${spec.suffix}`, `${prefix}${spec.suffix}${suffix}`]))
  const star = `${prefix}*${suffix}`
  return text.replace(/\bcu_(?:\*|[a-z_]+)(?![A-Za-z0-9_])/gu, (match) => match === 'cu_*' ? star : (names.get(match) ?? match))
}

/** The desktop label used inside the idle check-in message. */
function remoteDesktopLabel(desktop: RemoteDesktop): string {
  const base = desktop.name === undefined ? 'the remote desktop' : `the remote desktop "${desktop.name}"`
  return desktop.machineName === undefined ? base : `${base} (machine: ${desktop.machineName})`
}

/** A session that receives the remote-desktop idle check-in. */
export interface ReminderTarget {
  id: string
  header?: {
    id?: string
    origin?: string
    delegationDepth?: number
  }
}

/** Timer hooks, injectable so tests use a fake clock. */
export interface ReminderTimers {
  set(callback: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const DEFAULT_REMINDER_TIMERS: ReminderTimers = {
  set(callback, ms) {
    const handle = setTimeout(callback, ms)
    handle.unref?.()
    return handle
  },
  clear(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/** True for a session that belongs to a subagent. */
export function isSubagentHeader(header: ReminderTarget['header']): boolean {
  return header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0
}

/**
 * Extract the session identity that made a tool call.
 * @param agent - the harness Agent passed to tool execution.
 * @returns the session id and the header fields that choose the delivery route.
 */
export function reminderTarget(agent: unknown): ReminderTarget | undefined {
  if (!isRecord(agent)) return undefined
  const session = isRecord(agent.session) ? agent.session : undefined
  const header = session !== undefined && isRecord(session.header) ? session.header : undefined
  const candidates = [header?.id, session?.id, agent.id]
  const rawId = candidates.find((value): value is string => typeof value === 'string' && value.trim().length > 0)
  if (rawId === undefined) return undefined
  const id = rawId.trim()
  if (header === undefined) return { id }
  const targetHeader: NonNullable<ReminderTarget['header']> = {}
  if (typeof header.id === 'string') targetHeader.id = header.id
  if (typeof header.origin === 'string') targetHeader.origin = header.origin
  if (typeof header.delegationDepth === 'number') targetHeader.delegationDepth = header.delegationDepth
  return { id, header: targetHeader }
}

function pluginService(ctx: PluginContext, name: string): unknown {
  try {
    return ctx.get?.(name)
  } catch {
    return undefined
  }
}

/** Source kind stamped on plugin-authored first-use user messages. */
const FIRST_USE_SOURCE_KIND = 'cu-first-use'

/**
 * Build a user message shaped like the harness's `createUserMessage`, using
 * the `llm` service factory when it is mounted and falling back to a plain
 * identified message otherwise. Session restore requires a non-empty `id`.
 * @param ctx - plugin context that may expose `llm`.
 * @param text - message text.
 * @param kind - source kind.
 * @returns the message object.
 */
export function createUserMessageLike(ctx: PluginContext, text: string, kind = FIRST_USE_SOURCE_KIND): {
  id: string
  role: 'user'
  content: Array<{ type: 'text', text: string }>
  source: { kind: string }
} {
  const content = [{ type: 'text' as const, text }]
  const source = { kind }
  const llm = pluginService(ctx, 'llm')
  const llmDefault = isRecord(llm) && isRecord(llm.default) ? llm.default : undefined
  const factory = isRecord(llm) && typeof llm.createUserMessage === 'function'
    ? llm.createUserMessage as (input: { content: unknown, source: unknown }) => unknown
    : llmDefault !== undefined && typeof llmDefault.createUserMessage === 'function'
      ? (llmDefault.createUserMessage as (input: { content: unknown, source: unknown }) => unknown).bind(llmDefault)
      : undefined
  if (factory !== undefined) {
    try {
      const built = factory({ content, source })
      if (isRecord(built) && typeof built.id === 'string' && built.id.length > 0) {
        return {
          id: built.id,
          role: 'user',
          content: Array.isArray(built.content) ? built.content as Array<{ type: 'text', text: string }> : content,
          source: isRecord(built.source) ? built.source as { kind: string } : source,
        }
      }
    } catch {
      // Fall through to the identified fallback message.
    }
  }
  return { id: randomUUID(), role: 'user', content, source }
}

/**
 * Deliver the first-use guidance as a user message: prepend it to the live
 * agent inbox when available, otherwise queue it through `deliverReminder`.
 * Never throws; returns whether any delivery route accepted it.
 * @param ctx - plugin context.
 * @param agent - the agent that called the remote tool.
 * @param message - guidance text.
 * @returns true when the message was queued or delivered.
 */
async function deliverFirstUse(ctx: PluginContext, agent: unknown, message: string): Promise<boolean> {
  const inbox = isRecord(agent) && isRecord(agent.inbox) ? agent.inbox : undefined
  if (inbox !== undefined && typeof inbox.prepend === 'function') {
    try {
      ;(inbox.prepend as (target: string, msg: unknown) => void)(
        'next-step',
        createUserMessageLike(ctx, message),
      )
      return true
    } catch (error) {
      ctx.logger?.warn?.(
        `dsh-cu: first-use inbox delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  const target = reminderTarget(agent)
  if (target === undefined) return false
  try {
    await deliverReminder(ctx, target, message)
    return true
  } catch (error) {
    ctx.logger?.warn?.(
      `dsh-cu: first-use guidance delivery failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  }
}

/**
 * Tracks which agent threads have already received the remote first-use guide.
 * One guide per thread, even when the first call fails or delivery is missing.
 */
export class RemoteFirstUseTracker {
  private readonly seen = new Set<string>()
  private readonly anonymous = new WeakMap<object, string>()
  private nextAnonymous = 1

  private keyFor(agent: unknown): string | undefined {
    const target = reminderTarget(agent)
    if (target !== undefined) return target.id
    if (!isRecord(agent)) return undefined
    const existing = this.anonymous.get(agent)
    if (existing !== undefined) return existing
    const key = `anonymous:${String(this.nextAnonymous++)}`
    this.anonymous.set(agent, key)
    return key
  }

  /** Consume the first use of a key: true only the first time. */
  firstUse(key: string): boolean {
    if (key.length === 0 || this.seen.has(key)) return false
    this.seen.add(key)
    return true
  }

  /** True the first time this agent calls a remote tool, false after that. */
  consume(agent: unknown): boolean {
    const key = this.keyFor(agent)
    return key !== undefined && this.firstUse(key)
  }

  /**
   * Consume first use for the agent and deliver the guide. Returns true only
   * when this call was the first for the thread and a route accepted it.
   */
  async announceFirstUse(ctx: PluginContext, agent: unknown, message: string): Promise<boolean> {
    if (!this.consume(agent)) return false
    return await deliverFirstUse(ctx, agent, message)
  }
}

/**
 * True when the deployment can renew Tailcat through the remote plugin: its
 * `dshRemote` service is mounted or `rw_tailcat` is a registered tool.
 * @param ctx - plugin context.
 * @returns whether `rw_tailcat(action="renew", ...)` is available.
 */
export function hasTailcatRenewal(ctx: PluginContext): boolean {
  const remote = pluginService(ctx, 'dshRemote')
  if (remote !== undefined && remote !== null) return true
  try {
    const registry = ctx.tools
    const lookup = registry !== undefined ? registry.get : undefined
    if (lookup !== undefined && lookup.call(registry, 'rw_tailcat') !== undefined) return true
  } catch {
    // An older registry has no lookup method, or the tool is not there.
  }
  return false
}

/** Human duration for Tailcat lifetimes and lead times. */
function durationWords(seconds: number): string {
  const rounded = Math.max(0, Math.round(seconds))
  if (rounded >= 3600 && rounded % 3600 === 0) {
    const hours = rounded / 3600
    return hours === 1 ? '1 hour' : `${String(hours)} hours`
  }
  if (rounded >= 60 && rounded % 60 === 0) {
    const minutes = rounded / 60
    return minutes === 1 ? '1 minute' : `${String(minutes)} minutes`
  }
  return rounded === 1 ? '1 second' : `${String(rounded)} seconds`
}

/**
 * The first-use operating model for a remote desktop bridge. Covers Tailscale
 * authentication, the Tailcat persistent SSH route and its lifetime, the
 * username requirement, the Tailscale SSH check link goal, and local/remote
 * separation.
 * @param desktop - remote desktop identity.
 * @param prefix - tool-name prefix.
 * @param maxRuntimeSec - Tailcat session lifetime in seconds.
 * @returns the guidance text.
 */
export function remoteFirstUseGuidance(
  desktop: RemoteDesktop,
  prefix: string = DEFAULT_TOOL_PREFIX,
  maxRuntimeSec: number = DEFAULT_TAILCAT_SESSION_MAX_RUNTIME_SEC,
): string {
  const tools = desktop.name === undefined ? `${prefix}*` : `${prefix}*_${desktop.name}`
  const localTools = desktop.name === undefined ? `${prefix}*` : `${prefix}*_<desktopName>`
  return [
    remoteDesktopBanner(desktop, prefix),
    '',
    'Remote desktop operating model (first use):',
    `- Authentication is through Tailscale.`,
    `- Tailcat is the persistent SSH route to this remote desktop.`,
    `- Tailcat expires in ${durationWords(maxRuntimeSec)} and persists across turns while this session stays active.`,
    `- If the machine has no saved username (for example a newly added machine), ask the user what username to log in as and save it for that machine.`,
    `- Once a username exists, your PRIMARY GOAL on a Tailscale SSH check is to return the exact https://login.tailscale.com/a/... authentication link to the user, wait for approval, and retry. Never probe SSH, LAN, or Tailscale directly and do not give up.`,
    `- Remote desktop tools are NOT this machine. Do not mix them with local ${prefix}* tools or bash/file tools; use ${tools} for the remote desktop only (parameterized tools are named ${localTools}).`,
    `- Use tool calls, not shell commands.`,
  ].join('\n')
}

/**
 * Text of the renewal reminder delivered around one hour before a remote
 * Tailcat session expires.
 * @param options - desktop label, lead time, and whether rw_tailcat is available.
 * @returns the reminder text.
 */
export function tailcatRenewalMessage(options: {
  desktopLabel: string
  warningLeadSec?: number
  canRenew?: boolean
}): string {
  const leadSec = options.warningLeadSec ?? DEFAULT_TAILCAT_WARNING_LEAD_SEC
  const lead = leadSec === 3600 ? 'an hour' : durationWords(leadSec)
  const renew = options.canRenew === false
    ? 'If yes, renew the tailcat connection in dsh-remote, or ask the user to renew it.'
    : 'If yes, call rw_tailcat(action="renew", seconds=...) with any desired seconds (for example 86400 for 24 hours).'
  return `Tailcat session reminder: Tailcat expires in about ${lead} for ${options.desktopLabel}. `
    + `Do you want to renew it? ${renew} Reply with your choice; do not call remote desktop tools just to answer.`
}

/** Options for {@link RemoteTailcatExpiryReminder}. */
export interface RemoteTailcatExpiryReminderOptions {
  maxRuntimeSec: number
  warningLeadSec: number
  desktopLabel: string
  deliver: (target: ReminderTarget, message: string) => Promise<void> | void
  schedule?: (callback: () => void, ms: number) => unknown
  clearSchedule?: (handle: unknown) => void
  canRenew?: boolean | (() => boolean)
  onError?: (error: unknown) => void
}

const DEFAULT_EXPIRY_TIMERS = {
  schedule(callback: () => void, ms: number): unknown {
    const handle = setTimeout(callback, ms)
    handle.unref?.()
    return handle
  },
  clearSchedule(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/**
 * One-shot Tailcat expiry reminder for the remote desktop session. Armed by the
 * first remote use; when it fires (warningLeadSec before maxRuntimeSec) every
 * agent that used the remote desktop is asked whether to renew.
 */
export class RemoteTailcatExpiryReminder {
  private readonly delayMs: number
  private readonly warningLeadSec: number
  private readonly desktopLabel: string
  private readonly deliver: RemoteTailcatExpiryReminderOptions['deliver']
  private readonly schedule: (callback: () => void, ms: number) => unknown
  private readonly clearSchedule: (handle: unknown) => void
  private readonly canRenew: () => boolean
  private readonly onError: ((error: unknown) => void) | undefined
  private readonly holders = new Map<string, ReminderTarget>()
  private handle: unknown = undefined
  private token: object | undefined
  private fired = false
  private disposed = false

  constructor(options: RemoteTailcatExpiryReminderOptions) {
    if (!Number.isFinite(options.maxRuntimeSec) || options.maxRuntimeSec <= 0) {
      throw new Error('dsh-cu: tailcat session lifetime must be positive')
    }
    this.warningLeadSec = options.warningLeadSec
    const leadMs = Math.max(0, options.warningLeadSec) * 1000
    this.delayMs = Math.max(0, options.maxRuntimeSec * 1000 - leadMs)
    this.desktopLabel = options.desktopLabel
    this.deliver = options.deliver
    this.schedule = options.schedule ?? DEFAULT_EXPIRY_TIMERS.schedule
    this.clearSchedule = options.clearSchedule ?? DEFAULT_EXPIRY_TIMERS.clearSchedule
    const canRenew = options.canRenew
    this.canRenew = typeof canRenew === 'function' ? canRenew : () => canRenew !== false
    this.onError = options.onError
  }

  /** Register an agent that used the remote desktop; arms the timer once. */
  use(agent: unknown): void {
    if (this.disposed) return
    const target = reminderTarget(agent)
    if (target === undefined) return
    if (!this.holders.has(target.id)) {
      this.holders.set(target.id, target)
      // An agent's header route is fixed at first use.
    }
    if (this.fired || this.token !== undefined) return
    const token = {}
    this.token = token
    let handle: unknown
    try {
      handle = this.schedule(() => {
        if (this.token !== token) return
        this.token = undefined
        this.handle = undefined
        this.fire()
      }, this.delayMs)
    } catch (error) {
      if (this.token === token) this.token = undefined
      this.onError?.(error)
      return
    }
    if (this.token === token) this.handle = handle
  }

  private fire(): void {
    if (this.disposed || this.fired) return
    this.fired = true
    const targets = [...this.holders.values()]
    const message = tailcatRenewalMessage({
      desktopLabel: this.desktopLabel,
      warningLeadSec: this.warningLeadSec,
      canRenew: this.safeCanRenew(),
    })
    for (const target of targets) {
      try {
        const result = this.deliver(target, message)
        if (result !== undefined) {
          void Promise.resolve(result).catch((error) => this.onError?.(error))
        }
      } catch (error) {
        this.onError?.(error)
      }
    }
  }

  private safeCanRenew(): boolean {
    try {
      return this.canRenew()
    } catch {
      return false
    }
  }

  /** Cancel the pending reminder and forget the holders. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.handle !== undefined) this.clearSchedule(this.handle)
    this.handle = undefined
    this.token = undefined
    this.holders.clear()
  }
}

/**
 * Read an optional timer hook from the context without assuming the property
 * exists. Cordis proxies throw on undeclared property access, and this plugin
 * injects only `tools`; a missing or guarded hook falls back to default timers.
 * @param ctx - plugin context.
 * @param property - `schedule` or `clearSchedule`.
 * @returns the hook, or undefined when the host does not expose it.
 */
function timerHook<K extends 'schedule' | 'clearSchedule'>(ctx: PluginContext, property: K): PluginContext[K] {
  try {
    const value = ctx[property]
    return typeof value === 'function' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Build the Tailcat expiry reminder for a remote bridge and its context hooks.
 * @param ctx - plugin context (clock, scheduler, delivery services).
 * @param config - resolved configuration.
 * @param desktop - derived remote identity.
 * @returns the reminder, or undefined for a local bridge.
 */
export function createTailcatExpiryReminder(
  ctx: PluginContext,
  config: ResolvedConfig,
  desktop: RemoteDesktop | undefined,
): RemoteTailcatExpiryReminder | undefined {
  if (desktop === undefined) return undefined
  const schedule = timerHook(ctx, 'schedule')
  const clearSchedule = timerHook(ctx, 'clearSchedule')
  return new RemoteTailcatExpiryReminder({
    maxRuntimeSec: config.tailcatSessionMaxRuntimeSec,
    warningLeadSec: config.tailcatWarningLeadSec,
    desktopLabel: remoteDesktopLabel(desktop),
    canRenew: () => hasTailcatRenewal(ctx),
    schedule: schedule === undefined
      ? DEFAULT_EXPIRY_TIMERS.schedule
      : (callback, ms) => schedule(callback, ms),
    clearSchedule: clearSchedule === undefined
      ? DEFAULT_EXPIRY_TIMERS.clearSchedule
      : (handle) => clearSchedule(handle),
    deliver: (target, message) => deliverReminder(ctx, target, message),
    onError: (error) => {
      ctx.logger?.warn?.(
        `dsh-cu: Tailcat expiry reminder failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    },
  })
}

/**
 * Queue a text prompt into the session that used the remote desktop.
 * @param ctx - plugin context with `sessionController` or `subagents`.
 * @param target - session identity.
 * @param message - prompt text.
 */
export async function deliverReminder(
  ctx: PluginContext,
  target: ReminderTarget,
  message: string,
): Promise<void> {
  const content = [{ type: 'text', text: message }]
  if (isSubagentHeader(target.header)) {
    const runtime = pluginService(ctx, 'subagents') as { prompt?: (request: unknown) => unknown } | undefined
    if (runtime?.prompt === undefined) throw new Error('the subagent runtime is not mounted')
    await runtime.prompt({ requestId: randomUUID(), childSessionId: target.id, delivery: 'queue', content })
    return
  }
  const controller = pluginService(ctx, 'sessionController') as { prompt?: (request: unknown) => unknown } | undefined
  if (controller?.prompt === undefined) throw new Error('the session controller is not mounted')
  await controller.prompt({ requestId: randomUUID(), sessionId: target.id, mode: 'queue', content })
}

function stillUsingMessage(delayMs: number, label: string, tools = 'cu_*'): string {
  const minutes = delayMs / 60_000
  const shown = Number.isInteger(minutes) ? String(minutes) : String(Number(minutes.toFixed(2)))
  const unit = minutes === 1 ? 'minute' : 'minutes'
  return `Remote desktop check-in: you used ${label} ${shown} ${unit} ago. Still using ${label}? `
    + `If not, stop; let display sleep. If yes, continue. Reply text. Do not call ${tools} just to answer.`
}

/** Options for a remote-desktop idle check-in. */
export interface RemoteUseReminderOptions {
  delayMs: number
  deliver: (target: ReminderTarget, message: string) => Promise<void> | void
  timers?: ReminderTimers
  desktopLabel?: string
  toolsLabel?: string
  onError?: (error: unknown) => void
}

/**
 * Per-agent one-shot timer armed by remote computer use. A fresh use resets
 * the timer; expiry asks that same agent whether it still needs the desktop.
 */
export class RemoteUseReminder {
  private readonly delayMs: number
  private readonly deliver: RemoteUseReminderOptions['deliver']
  private readonly timers: ReminderTimers
  private readonly desktopLabel: string
  private readonly toolsLabel: string
  private readonly onError: ((error: unknown) => void) | undefined
  private readonly pending = new Map<string, { handle: unknown; token: object }>()
  private disposed = false

  constructor(options: RemoteUseReminderOptions) {
    if (!Number.isFinite(options.delayMs) || options.delayMs <= 0) {
      throw new Error('dsh-cu: remote check-in delay must be positive')
    }
    this.delayMs = options.delayMs
    this.deliver = options.deliver
    this.timers = options.timers ?? DEFAULT_REMINDER_TIMERS
    this.desktopLabel = options.desktopLabel ?? 'the remote desktop'
    this.toolsLabel = options.toolsLabel ?? 'cu_*'
    this.onError = options.onError
  }

  /** Arm, or re-arm, this agent's check-in. */
  arm(target: ReminderTarget | undefined): void {
    if (this.disposed || target === undefined) return
    const previous = this.pending.get(target.id)
    if (previous !== undefined) this.timers.clear(previous.handle)
    const token = {}
    const handle = this.timers.set(() => {
      const current = this.pending.get(target.id)
      if (current === undefined || current.token !== token) return
      this.pending.delete(target.id)
      if (this.disposed) return
      try {
        const result = this.deliver(target, stillUsingMessage(this.delayMs, this.desktopLabel, this.toolsLabel))
        if (result !== undefined) {
          void Promise.resolve(result).catch((error) => this.onError?.(error))
        }
      } catch (error) {
        this.onError?.(error)
      }
    }, this.delayMs)
    this.pending.set(target.id, { handle, token })
  }

  /** Cancel every pending check-in. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.pending.values()) this.timers.clear(entry.handle)
    this.pending.clear()
  }
}

/**
 * Build the check-in for a remote bridge. Local bridges and `0` minutes never
 * get one.
 * @param ctx - plugin context for prompt delivery.
 * @param config - resolved configuration.
 * @param desktop - derived remote identity; computed when omitted.
 * @returns the reminder, or undefined when it does not apply.
 */
export function createRemoteUseReminder(
  ctx: PluginContext,
  config: ResolvedConfig,
  desktop = remoteDesktopInfo(config, hostname()),
): RemoteUseReminder | undefined {
  if (desktop === undefined || config.stillUsingMinutes === 0) return undefined
  const tools = desktop.name === undefined
    ? `${config.toolPrefix}*`
    : `${config.toolPrefix}*_${desktop.name}`
  return new RemoteUseReminder({
    delayMs: config.stillUsingMinutes * 60_000,
    desktopLabel: remoteDesktopLabel(desktop),
    toolsLabel: tools,
    deliver: (target, message) => deliverReminder(ctx, target, message),
    onError: (error) => {
      ctx.logger?.warn?.(
        `dsh-cu: remote-desktop check-in failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    },
  })
}

/**
 * Walk up from a module URL until the `package.json` naming this package is
 * found, so the plugin works both from `lib/` and straight from `index.ts`.
 * @param startDir - directory of the running module.
 * @returns the package root, or the start directory when no marker is found.
 */
export function findPackageRoot(startDir: string): string {
  let dir = resolve(startDir)
  for (;;) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }
        if (parsed.name === 'dsh-cu') return dir
      } catch {
        // A malformed ancestor manifest is not this plugin's problem.
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return resolve(startDir)
    dir = parent
  }
}

/** Directory of the running module. */
export function moduleDir(): string {
  return dirname(fileURLToPath(import.meta.url))
}

/** This package's root directory, resolved from the running module. */
export function packageRoot(): string {
  return findPackageRoot(moduleDir())
}

/**
 * Resolve the launcher path for this installation.
 * @param config - resolved configuration.
 * @returns the absolute launcher path.
 */
export function launcherPath(config: ResolvedConfig): string {
  if (config.bridgePath !== undefined) return config.bridgePath
  return join(packageRoot(), LAUNCHER_RELATIVE_PATH)
}

/**
 * The directory fetched remote screenshots are written to on the DSH host.
 *
 * `screenshotDir` is the explicit choice, `stateDir/screenshots` matches the
 * bridge's own default, and the OS temp directory is the last resort. The
 * directory belongs to this process, not the desktop, which is the whole point
 * of fetching the bytes.
 * @param config - resolved plugin configuration.
 * @returns an absolute local directory path.
 */
export function transferredScreenshotDir(config: ResolvedConfig): string {
  if (config.screenshotDir !== undefined) return resolve(config.screenshotDir)
  if (config.stateDir !== undefined) return resolve(config.stateDir, 'screenshots')
  return join(tmpdir(), 'dsh-cu-screenshots')
}

/** One newline-delimited JSON-RPC client over a resident bridge process. */
export class BridgeClient {
  private readonly config: ResolvedConfig
  private readonly launcher: string
  private child: ChildProcess | undefined
  private buffer = ''
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private disposed = false

  /**
   * @param config - resolved plugin configuration.
   * @param launcher - absolute path of the bridge launcher.
   */
  constructor(config: ResolvedConfig, launcher: string) {
    this.config = config
    this.launcher = launcher
  }

  /** Whether the bridge process is currently running. */
  get running(): boolean {
    return this.child !== undefined && this.child.exitCode === null && !this.child.killed
  }

  /** Environment for the bridge child: the session plus every configured override. */
  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.config.env, DSH_CU_PYTHON: this.config.python }
    if (this.config.scriptDir !== undefined) env.DSH_CU_SCRIPT_DIR = this.config.scriptDir
    if (this.config.stateDir !== undefined) env.DSH_CU_STATE_DIR = this.config.stateDir
    if (this.config.screenshotDir !== undefined) env.DSH_CU_SCREENSHOT_DIR = this.config.screenshotDir
    return env
  }

  /** Start the bridge process when it is not already running. */
  private ensureChild(): ChildProcess {
    if (this.disposed) throw new BridgeError('the dsh-cu plugin has been disposed', 'DISPOSED')
    if (this.running) return this.child as ChildProcess
    const argv = this.config.bridgeCommand ?? [this.launcher, '--serve']
    if (this.config.bridgeCommand === undefined && !existsSync(this.launcher)) {
      throw new BridgeError(
        `the dsh-cu bridge launcher is missing at ${this.launcher}; reinstall the dsh-cu bundle `
        + 'or point config.bridgePath at it (or set bridgeCommand)',
        'BRIDGE_MISSING',
      )
    }
    const child = spawn(argv[0], argv.slice(1), {
      env: this.childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => this.onData(chunk))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim().length > 0) console.error(`[dsh-cu] ${line.trim()}`)
      }
    })
    child.on('exit', (code, signal) => this.onExit(code, signal))
    child.on('error', (error) => {
      this.failAll(new BridgeError(`the dsh-cu bridge failed to start: ${String(error)}`, 'BRIDGE_SPAWN_FAILED'))
    })
    this.child = child
    return child
  }

  /** Handle one chunk of the response stream, framing on newlines. */
  private onData(chunk: string): void {
    this.buffer += chunk
    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) return
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line.length === 0) continue
      this.onFrame(line)
    }
  }

  /** Resolve or reject one response frame. */
  private onFrame(line: string): void {
    let frame: {
      id?: unknown
      ok?: unknown
      result?: unknown
      error?: { code?: unknown, message?: unknown, detail?: unknown }
    }
    try {
      frame = JSON.parse(line) as typeof frame
    } catch {
      console.error(`[dsh-cu] ignoring an unparsable response line: ${line.slice(0, 200)}`)
      return
    }
    const id = typeof frame.id === 'number' ? frame.id : undefined
    if (id === undefined) return
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (frame.ok === true) {
      pending.resolve(frame.result)
      return
    }
    const code = typeof frame.error?.code === 'string' ? frame.error.code : 'BRIDGE_ERROR'
    const message = typeof frame.error?.message === 'string' ? frame.error.message : 'the bridge reported a failure'
    pending.reject(new BridgeError(message, code, frame.error?.detail))
  }

  /** Reject every in-flight request when the child disappears. */
  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.child = undefined
    const reason = `the dsh-cu bridge exited (code ${String(code)}, signal ${String(signal)})`
    this.failAll(new BridgeError(reason, 'BRIDGE_EXITED'))
  }

  /** Reject every pending request with one error. */
  private failAll(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  /**
   * Run one operation on the bridge.
   * @param op - bridge operation name (`window.list`, `mouse`, ...).
   * @param args - operation arguments.
   * @param options - per-call signal and timeout budget.
   * @returns the operation result as parsed JSON.
   */
  async request(op: string, args: Record<string, unknown>, options: { signal?: AbortSignal, timeoutMs?: number } = {}): Promise<unknown> {
    if (options.signal?.aborted === true) {
      throw new BridgeError('the call was cancelled before it started', 'CANCELLED')
    }
    const child = this.ensureChild()
    const id = this.nextId++
    const timeoutMs = options.timeoutMs ?? this.config.requestTimeoutMs
    return await new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(new BridgeError(
          `the dsh-cu bridge did not answer ${op} within ${timeoutMs}ms`,
          'BRIDGE_TIMEOUT',
        ))
      }, timeoutMs)
      timer.unref?.()
      const onAbort = (): void => {
        const pending = this.pending.get(id)
        if (pending === undefined) return
        this.pending.delete(id)
        clearTimeout(pending.timer)
        pending.reject(new BridgeError('the call was cancelled', 'CANCELLED'))
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      const settle = (fn: () => void): void => {
        options.signal?.removeEventListener('abort', onAbort)
        fn()
      }
      this.pending.set(id, {
        resolve: (value) => settle(() => resolvePromise(value)),
        reject: (error) => settle(() => rejectPromise(error)),
        timer,
      })
      try {
        child.stdin?.write(`${JSON.stringify({ id, op, args })}\n`)
      } catch (error: unknown) {
        this.pending.delete(id)
        clearTimeout(timer)
        settle(() => rejectPromise(new BridgeError(`cannot reach the dsh-cu bridge: ${String(error)}`, 'BRIDGE_WRITE_FAILED')))
      }
    })
  }

  /** True when the bridge answers a liveness probe. */
  async probe(): Promise<boolean> {
    try {
      await this.request('status', {}, { timeoutMs: 30_000 })
      return true
    } catch {
      return false
    }
  }

  /** Ask the bridge to stop and close the child. */
  async dispose(): Promise<void> {
    this.disposed = true
    const child = this.child
    if (child === undefined) return
    try {
      await this.request('shutdown', {}, { timeoutMs: DISPOSE_GRACE_MS })
    } catch {
      // A bridge that cannot answer is torn down below anyway.
    }
    this.child = undefined
    await new Promise<void>((resolvePromise) => {
      if (child.exitCode !== null || child.killed) {
        resolvePromise()
        return
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolvePromise()
      }, DISPOSE_GRACE_MS)
      timer.unref?.()
      child.once('exit', () => {
        clearTimeout(timer)
        resolvePromise()
      })
      child.kill('SIGTERM')
    })
  }
}

/** One registered tool: its schema, its bridge operation, and its behaviour. */
interface ToolSpec {
  /** Tool name without the configured prefix. */
  suffix: string
  /** Model-facing description. */
  description: string
  /** Bridge operation name. */
  op: string
  /** Raw JSON Schema for the arguments (the registry's own contract). */
  parameters: Record<string, unknown>
  /** Cooperative timeout budget in milliseconds. */
  timeoutMs?: number
  /** Whether the call is marked safe to overlap with sibling calls. */
  concurrencySafe: boolean
  /** Whether the tool mutates the desktop (gated by `enableInput`). */
  mutating?: boolean
  /** Fold model arguments into the bridge payload. Defaults to identity. */
  toPayload?(args: Record<string, unknown>): Record<string, unknown>
}

/** One author-facing parameter: JSON Schema keywords plus the DSL's `required` flag. */
export type PropertySpec = Record<string, unknown> & { required?: true }

/**
 * Compile author-facing parameter specs into raw JSON Schema.
 *
 * The distinction this function exists for is easy to get wrong and expensive
 * when you do: the `defineTool` authoring DSL marks a property required *inside*
 * the property (`{ type: 'string', required: true }`), while the schema that
 * actually reaches the model provider is raw JSON Schema, where `required` is an
 * **array of property names on the object**. Sending the DSL form makes the
 * provider reject every request — "True is not of type 'array'" — because tool
 * schemas ship with every call, so one bad schema breaks all of them.
 *
 * Nested object properties are written as raw JSON Schema already (their own
 * `required` arrays are untouched); only the top level of the parameter map uses
 * the flag.
 *
 * @param properties - author-facing parameter specs.
 * @returns the object-rooted raw schema, with a root `required` array.
 */
export function compileParameters(properties: Record<string, PropertySpec>): Record<string, unknown> {
  const compiled: Record<string, unknown> = {}
  const required: string[] = []
  for (const [key, spec] of Object.entries(properties)) {
    const { required: isRequired, ...rest } = spec
    if (isRequired === true) required.push(key)
    compiled[key] = rest
  }
  const schema: Record<string, unknown> = {
    type: 'object',
    properties: compiled,
    additionalProperties: false,
  }
  if (required.length > 0) schema.required = required
  return schema
}

/** JSON Schema types this plugin uses. */
const ALLOWED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'])

/**
 * Check one parameter schema against the rules that matter for this plugin.
 *
 * Dependency-free on purpose: this runs before every registration, so the guard
 * cannot be missing on a host where the harness's own validator cannot be
 * resolved. It covers exactly the ways a schema here can be malformed —
 * property-level `required`, a `required` array naming undeclared properties, an
 * unsupported `additionalProperties`, an array without `items`, an empty `enum`.
 *
 * @param tool - tool name, for the message.
 * @param schema - the compiled parameter schema.
 * @returns one message per problem; empty means the schema is well formed.
 */
export function structuralSchemaProblems(tool: string, schema: Record<string, unknown>): string[] {
  const problems: string[] = []
  if (schema.type !== 'object') problems.push(`${tool}: parameter root must be type "object"`)
  if (schema.additionalProperties !== false && typeof schema.additionalProperties !== 'boolean') {
    problems.push(`${tool}: root additionalProperties must be a boolean`)
  }
  const properties = schema.properties
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    problems.push(`${tool}: properties must be an object`)
    return problems
  }
  const declared = new Set(Object.keys(properties as Record<string, unknown>))
  const required = schema.required
  if (required !== undefined) {
    if (!Array.isArray(required) || required.some((entry) => typeof entry !== 'string')) {
      problems.push(`${tool}: required must be an array of property names, got ${JSON.stringify(required)}`)
    } else {
      for (const name of required as string[]) {
        if (!declared.has(name)) problems.push(`${tool}: required names undeclared property ${name}`)
      }
    }
  }
  for (const [key, raw] of Object.entries(properties as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      problems.push(`${tool}.${key}: a property must be a schema object`)
      continue
    }
    const property = raw as Record<string, unknown>
    if ('required' in property) {
      problems.push(
        `${tool}.${key}: "required" belongs on the object as an array of names, not inside a property `
        + `(the provider rejects that with "True is not of type 'array'")`,
      )
    }
    if (typeof property.type !== 'string' || !ALLOWED_TYPES.has(property.type)) {
      problems.push(`${tool}.${key}: type must be one of ${[...ALLOWED_TYPES].join(', ')}`)
    }
    if (property.type === 'array' && typeof property.items !== 'object') {
      problems.push(`${tool}.${key}: an array needs an items schema`)
    }
    if (property.additionalProperties !== undefined && typeof property.additionalProperties !== 'boolean') {
      problems.push(`${tool}.${key}: additionalProperties must be a boolean`)
    }
    if (property.enum !== undefined && (!Array.isArray(property.enum) || property.enum.length === 0)) {
      problems.push(`${tool}.${key}: enum must be a non-empty array`)
    }
  }
  return problems
}

/** The harness's own schema validator, when it can be resolved. */
interface HarnessValidator {
  assertSupportedJsonSchema?(schema: unknown): void
}

/**
 * Resolve the harness's schema validator.
 *
 * A linked or installed out-of-tree plugin has no `node_modules` of its own, so
 * the bare specifier only resolves when the profile happens to provide it; the
 * fallback resolves the harness's own copy from the running entry point, which
 * is the same physical module the harness loads. `DSH_CU_TOOLS_ENTRY` overrides
 * the specifier or absolute path.
 *
 * @returns the validator module, or undefined when nothing resolved.
 */
export async function loadHarnessValidator(): Promise<HarnessValidator | undefined> {
  const override = process.env.DSH_CU_TOOLS_ENTRY
  const specifiers = override !== undefined && override.length > 0
    ? [override, TOOLS_SPECIFIER]
    : [TOOLS_SPECIFIER]
  for (const specifier of specifiers) {
    try {
      return (await import(specifier)) as HarnessValidator
    } catch {
      // Try the next resolution strategy.
    }
  }
  for (const anchor of [process.argv[1], process.env.DSH_CU_HARNESS_ENTRY]) {
    if (anchor === undefined || anchor.length === 0) continue
    try {
      const require = createRequire(realpathSync(anchor))
      const resolved = require.resolve(TOOLS_SPECIFIER)
      return (await import(pathToFileURL(resolved).href)) as HarnessValidator
    } catch {
      // Try the next anchor.
    }
  }
  return undefined
}

/**
 * Validate every tool spec before anything is registered.
 *
 * A malformed parameter schema is not a local problem: tool schemas are sent to
 * the model provider on **every** request, so one bad schema makes every turn
 * fail. The harness accepts plugin parameters without checking them, so the
 * check has to happen here.
 *
 * @param validator - the harness validator, when it could be resolved.
 * @returns one message per problem across every spec; empty means all are valid.
 */
export function validateToolSpecs(validator?: HarnessValidator): string[] {
  const problems: string[] = []
  for (const spec of TOOL_SPECS) {
    problems.push(...structuralSchemaProblems(spec.suffix, spec.parameters))
    if (validator?.assertSupportedJsonSchema !== undefined) {
      try {
        validator.assertSupportedJsonSchema(spec.parameters)
      } catch (error: unknown) {
        problems.push(`${spec.suffix}: the harness rejects this schema: ${String((error as Error).message ?? error)}`)
      }
    }
  }
  return problems
}

/**
 * A short fingerprint of the tool schemas this build registers.
 *
 * It answers the question "which schemas is the *running* process serving?"
 * without a debugger: tool schemas travel with every request, so a process that
 * is still serving an old generation is the difference between chats working
 * and every turn failing with a provider-side 400. Comparing the fingerprint in
 * the startup log against this build's own value is the check.
 *
 * @returns eight hex characters, stable for a given set of schemas.
 */
export function schemaFingerprint(): string {
  const canonical = TOOL_SPECS
    .map((spec) => JSON.stringify([spec.suffix, spec.parameters]))
    .join('\n')
  return createHash('sha256').update(canonical).digest('hex').slice(0, 8)
}

/** True when a value is a non-null object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Drop keys whose value is undefined so the bridge sees only what was asked for. */
function defined(args: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) payload[key] = value
  }
  return payload
}

/** Render one bridge result as digestible text, bounded so a tree cannot flood the context. */
export function renderResult(value: unknown, limit = 20_000): string {
  let text: string
  try {
    text = JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    text = String(value)
  }
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n… truncated (${text.length - limit} more characters)`
}

/** Describe a screenshot result in one line, since the image itself is a file. */
export function renderScreenshot(value: unknown): string {
  if (!isRecord(value)) return renderResult(value)
  const saved = Array.isArray(value.image) ? value.image : value.pixels
  const pixels = Array.isArray(saved) ? saved.join('x') : '?'
  const logical = isRecord(value.logical) ? value.logical : {}
  const origin = Array.isArray(logical.origin) ? logical.origin.join(',') : '?'
  const size = Array.isArray(logical.size) ? logical.size.join('x') : '?'
  const lines = [
    `Saved ${String(value.path)}`,
    `backend ${String(value.backend)}; ${pixels}px; logical origin (${origin}) size ${size}`,
    String(value.coordinateNote ?? ''),
  ]
  if (typeof value.remotePath === 'string' && value.remotePath.length > 0) {
    lines.push(`Fetched over the remote bridge (desktop copy: ${value.remotePath})`)
  }
  if (typeof value.reason === 'string' && value.reason.length > 0) lines.push(`warning: ${value.reason}`)
  if (value.sessionLocked === true) {
    lines.push('warning: the session is locked, so this frame shows the lock screen')
  }
  return lines.filter((line) => line.length > 0).join('\n')
}

/** Tool specifications, in the order they are registered. */
export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    suffix: 'status',
    op: 'status',
    concurrencySafe: true,
    timeoutMs: 60_000,
    description:
      'Report what this machine can do for computer use before relying on it: KWin session and output '
      + 'geometry, whether input injection (KWin EIS + libei) works, which screenshot backend is authorized, '
      + 'whether toolkit accessibility is on, whether the session is locked, Klipper, and the installed and '
      + 'running flatpak apps. Call this first when a computer-use task starts or after something failed.',
    parameters: compileParameters({
      refreshScreenshotAuthorization: {
        type: 'boolean',
        description: 'Re-probe KWin ScreenShot2 authorization instead of using the cached probe.',
      },
    }),
  },
  {
    suffix: 'windows',
    op: 'window.list',
    concurrencySafe: true,
    timeoutMs: 90_000,
    description:
      'List windows from KWin with their exact geometry in global logical coordinates. Each entry carries '
      + 'the KWin window id (used by every other window tool), the app id, the pid, the frame/client/buffer '
      + 'rectangles, and flatpakAppId when the window belongs to a flatpak sandbox. This is the cheapest way '
      + 'to find what to act on, and the only one that sees apps that publish no accessibility tree. '
      + 'Pass waitFor to wait for a window that does not exist yet: the call returns the moment it appears, '
      + 'so there is no reason to poll from a shell loop.',
    parameters: compileParameters({
      app: { type: 'string', description: 'Case-insensitive substring match on app id, caption, or resource name.' },
      caption: { type: 'string', description: 'Case-insensitive substring match on the window caption.' },
      waitFor: {
        type: 'string',
        description: 'Wait until a window matches this substring (app id, caption, or resource name) before returning.',
      },
      waitMs: { type: 'integer', description: 'Wait budget for waitFor in milliseconds. Default 15000.' },
      includePopups: { type: 'boolean', description: 'Include popup windows (menus, tooltips). Default true.' },
      includeSpecial: {
        type: 'boolean',
        description: 'Include desktop, dock, and notification windows, which are filtered out by default.',
      },
    }),
    toPayload: (args) => {
      const { waitMs, ...rest } = args
      return waitMs === undefined ? rest : { ...rest, timeoutMs: waitMs }
    },
  },
  {
    suffix: 'window',
    op: 'window.control',
    concurrencySafe: false,
    mutating: true,
    timeoutMs: 30_000,
    description:
      'Act on one window by KWin id (preferred) or app/caption substring: info, activate, close, minimize, '
      + 'maximize, fullscreen, keep_above, on_all_desktops, or geometry (move/resize). Activation goes through '
      + 'KWin because AT-SPI focus does not raise windows on Wayland, so activate before typing or clicking '
      + 'when the target may not be focused. Returns the window state before and after, and `refused` when the '
      + 'window does not allow the action.',
    parameters: compileParameters({
      action: {
        type: 'string',
        required: true,
        enum: ['info', 'activate', 'close', 'minimize', 'maximize', 'fullscreen', 'keep_above', 'on_all_desktops', 'geometry'],
        description: 'What to do with the window.',
      },
      windowId: { type: 'string', description: 'Exact KWin window id, including braces, as reported by cu_windows.' },
      app: { type: 'string', description: 'App id or caption substring, used when windowId is omitted.' },
      value: {
        type: 'boolean',
        description: 'For minimize/maximize/fullscreen/keep_above/on_all_desktops: desired state. Default true.',
      },
      x: { type: 'integer', description: 'For geometry: new frame x in global logical coordinates.' },
      y: { type: 'integer', description: 'For geometry: new frame y in global logical coordinates.' },
      width: { type: 'integer', description: 'For geometry: new frame width.' },
      height: { type: 'integer', description: 'For geometry: new frame height.' },
    }),
  },
  {
    suffix: 'screenshot',
    op: 'screenshot',
    concurrencySafe: true,
    timeoutMs: 90_000,
    description:
      'Capture the workspace, one window, or one area and save it as an image, returning the path plus the '
      + 'logical origin and size of the frame so pixel coordinates can be converted to the global coordinates '
      + 'that cu_mouse takes. Read the saved file with the read_image tool to look at it. When the bridge is '
      + 'remote, the frame is fetched over that bridge and the returned path is on this host. Prefers KWin '
      + 'ScreenShot2 and falls back to Spectacle; a uniform single-colour frame is reported as a warning '
      + 'because it means the display is off, the compositor is not rendering, or the session is locked. '
      + 'Pass waitFor to capture an application that is still starting: the call waits for its window and '
      + 'then captures, so the frame cannot be the wrong one.',
    parameters: compileParameters({
      target: { type: 'string', enum: ['workspace', 'window', 'area'], description: 'What to capture. Default workspace.' },
      windowId: { type: 'string', description: 'For target=window: exact KWin window id.' },
      app: { type: 'string', description: 'For target=window: app id or caption substring instead of windowId.' },
      x: { type: 'integer', description: 'For target=area: left edge in global logical coordinates.' },
      y: { type: 'integer', description: 'For target=area: top edge in global logical coordinates.' },
      width: { type: 'integer', description: 'For target=area: width in logical pixels.' },
      height: { type: 'integer', description: 'For target=area: height in logical pixels.' },
      saveTo: {
        type: 'string',
        description: 'File or directory to write. Defaults to the plugin screenshot directory. With a remote '
          + 'bridge this names the desktop copy; the fetched local copy keeps its filename under the local '
          + 'screenshot directory.',
      },
      maxEdge: { type: 'integer', description: 'Downscale so the longer edge is at most this many pixels; 0 keeps full size.' },
      format: { type: 'string', enum: ['jpeg', 'png'], description: 'Output encoding. jpeg (default) encodes ~15x faster than png; use png only for pixel-exact work.' },
      includeCursor: { type: 'boolean', description: 'Draw the pointer into the capture.' },
      waitFor: {
        type: 'string',
        description: 'Wait until a window matches this substring (app id, caption, or resource name) before capturing.',
      },
      waitMs: { type: 'integer', description: 'Wait budget for waitFor in milliseconds. Default 15000.' },
      backend: {
        type: 'string',
        enum: ['auto', 'screenshot2', 'spectacle'],
        description: 'Force one backend instead of trying ScreenShot2 and falling back to Spectacle.',
      },
      refreshAuthorization: { type: 'boolean', description: 'Re-probe ScreenShot2 authorization before capturing.' },
    }),
    toPayload: (args) => {
      const { waitMs, ...rest } = args
      return waitMs === undefined ? rest : { ...rest, timeoutMs: waitMs }
    },
  },
  {
    suffix: 'mouse',
    op: 'mouse',
    concurrencySafe: false,
    mutating: true,
    timeoutMs: 60_000,
    description:
      'Move, click, drag, or scroll the pointer. Coordinates are global logical pixels, which is also the '
      + 'coordinate space of cu_windows, cu_a11y_find and cu_screenshot. Actions: move, click, double_click, '
      + 'triple_click, down, up, drag (needs x,y and toX,toY), scroll (amount in wheel steps), look (turn the camera '
      + 'of a game that grabs the pointer: relative dx,dy in mouse counts, about one pixel each, sent as small '
      + 'steps; absolute moves do nothing there), and position, '
      + 'which reads the current pointer position. Injection goes through the compositor, so it reaches '
      + 'Wayland, XWayland, Wine, and flatpak windows alike, but it lands on whichever window has focus: '
      + 'activate the target first.',
    parameters: compileParameters({
      action: {
        type: 'string',
        required: true,
        enum: ['move', 'click', 'double_click', 'triple_click', 'down', 'up', 'drag', 'scroll', 'look', 'position'],
        description: 'Which pointer gesture to perform.',
      },
      x: { type: 'integer', description: 'Target x in global logical coordinates.' },
      y: { type: 'integer', description: 'Target y in global logical coordinates.' },
      toX: { type: 'integer', description: 'For drag: end x.' },
      toY: { type: 'integer', description: 'For drag: end y.' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button. Default left.' },
      clicks: { type: 'integer', description: 'Override the click count for action=click.' },
      holdMs: { type: 'integer', description: 'Hold the last click this many milliseconds (long press).' },
      dx: { type: 'integer', description: 'For look: horizontal turn in relative mouse counts; positive turns right.' },
      dy: { type: 'integer', description: 'For look: vertical turn in relative mouse counts; positive looks down.' },
      stepPx: { type: 'integer', description: 'For look: largest single relative move. Default 20.' },
      leaseMs: { type: 'integer', description: 'For down: auto-release the button after this many ms. Default 1000, max 30000.' },
      amount: { type: 'integer', description: 'For scroll: wheel steps; positive scrolls up/left, negative down/right.' },
      horizontal: { type: 'boolean', description: 'For scroll: scroll horizontally instead of vertically.' },
      discrete: { type: 'boolean', description: 'For scroll: whole detents (default) rather than smooth pixels.' },
      steps: { type: 'integer', description: 'For drag: intermediate motion steps. Default 20.' },
    }),
  },
  {
    suffix: 'keyboard',
    op: 'keyboard',
    concurrencySafe: false,
    mutating: true,
    timeoutMs: 120_000,
    description:
      'Type text or press key chords on the focused window. action=type types literal text; action=press '
      + 'taps a chord such as "ctrl+alt+t" or "Return"; hold keeps one down for holdMs and releases it itself, '
      + 'so prefer it for movement keys (hold "d" 300ms) over down/up. down is a lease, not a latch: the bridge '
      + 'releases it after leaseMs (default 1000, max 30000) even if you never send up, because a model is too '
      + 'slow to be trusted with a key that must come back on time. release_all frees everything held. Text is typed as '
      + 'US-QWERTY keycodes, so for characters outside that layout pass unicode=true, which puts the text on '
      + 'the clipboard and presses the paste chord (refused when the target has no known chord, because a '
      + 'wrong chord injects a literal ^V into a terminal). Activate the target window first.',
    parameters: compileParameters({
      action: { type: 'string', required: true, enum: ['type', 'press', 'down', 'up', 'hold', 'release_all'], description: 'What to do.' },
      text: { type: 'string', description: 'For action=type: the text to type.' },
      keys: {
        type: 'string',
        description: 'For press/down/up/hold: a chord like "ctrl+shift+v", "Return", "F5", or a single character.',
      },
      holdMs: { type: 'integer', description: 'For hold: how long to keep the chord down, in milliseconds.' },
      leaseMs: {
        type: 'integer',
        description: 'For down (keyboard, and mouse down): auto-release after this many ms. Default 1000, max 30000.',
      },
      wait: {
        type: 'boolean',
        description: 'For hold: false returns at once and lets the bridge release on time, so you can act meanwhile.',
      },
      unicode: {
        type: 'boolean',
        description: 'For action=type: use the clipboard-paste path even when the text is US-QWERTY typeable.',
      },
    }),
  },
  {
    suffix: 'a11y_tree',
    op: 'a11y.tree',
    concurrencySafe: true,
    timeoutMs: 90_000,
    description:
      'Walk the AT-SPI accessibility tree of one application (or all of them) with each element\'s rectangle '
      + 'translated into global logical coordinates. Elements whose window could not be matched with certainty '
      + 'report `unavailable` instead of a rectangle, and those coordinates must not be used for input. '
      + 'Prefer cu_a11y_find or cu_windows when you know what you are looking for; this is for exploring. '
      + 'Flutter, Wine, and some Electron apps publish no useful tree — fall back to cu_screenshot plus '
      + 'cu_mouse there.',
    parameters: compileParameters({
      app: { type: 'string', description: 'Application name substring, for example "Brave" or "Flatseal".' },
      windowId: { type: 'string', description: 'Restrict the walk to the application owning this KWin window id.' },
      maxDepth: { type: 'integer', description: 'Maximum tree depth. Default 15.' },
      role: { type: 'string', description: 'Only return elements with this role, for example "push button".' },
      maxElements: { type: 'integer', description: 'Cap the returned elements. Default 400.' },
      ensureEnabled: {
        type: 'boolean',
        description: 'Turn toolkit accessibility on when it is off (default true); apps may need a restart to register.',
      },
    }),
  },
  {
    suffix: 'a11y_find',
    op: 'a11y.find',
    concurrencySafe: true,
    timeoutMs: 90_000,
    description:
      'Find accessibility elements whose name, role, or description contains a query, with global logical '
      + 'coordinates and the actions each element supports. This is the reliable way to locate a control to '
      + 'click: pass waitMs to poll while a window finishes opening. Combine with cu_a11y_invoke to act on an '
      + 'element directly instead of clicking coordinates.',
    parameters: compileParameters({
      query: { type: 'string', description: 'Case-insensitive substring of the element name, role, or description. Empty matches everything.' },
      app: { type: 'string', description: 'Application name substring.' },
      windowId: { type: 'string', description: 'Restrict the search to the application owning this KWin window id.' },
      states: {
        type: 'array',
        items: { type: 'string' },
        description: 'Only match elements that have all of these AT-SPI states, for example ["showing", "enabled"].',
      },
      waitMs: { type: 'integer', description: 'Poll for up to this long before giving up. Default 0 (one pass).' },
      maxResults: { type: 'integer', description: 'Cap the returned matches. Default 50.' },
    }),
  },
  {
    suffix: 'a11y_invoke',
    op: 'a11y.invoke',
    concurrencySafe: false,
    mutating: true,
    timeoutMs: 90_000,
    description:
      'Run one accessibility action on exactly one matching element — the most reliable way to press a button, '
      + 'toggle, or menu item, and the only one that works when the element has no usable coordinates. Refuses '
      + 'when more than one element matches (pass index to choose) or when the subtree cannot be read completely, '
      + 'because acting on the wrong control cannot be undone. Use action="click" for the default action.',
    parameters: compileParameters({
      query: { type: 'string', required: true, description: 'Element name, role, or description substring identifying the target.' },
      app: { type: 'string', description: 'Application name substring to search within.' },
      windowId: { type: 'string', description: 'Restrict the search to the application owning this KWin window id.' },
      action: { type: 'string', description: 'Exact AT-SPI action name; "click" (the default) picks click/activate/press/toggle.' },
      index: { type: 'integer', description: 'Pick this match when several match, instead of refusing.' },
    }),
  },
  {
    suffix: 'a11y_windows',
    op: 'a11y.windows',
    concurrencySafe: true,
    timeoutMs: 60_000,
    description:
      'List the applications and top-level windows that AT-SPI knows about, with each application\'s pid and '
      + 'flatpakAppId. Use it to discover which apps can be driven through accessibility at all, and to see '
      + 'the proxyPid of a flatpak app, whose accessibility tree is published by its sandbox proxy rather than '
      + 'by the app process itself.',
    parameters: compileParameters({}),
  },
  {
    suffix: 'launch',
    op: 'app.launch',
    concurrencySafe: false,
    mutating: true,
    timeoutMs: 120_000,
    description:
      'Launch an app and wait for its window, then report both. For a flatpak app pass appId (for example '
      + '"com.github.tchx84.Flatseal"); the window is matched through the instance\'s app-flatpak cgroup scope, '
      + 'which is exact even with several instances running. For a host program pass command and args. The '
      + 'wait is part of the call on purpose: polling for a window yourself usually ends up activating whatever '
      + 'was already focused.',
    parameters: compileParameters({
      appId: { type: 'string', description: 'Flatpak application id to run.' },
      command: { type: 'string', description: 'Host program to run, when appId is not used.' },
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments for command, or for the flatpak app.' },
      env: {
        type: 'object',
        additionalProperties: true,
        description: 'Environment variables for the launched app, as string values (flatpak passes them with --env=K=V).',
      },
      branch: { type: 'string', description: 'Flatpak branch, for example "stable".' },
      flatpakCommand: { type: 'string', description: 'Run this command inside the sandbox instead of the app\'s own entry point.' },
      windowMatch: { type: 'string', description: 'Extra fallback match on app id or caption for the window to wait for.' },
      waitMs: { type: 'integer', description: 'How long to wait for the window. Default 20000.' },
    }),
  },
  {
    suffix: 'flatpak',
    op: 'flatpak.info',
    concurrencySafe: true,
    timeoutMs: 60_000,
    description:
      'List installed flatpak apps and running instances, or describe one app: its permissions (including '
      + 'whether the sandbox may talk to the accessibility bus, which is what makes its widget tree visible), '
      + 'its running instances with pids and cgroup scopes, and the current accessibility bus state. Use this '
      + 'when a flatpak app cannot be inspected or driven, to see whether the sandbox or accessibility is the '
      + 'obstacle.',
    parameters: compileParameters({
      appId: { type: 'string', description: 'Describe this one app instead of listing everything.' },
    }),
  },
  {
    suffix: 'batch',
    op: 'batch',
    concurrencySafe: false,
    mutating: true,
    timeoutMs: 300_000,
    description: 'Run several desktop operations in ONE call, in order, with no model turn between them. Your own '
      + 'latency is the slowest part of any real-time task: a key you hold while you think keeps acting, and every '
      + 'extra turn is seconds. Put the whole short sequence here, e.g. steps=[{op:"mouse",args:{action:"look",dx:200,dy:0}},'
      + '{op:"keyboard",args:{action:"hold",keys:"w",holdMs:800}},{op:"sleep",args:{ms:200}},'
      + '{op:"mouse",args:{action:"click",x:900,y:500}}]. Ops are the bridge op names (mouse, keyboard, window.control, '
      + 'screenshot, ...); sleep waits inside the bridge. Stops at the first failure and reports failedAt, unless '
      + 'continueOnError. Take one screenshot step last to verify instead of one per action.',
    parameters: compileParameters({
      steps: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          properties: {
            op: { type: 'string', description: 'Bridge operation name, e.g. mouse, keyboard, sleep.' },
            args: { type: 'object', description: 'That operation\'s arguments, as in its own tool.' },
          },
          required: ['op'],
        },
        description: 'Operations to run in order.',
      },
      continueOnError: { type: 'boolean', description: 'Keep going after a failed step. Default false.' },
    }),
  },
  {
    suffix: 'clipboard',
    op: 'clipboard',
    concurrencySafe: false,
    mutating: true,
    timeoutMs: 30_000,
    description:
      'Read or write the clipboard through Plasma\'s Klipper. Writing is the escape hatch for getting text '
      + 'into an app when typing it is impractical, and reading is how you capture what a user copied.',
    parameters: compileParameters({
      action: { type: 'string', required: true, enum: ['read', 'write'], description: 'Read the clipboard or replace it.' },
      text: { type: 'string', description: 'For action=write: the text to place on the clipboard.' },
    }),
  },
]

const SCREENSHOT_MEDIA_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
}

/** A safe local filename for one frame fetched from the other side of the bridge. */
function fetchedScreenshotName(sourcePath: unknown, mediaType: unknown, suffix = ''): string {
  const remote = typeof sourcePath === 'string' ? basename(sourcePath) : ''
  let stem = remote.replace(/\.[^.]*$/u, '').replace(/[^\w.-]+/gu, '_')
  if (stem.length === 0 || stem === '.' || stem === '..') stem = 'dsh-cu-screenshot'
  if (suffix.length > 0 && !stem.endsWith(suffix)) stem = `${stem}${suffix}`
  const preferred = typeof mediaType === 'string' ? SCREENSHOT_MEDIA_EXTENSIONS[mediaType] : undefined
  const fallback = typeof sourcePath === 'string' ? extname(sourcePath).toLowerCase() : ''
  return `${stem}${preferred ?? (fallback.length > 0 ? fallback : '.jpg')}`
}

/**
 * Write one inline screenshot frame to the DSH host.
 *
 * The bridge's `inline` option returns the image bytes in its JSON response;
 * this turns them into an ordinary local file so `read_image` and the rest of
 * the tool surface keep working unchanged. The base64 field is removed before
 * the value reaches the model. Existing local files are never overwritten.
 * @param value - one screenshot result, with `inlineData` from the bridge.
 * @param directory - local directory for fetched frames.
 * @returns the same result with a local `path` and the desktop path retained.
 */
function writeFetchedScreenshot(value: unknown, directory: string, suffix = ''): unknown {
  if (!isRecord(value) || typeof value.inlineData !== 'string') {
    throw new BridgeError(
      'the remote bridge returned a screenshot without image bytes; run a matching dsh-cu bridge on the '
      + 'desktop (it must support the screenshot inline option)',
      'SCREENSHOT_TRANSFER_UNSUPPORTED',
    )
  }
  const remotePath = typeof value.path === 'string' ? value.path : undefined
  const data = Buffer.from(value.inlineData, 'base64')
  const name = fetchedScreenshotName(remotePath, value.mediaType, suffix)
  let destination = join(directory, name)
  try {
    mkdirSync(directory, { recursive: true })
    for (let attempt = 1; ; attempt += 1) {
      try {
        writeFileSync(destination, data, { flag: 'wx' })
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 100) throw error
        const extension = extname(name)
        destination = join(directory, `${name.slice(0, -extension.length)}-${String(attempt)}${extension}`)
      }
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new BridgeError(
      `the remote screenshot${remotePath === undefined ? '' : ` at ${remotePath}`} could not be written `
      + `under ${directory}: ${detail}`,
      'SCREENSHOT_LOCAL_WRITE_FAILED',
    )
  }
  const transferred: Record<string, unknown> = { ...value }
  delete transferred.inlineData
  transferred.path = destination
  transferred.fetched = true
  if (remotePath !== undefined) transferred.remotePath = remotePath
  return transferred
}

/** Add the bridge-side `inline` request to a screenshot or batch payload. */
function requestScreenshotBytes(spec: ToolSpec, payload: Record<string, unknown>): Record<string, unknown> {
  if (spec.suffix === 'screenshot') return { ...payload, inline: true }
  if (spec.suffix !== 'batch' || !Array.isArray(payload.steps)) return payload
  return {
    ...payload,
    steps: payload.steps.map((step) => {
      if (!isRecord(step) || step.op !== 'screenshot') return step
      const args = isRecord(step.args) ? step.args : {}
      return { ...step, args: { ...args, inline: true } }
    }),
  }
}

/** Localize every successful screenshot frame in a screenshot or batch value. */
function transferScreenshotResults(spec: ToolSpec, value: unknown, directory: string, suffix = ''): unknown {
  if (spec.suffix === 'screenshot') return writeFetchedScreenshot(value, directory, suffix)
  if (spec.suffix !== 'batch' || !isRecord(value) || !Array.isArray(value.results)) return value
  return {
    ...value,
    results: value.results.map((entry) => {
      if (!isRecord(entry) || entry.op !== 'screenshot' || entry.ok !== true || !isRecord(entry.result)) {
        return entry
      }
      return { ...entry, result: writeFetchedScreenshot(entry.result, directory, suffix) }
    }),
  }
}

/**
 * Rewrite tool names in every parameter description, leaving the shape alone.
 * @param parameters - the spec's JSON Schema.
 * @param localize - text rewriter.
 * @returns a schema with rewritten descriptions.
 */
function localizeParameters(parameters: Record<string, unknown>, localize: (text: string) => string): Record<string, unknown> {
  if (!isRecord(parameters) || !isRecord(parameters.properties)) return parameters
  const properties: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parameters.properties)) {
    properties[key] = isRecord(value) && typeof value.description === 'string'
      ? { ...value, description: localize(value.description) }
      : value
  }
  return { ...parameters, properties }
}

/**
 * Append the remote-desktop suffix to an explicit screenshot destination on the
 * desktop, so a saved desktop copy and its fetched local copy match.
 * @param spec - the tool specification.
 * @param payload - payload about to reach the bridge.
 * @param suffix - `_<desktopName>`, or empty.
 * @returns the payload with a suffixed `saveTo`.
 */
function suffixRemoteSaveTo(spec: ToolSpec, payload: Record<string, unknown>, suffix: string): Record<string, unknown> {
  if (suffix.length === 0) return payload
  const suffixPath = (value: unknown): unknown => {
    if (typeof value !== 'string' || value.length === 0) return value
    // A directory destination is left alone; only a file path gets the suffix.
    if (value.endsWith('/') || extname(value).length === 0) return value
    const ext = extname(value)
    const stem = value.slice(0, -ext.length)
    return stem.endsWith(suffix) ? value : `${stem}${suffix}${ext}`
  }
  if (spec.suffix === 'screenshot') return { ...payload, saveTo: suffixPath(payload.saveTo) }
  if (spec.suffix !== 'batch' || !Array.isArray(payload.steps)) return payload
  return {
    ...payload,
    steps: payload.steps.map((step) => {
      if (!isRecord(step) || step.op !== 'screenshot' || !isRecord(step.args)) return step
      return { ...step, args: { ...step.args, saveTo: suffixPath(step.args.saveTo) } }
    }),
  }
}

/**
 * Build one registry-ready tool definition from a specification.
 * @param spec - the tool specification.
 * @param client - the resident bridge client.
 * @param prefix - tool-name prefix.
 * @param launchTimeoutMs - budget for the launching tool.
 * @param transfer - remote screenshot transfer settings; omitted for a local bridge.
 * @param hooks - remote identity, per-call callback, and optional first-use guide.
 * @returns the definition to register.
 */
export function buildDefinition(
  spec: ToolSpec,
  client: BridgeClient,
  prefix: string,
  launchTimeoutMs: number,
  transfer?: ScreenshotTransfer,
  hooks?: {
    onUse?: (agent: unknown) => void
    onFirstUse?: (agent: unknown) => void
    remoteDesktop?: RemoteDesktop
  },
): unknown {
  const timeoutMs = spec.suffix === 'launch' ? launchTimeoutMs : spec.timeoutMs
  const remoteDesktop = hooks?.remoteDesktop
  const suffix = remoteDesktopSuffix(remoteDesktop)
  const banner = remoteDesktop === undefined
    ? undefined
    : remoteDesktopBanner(remoteDesktop, prefix)
  const localize = (text: string): string => rewriteToolNames(text, remoteDesktop, prefix)
  const described = localize(spec.description)
  return {
    name: `${prefix}${spec.suffix}${suffix}`,
    description: banner === undefined ? described : `${banner}\n\n${described}`,
    parameters: localizeParameters(spec.parameters, localize),
    output: {
      schema: {},
      render: (_args: unknown, value: unknown) => {
        const body = spec.suffix === 'screenshot' ? renderScreenshot(value) : renderResult(value)
        return [{ type: 'text', text: banner === undefined ? body : `${banner}\n\n${body}` }]
      },
    },
    ...timeoutMs === undefined ? {} : { timeoutMs },
    isConcurrencySafe: () => spec.concurrencySafe,
    async execute(args: Record<string, unknown>, exec: { signal: AbortSignal, agent?: unknown }): Promise<unknown> {
      hooks?.onUse?.(exec.agent)
      // Delivered before the bridge call so even a failing first call teaches
      // the remote operating model.
      hooks?.onFirstUse?.(exec.agent)
      const base = spec.toPayload === undefined ? defined(args) : spec.toPayload(defined(args))
      if (transfer?.fetch === true) {
        const payload = requestScreenshotBytes(spec, suffixRemoteSaveTo(spec, base, suffix))
        const value = await client.request(spec.op, payload, { signal: exec.signal, timeoutMs })
        return transferScreenshotResults(spec, value, transfer.directory, suffix)
      }
      const value = await client.request(spec.op, base, { signal: exec.signal, timeoutMs })
      if (spec.suffix === 'status' && remoteDesktop?.machineName !== undefined && isRecord(value)) {
        return { ...value, machineName: remoteDesktop.machineName }
      }
      return value
    },
  }
}

/**
 * Register the computer-use tool surface.
 *
 * Every schema is validated before anything is registered. Tool schemas travel
 * with every model request, so an invalid one does not degrade this plugin — it
 * makes **every** turn fail with a provider-side 400. A spec that fails
 * validation is therefore skipped with a loud message instead of being
 * registered, which keeps the rest of the harness usable.
 *
 * Resolves to the Cordis effect disposer: Cordis 4 has no `dispose` event, so the
 * returned function is the only hook that runs when the plugin is unloaded or the
 * host exits. It unregisters every tool and the skill and stops the bridge child,
 * which would otherwise keep the host process (e.g. `dsh headless`) alive.
 *
 * @param ctx - plugin context; `ctx.tools` must be mounted.
 * @param config - optional plugin configuration.
 */
export async function apply(ctx: PluginContext, config: Config = {}): Promise<() => Promise<void>> {
  const resolved = resolveConfig(config)
  const launcher = launcherPath(resolved)
  const client = new BridgeClient(resolved, launcher)
  const remoteDesktop = remoteDesktopInfo(resolved, hostname())
  const transfer = resolved.bridgeCommand === undefined
    ? undefined
    : { fetch: true, directory: transferredScreenshotDir(resolved) }
  const reminder = createRemoteUseReminder(ctx, resolved, remoteDesktop)
  const expiry = createTailcatExpiryReminder(ctx, resolved, remoteDesktop)
  const firstUse = remoteDesktop === undefined ? undefined : new RemoteFirstUseTracker()
  const firstUseGuidance = remoteDesktop === undefined
    ? undefined
    : remoteFirstUseGuidance(remoteDesktop, resolved.toolPrefix, resolved.tailcatSessionMaxRuntimeSec)
  const disposers: Array<() => void> = []
  let onFirstUse: ((agent: unknown) => void) | undefined
  if (firstUse !== undefined && firstUseGuidance !== undefined) {
    const tracker = firstUse
    const guidance = firstUseGuidance
    onFirstUse = (agent: unknown) => {
      if (!tracker.consume(agent)) return
      void deliverFirstUse(ctx, agent, guidance)
    }
  }

  const validator = await loadHarnessValidator()
  if (validator?.assertSupportedJsonSchema === undefined) {
    console.error(
      'dsh-cu: the harness schema validator could not be resolved; falling back to the built-in '
      + 'structural checks only. Set DSH_CU_TOOLS_ENTRY to @deepseek-ai/dsh-tools if this persists.',
    )
  }
  const problems = validateToolSpecs(validator)
  const broken = new Set(problems.map((problem) => problem.split(':')[0] ?? ''))
  if (problems.length > 0) {
    for (const problem of problems) console.error(`dsh-cu: refusing to register a tool with an invalid schema — ${problem}`)
  }

  for (const spec of TOOL_SPECS) {
    if (broken.has(spec.suffix)) continue
    if (spec.mutating === true && !resolved.enableInput) continue
    const definition = buildDefinition(spec, client, resolved.toolPrefix, resolved.launchTimeoutMs, transfer, {
      remoteDesktop,
      onUse: (agent: unknown) => {
        reminder?.arm(reminderTarget(agent))
        expiry?.use(agent)
      },
      onFirstUse,
    })
    disposers.push(ctx.tools.register(definition))
  }
  const skipped = TOOL_SPECS.filter((spec) => broken.has(spec.suffix)).map((spec) => spec.suffix)

  const skill = resolved.enableSkill ? skillRegistration(ctx, remoteDesktop, resolved.toolPrefix) : undefined
  if (skill !== undefined) disposers.push(skill)

  const nameSuffix = remoteDesktopSuffix(remoteDesktop)
  const startup = `dsh-cu: registered ${String(disposers.length)} computer-use entries `
    + `(prefix "${resolved.toolPrefix}", tool suffix "${nameSuffix}", bridge ${launcher}, schemas ${schemaFingerprint()})`
    + (skipped.length > 0 ? `; skipped ${skipped.join(', ')} for invalid schemas` : '')
  ctx.logger?.info(startup)
  // Also on stderr: a host that wires no log sink to `ctx.logger` would
  // otherwise swallow the only evidence that the tools mounted.
  console.error(startup)

  return async () => {
    reminder?.dispose()
    expiry?.dispose()
    for (const dispose of disposers.splice(0)) dispose()
    await client.dispose()
  }
}

/** The skill body: terse loop for agents. */
export const SKILL_CONTENT = `# Plasma computer use

Drive KDE Plasma 6 Wayland: windows, screenshots, pointer, keyboard, a11y, flatpak.

## Loop

1. \`cu_status\`: check KWin, input, screenshots, a11y, lock. Once at start; again after failure. Each capability fails alone.
2. \`cu_windows\`: get window id + geometry.
3. \`cu_window\` \`action: "activate"\`: focus. Input hits focused window only.
4. Read text first. \`cu_a11y_windows\` says if app has tree. Read with \`cu_a11y_find\` (\`query\`, \`app\`, \`states\`) or \`cu_a11y_tree\` (\`app\`, \`role\`, \`maxElements\`). JSON gives names, roles, states, values, text. Element \`text\` cut at 200 chars. Long doc/editor: screenshot. Use \`cu_screenshot\` + \`read_image\` when no tree, visual content (canvas, game, page, map), or empty tree.
5. Act: \`cu_a11y_invoke\` for named control; else \`cu_mouse\`/\`cu_keyboard\` at coords.
6. Verify with same observation. Never assume click worked.

## Wait

Wait inside tool. \`cu_windows\`/\`cu_screenshot\` take \`waitFor\` (substring of app id, caption, resource name) and \`waitMs\` (budget, default 15 s). Returns when window appears. \`cu_launch\` waits for its window.

Poll only what no tool waits for. Bounded cheap poll, 1 s cycle. No long sleep.

## Speed

* \`cu_batch\`: look, hold key, sleep, click, screenshot in one call. Held key acts across model turns; batch releases on time.
* Hold, not latch. \`cu_keyboard\` \`hold\` releases itself. \`down\` lease = \`leaseMs\` (default 1 s). Never rely on \`up\`.
* Wait in tool, not loop.
* Verify once: end batch with one screenshot.
* Small images: JPEG default (4 ms vs 70 ms PNG). \`format: "png"\` only for exact pixels. \`maxEdge\` shrinks. Prefer \`cu_a11y_invoke\` over pixel hunt.
* Remote frames: remote bridge fetches frame and returns local path; \`read_image\` works. Batch screenshots same.
* ScreenShot2 needs auth (\`tools/authorize-screenshot.sh\`). \`cu_status\` shows backend. Spectacle ~560 ms/frame; ScreenShot2 ~25 ms.

## Coords

Global logical pixels: \`cu_windows\`, \`cu_a11y_find\`, \`cu_mouse\`. Screenshot maps to same space; result gives logical origin/size; downscale formula included. Elements with \`unavailable\` have no trustworthy rect. Do not click.

## Flatpak

Input + screenshots normal: KWin composites; compositor injection reaches sandbox. Identity + a11y differ:

* \`cu_windows\` gives \`flatpakAppId\`.
* Flatpak a11y tree comes via sandbox \`xdg-dbus-proxy\`; AT-SPI shows proxy pid. \`cu_a11y_windows\` gives \`proxyPid\` + \`flatpakAppId\`.
* \`cu_launch { appId }\` waits for window in app cgroup scope.
* No tree? \`cu_flatpak { appId }\`: sandbox may lack \`org.a11y.Bus\`, or a11y off (tools enable it; app may need restart).

## Traps

* Locked: \`cu_status\` reports. Screenshot = lock screen; input hits it. Unlock first.
* Blank frame: uniform color = display off, no compositor render, or locked. Result says when it can. Input usually wakes.
* Typing: \`cu_keyboard\` = US-QWERTY keycodes. Other chars: \`unicode: true\` (clipboard paste, restores clipboard).
* Terminals: paste refuses when chord unknown (wrong chord sends \`^V\`).
* No tree: Wine, Flutter, some Electron. Use screenshot + coords.
`

/**
 * Register the bundled usage skill when the deployment provides `ctx.skills`.
 * @param ctx - plugin context.
 * @param remoteDesktop - remote desktop identity; omitted for a local bridge.
 * @returns a disposer, or undefined when skills are unavailable.
 */
function skillRegistration(ctx: PluginContext, remoteDesktop?: RemoteDesktop, prefix = DEFAULT_TOOL_PREFIX): (() => void) | undefined {
  const skills = ctx.get?.('skills') as { register?: (skill: unknown) => () => void } | undefined
  if (skills?.register === undefined) return undefined
  const banner = remoteDesktop === undefined ? undefined : remoteDesktopBanner(remoteDesktop, prefix)
  const host = remoteDesktop?.name === undefined ? 'the remote desktop' : `the remote desktop "${remoteDesktop.name}"`
  const localize = (text: string): string => rewriteToolNames(text, remoteDesktop, prefix)
  const description = localize('Drive a KDE Plasma 6 Wayland desktop with the cu_* tools: find and activate windows, take verifiable '
    + 'screenshots, inject pointer and keyboard input, use the AT-SPI accessibility tree, and launch or '
    + 'inspect flatpak apps.')
  const whenToUse = 'Use for any request to operate the Linux desktop: open or drive a GUI app, click or type into one, '
    + 'take a screenshot, inspect a window or its widgets, or work with a flatpak app.'
  const skillSuffix = remoteDesktopSkillSuffix(remoteDesktop)
  return skills.register({
    name: `plasma-computer-use${skillSuffix}`,
    description: banner === undefined ? description : `${banner}\n\n${description}`,
    whenToUse: banner === undefined ? whenToUse : `Use when operating ${host}, not the local DSH host. ${whenToUse}`,
    // The skill registry loads a runtime skill only when it carries an origin
    // bucket; omitting `source` registers fine and then fails on every load
    // with 'loaded skill "plasma-computer-use" source must be a string'.
    source: 'bundled',
    content: banner === undefined ? SKILL_CONTENT : `${banner}\n\n${localize(SKILL_CONTENT)}`,
    invocation: { modelInvocable: true, userInvocable: true },
  })
}
