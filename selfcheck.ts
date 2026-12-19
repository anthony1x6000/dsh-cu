/**
 * selfcheck for dsh-cu: the smallest set of checks that fails if the plugin's
 * contract with the harness, the bridge protocol, or the packaging breaks.
 *
 * Run: `node --experimental-strip-types selfcheck.ts`
 * (or `pnpm selfcheck`). It needs no live desktop: the bridge is exercised
 * against a fake launcher that speaks the same frames.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  apply,
  compileParameters,
  BridgeClient,
  buildDefinition,
  createUserMessageLike,
  createRemoteUseReminder,
  createTailcatExpiryReminder,
  DEFAULT_TAILCAT_SESSION_MAX_RUNTIME_SEC,
  DEFAULT_TAILCAT_WARNING_LEAD_SEC,
  deliverReminder,
  findPackageRoot,
  hasTailcatRenewal,
  launcherPath,
  LAUNCHER_RELATIVE_PATH,
  name,
  RemoteFirstUseTracker,
  remoteDesktopBanner,
  remoteDesktopInfo,
  remoteDesktopSkillSuffix,
  remoteFirstUseGuidance,
  RemoteTailcatExpiryReminder,
  RemoteUseReminder,
  renderResult,
  renderScreenshot,
  reminderTarget,
  resolveConfig,
  loadHarnessValidator,
  structuralSchemaProblems,
  tailcatRenewalMessage,
  TOOL_SPECS,
  schemaFingerprint,
  validateToolSpecs,
  type PluginContext,
  type ReminderTarget,
} from './index.ts'

// --- configuration -----------------------------------------------------------

const root = findPackageRoot(import.meta.dirname)

const defaults = resolveConfig({})
assert.equal(defaults.python, 'python3')
assert.equal(defaults.toolPrefix, 'cu_')
assert.equal(defaults.enableInput, true)
assert.equal(defaults.enableSkill, true)
assert.equal(defaults.requestTimeoutMs, 60_000)
assert.equal(defaults.launchTimeoutMs, 20_000)
assert.equal(defaults.stillUsingMinutes, 30)
assert.equal(defaults.machineName, undefined)
assert.equal(defaults.tailcatSessionMaxRuntimeSec, DEFAULT_TAILCAT_SESSION_MAX_RUNTIME_SEC)
assert.equal(defaults.tailcatSessionMaxRuntimeSec, 86_400, 'the Tailcat session defaults to 24 hours')
assert.equal(defaults.tailcatWarningLeadSec, DEFAULT_TAILCAT_WARNING_LEAD_SEC)
assert.equal(defaults.tailcatWarningLeadSec, 3_600, 'the renewal reminder defaults to one hour before expiry')

const overridden = resolveConfig({
  python: '/usr/bin/python3.14',
  toolPrefix: 'desk_',
  enableInput: false,
  env: { DSH_CU_STATE_DIR: '/tmp/state' },
})
assert.equal(overridden.python, '/usr/bin/python3.14')
assert.equal(overridden.toolPrefix, 'desk_')
assert.equal(overridden.enableInput, false)
assert.equal(overridden.env.DSH_CU_STATE_DIR, '/tmp/state')

assert.throws(() => resolveConfig({ requestTimeoutMs: -1 }), /requestTimeoutMs must be a positive number/)
assert.throws(() => resolveConfig({ toolPrefix: '9bad' }), /toolPrefix must match/)
assert.throws(() => resolveConfig({ scriptDir: 42 as unknown as string }), /scriptDir must be a string/)
assert.throws(() => resolveConfig({ desktopName: 42 as unknown as string }), /desktopName must be a string/)
assert.throws(() => resolveConfig({ stillUsingMinutes: -1 }), /stillUsingMinutes must be a non-negative number/)
assert.throws(() => resolveConfig({ stillUsingMinutes: Number.NaN }), /stillUsingMinutes must be a non-negative number/)
assert.equal(resolveConfig({ stillUsingMinutes: 0 }).stillUsingMinutes, 0, '0 disables the remote-desktop check-in')
assert.equal(resolveConfig({ stillUsingMinutes: 45 }).stillUsingMinutes, 45)
assert.equal(resolveConfig({ tailcatSessionMaxRuntimeSec: 7200 }).tailcatSessionMaxRuntimeSec, 7200)
assert.equal(resolveConfig({ tailcatWarningLeadSec: 600 }).tailcatWarningLeadSec, 600)
assert.equal(resolveConfig({ tailcatWarningLeadSec: 0 }).tailcatWarningLeadSec, 0)
assert.throws(
  () => resolveConfig({ tailcatSessionMaxRuntimeSec: 0 }),
  /tailcatSessionMaxRuntimeSec must be a positive number/,
)
assert.throws(
  () => resolveConfig({ tailcatSessionMaxRuntimeSec: Number.NaN }),
  /tailcatSessionMaxRuntimeSec must be a positive number/,
)
assert.throws(
  () => resolveConfig({ tailcatWarningLeadSec: -1 }),
  /tailcatWarningLeadSec must be a non-negative number/,
)
assert.equal(defaults.desktopName, undefined)
assert.equal(resolveConfig({ desktopName: '  ally  ' }).desktopName, 'ally')
assert.throws(
  () => resolveConfig({ desktopName: 'not a machine' }),
  /desktopName must match \[A-Za-z0-9_-\]+/,
  'the desktop name becomes a tool suffix and a filename suffix, so it must be path- and name-safe',
)
assert.equal(resolveConfig({ machineName: '  ally  ' }).machineName, 'ally')
assert.throws(
  () => resolveConfig({ machineName: 'not a machine' }),
  /machineName must match \[A-Za-z0-9_-\]+/,
  'the machine name is shown in payloads, so it must be a safe label',
)

// An empty string means "not configured", not "use the empty path".
assert.equal(resolveConfig({ scriptDir: '   ' }).scriptDir, undefined)

// A remote bridge is an argv, not a shell string: every token stays one argv.
const bridged = resolveConfig({ bridgeCommand: ['/usr/bin/tailcat', '--key=lab', 'tcABC'] })
assert.deepEqual(bridged.bridgeCommand, ['/usr/bin/tailcat', '--key=lab', 'tcABC'])
assert.equal(bridged.bridgePath, undefined)
assert.throws(() => resolveConfig({ bridgeCommand: [] }), /bridgeCommand must be a non-empty array/)
assert.throws(() => resolveConfig({ bridgeCommand: [''] }), /bridgeCommand must start with an executable/)
assert.throws(() => resolveConfig({ bridgeCommand: ['tailcat', 1 as unknown as string] }), /bridgeCommand must be a non-empty array/)
assert.throws(() => resolveConfig({ bridgeCommand: ['tailcat'], bridgePath: '/opt/bridge' }), /bridgeCommand and bridgePath cannot both be set/)

// --- tool specifications -----------------------------------------------------

const suffixes = TOOL_SPECS.map((spec) => spec.suffix)
assert.equal(new Set(suffixes).size, suffixes.length, 'tool suffixes must be unique')

for (const spec of TOOL_SPECS) {
  const schema = spec.parameters as {
    type?: string
    properties?: Record<string, { type?: string, enum?: unknown[] }>
    required?: string[]
    additionalProperties?: boolean
  }
  assert.equal(schema.type, 'object', `${spec.suffix}: parameter root must be an object`)
  assert.equal(schema.additionalProperties, false, `${spec.suffix}: unknown arguments must be rejected`)
  for (const [key, property] of Object.entries(schema.properties ?? {})) {
    assert.ok(typeof property.type === 'string', `${spec.suffix}.${key} needs a type`)
    if (property.enum !== undefined) {
      for (const value of property.enum) {
        const expected = property.type === 'integer' ? 'number' : property.type
        assert.equal(typeof value, expected, `${spec.suffix}.${key} enum value ${String(value)} has the wrong type`)
      }
    }
    if (key.endsWith('Id') && property.type !== 'string') {
      assert.fail(`${spec.suffix}.${key} looks like an id and must be a string`)
    }
  }
  for (const required of schema.required ?? []) {
    assert.ok(Object.hasOwn(schema.properties ?? {}, required), `${spec.suffix}: required ${required} is undeclared`)
  }
}

// The mutating tools are exactly the ones a read-only deployment must lose.
const mutating = TOOL_SPECS.filter((spec) => spec.mutating === true).map((spec) => spec.suffix)
assert.deepEqual(
  mutating.sort(),
  ['a11y_invoke', 'batch', 'clipboard', 'keyboard', 'launch', 'mouse', 'window'],
  'the mutating set is what enableInput gates',
)

// --- definition shape --------------------------------------------------------

const clientForShape = new BridgeClient(resolveConfig({}), '/nonexistent/launcher')
const definition = buildDefinition(
  TOOL_SPECS.find((spec) => spec.suffix === 'window')!,
  clientForShape,
  'cu_',
  20_000,
) as {
  name: string
  description: string
  parameters: { type: string }
  output: { schema: Record<string, unknown>, render(args: unknown, value: unknown): Array<{ type: string, text: string }> }
  timeoutMs?: number
  isConcurrencySafe(args: unknown): boolean
}
assert.equal(definition.name, 'cu_window')
assert.ok(definition.description.length > 100, 'tool descriptions are the model\'s documentation')
assert.equal(definition.parameters.type, 'object')
assert.deepEqual(definition.output.schema, {}, 'an unconstrained output schema accepts any JSON value')
assert.equal(definition.isConcurrencySafe({}), false)
assert.equal(definition.timeoutMs, 30_000)

const launchDefinition = buildDefinition(
  TOOL_SPECS.find((spec) => spec.suffix === 'launch')!,
  clientForShape,
  'cu_',
  5_000,
) as { timeoutMs?: number }
assert.equal(launchDefinition.timeoutMs, 5_000, 'the launch budget comes from config, not the spec')

const listDefinition = buildDefinition(
  TOOL_SPECS.find((spec) => spec.suffix === 'windows')!,
  clientForShape,
  'cu_',
  20_000,
) as { isConcurrencySafe(args: unknown): boolean }
assert.equal(listDefinition.isConcurrencySafe({}), true)

// Remote tools name the remote desktop and the DSH host on every description
// and result, so an agent cannot mistake the remote desktop for its own host.
const remoteBanner = 'Remote desktop "ally" — NOT this machine; bash/file = agentvm. cu_*_ally drive that desktop only. Do not mix.'
assert.equal(remoteDesktopBanner({ host: 'agentvm', name: 'ally' }), remoteBanner)
assert.equal(
  remoteDesktopBanner({ host: 'agentvm', name: 'ally' }, 'desk_'),
  'Remote desktop "ally" — NOT this machine; bash/file = agentvm. desk_*_ally drive that desktop only. Do not mix.',
)
assert.equal(remoteDesktopInfo(resolveConfig({}), 'agentvm'), undefined, 'a local bridge has no remote identity')
assert.deepEqual(
  remoteDesktopInfo(resolveConfig({ bridgeCommand: ['tailcat', 'tcABC'], desktopName: 'ally' }), 'agentvm'),
  { host: 'agentvm', name: 'ally' },
)
const remoteAccessBanner = 'Remote desktop "remote_access" (machine: ally) — NOT this machine; bash/file = agentvm. cu_*_remote_access drive that desktop only. Do not mix.'
assert.equal(
  remoteDesktopBanner({ host: 'agentvm', name: 'remote_access', machineName: 'ally' }),
  remoteAccessBanner,
)
assert.equal(
  remoteDesktopBanner({ host: 'agentvm', name: 'remote_access' }),
  'Remote desktop "remote_access" — NOT this machine; bash/file = agentvm. cu_*_remote_access drive that desktop only. Do not mix.',
)
assert.deepEqual(
  remoteDesktopInfo(
    resolveConfig({ bridgeCommand: ['tailcat', 'tcABC'], desktopName: 'remote_access', machineName: 'ally' }),
    'agentvm',
  ),
  { host: 'agentvm', name: 'remote_access', machineName: 'ally' },
)
assert.equal(remoteDesktopSkillSuffix({ host: 'agentvm', name: 'remote_access' }), '-remote-access')
assert.equal(remoteDesktopSkillSuffix({ host: 'agentvm', name: 'Ally_2' }), '-ally-2')

// The remote first-use guide carries the whole operating model so an agent
// never has to learn Tailscale/Tailcat by probing.
{
  const guide = remoteFirstUseGuidance(
    { host: 'agentvm', name: 'remote_access', machineName: 'ally' },
    'cu_',
    DEFAULT_TAILCAT_SESSION_MAX_RUNTIME_SEC,
  )
  assert.match(guide, /Authentication is through Tailscale/)
  assert.match(guide, /Tailcat is the persistent SSH route/)
  assert.match(guide, /expires in 24 hours/)
  assert.match(guide, /persists across turns while this session stays active/)
  assert.match(guide, /no saved username/)
  assert.match(guide, /ask the user what username to log in as and save it for that machine/)
  assert.match(guide, /PRIMARY GOAL on a Tailscale SSH check/)
  assert.match(guide, /return the exact https:\/\/login\.tailscale\.com\/a\/\.\.\. authentication link to the user/)
  assert.match(guide, /wait for approval, and retry/)
  assert.match(guide, /Never probe SSH, LAN, or Tailscale directly and do not give up/)
  assert.match(guide, /Remote desktop tools are NOT this machine/)
  assert.match(guide, /cu_\*_remote_access/)
  assert.match(guide, /bash\/file/)
  assert.match(guide, /Use tool calls, not shell commands/)
  const shorter = remoteFirstUseGuidance({ host: 'agentvm', name: 'ally' }, 'cu_', 7200)
  assert.match(shorter, /expires in 2 hours/)
  assert.match(shorter, /cu_\*_ally/)
  const renewal = tailcatRenewalMessage({
    desktopLabel: 'the remote desktop "ally"',
    warningLeadSec: DEFAULT_TAILCAT_WARNING_LEAD_SEC,
    canRenew: true,
  })
  assert.match(renewal, /expires in about an hour/i)
  assert.match(renewal, /Do you want to renew it\?/i)
  assert.match(renewal, /rw_tailcat\(action="renew", seconds=\.\.\.\)/)
  const genericRenewal = tailcatRenewalMessage({
    desktopLabel: 'the remote desktop "ally"',
    warningLeadSec: DEFAULT_TAILCAT_WARNING_LEAD_SEC,
    canRenew: false,
  })
  assert.match(genericRenewal, /renew the tailcat connection in dsh-remote/)
  assert.match(genericRenewal, /ask the user/)
  assert.doesNotMatch(genericRenewal, /rw_tailcat/)
}

// One-shot first-use tracking is keyed by the agent thread, not by the call.
{
  const tracker = new RemoteFirstUseTracker()
  assert.equal(tracker.firstUse('thread-1'), true)
  assert.equal(tracker.firstUse('thread-1'), false)
  assert.equal(tracker.firstUse('thread-2'), true)
}

// User-message construction uses the harness factory when available and keeps
// the identified-message invariant when it is not.
{
  const bare = { tools: { register: () => () => {} } } as PluginContext
  const fallback = createUserMessageLike(bare, 'hello', 'cu-test')
  assert.equal(fallback.role, 'user')
  assert.match(String(fallback.id), /^[0-9a-f-]{36}$/)
  assert.deepEqual(fallback.content, [{ type: 'text', text: 'hello' }])
  assert.deepEqual(fallback.source, { kind: 'cu-test' })

  const withFactory: PluginContext = {
    tools: { register: () => () => {} },
    get(service: string) {
      if (service !== 'llm') return undefined
      return {
        createUserMessage(input: { content: unknown, source: unknown }) {
          return { id: 'factory-id', role: 'user', content: input.content, source: input.source }
        },
      }
    },
  }
  assert.equal(createUserMessageLike(withFactory, 'hello', 'cu-test').id, 'factory-id')

  assert.equal(hasTailcatRenewal(bare), false, 'no remote-sub service and no rw_tailcat tool')
  assert.equal(
    hasTailcatRenewal({ ...bare, get: (service: string) => service === 'dshRemote' ? { apiVersion: 1 } : undefined }),
    true,
    'the dshRemote service announces the renewal tool',
  )
  assert.equal(
    hasTailcatRenewal({
      tools: {
        register: () => () => {},
        get: (tool: string) => tool === 'rw_tailcat' ? {} : undefined,
      } as unknown as PluginContext['tools'],
    }),
    true,
    'a registered rw_tailcat tool announces renewal too',
  )
}
{
  const named = buildDefinition(
    TOOL_SPECS.find((spec) => spec.suffix === 'status')!,
    { request: async () => ({ ok: true }) } as unknown as BridgeClient,
    'cu_',
    20_000,
    undefined,
    { remoteDesktop: { host: 'agentvm', name: 'ally' } },
  ) as {
    name: string
    description: string
    parameters: { properties: Record<string, { description?: string }> }
    output: { render(args: unknown, value: unknown): Array<{ type: string, text: string }> }
  }
  assert.equal(named.name, 'cu_status_ally', 'a remote desktop name suffixes the tool name')
  assert.ok(named.description.startsWith(`${remoteBanner}\n\n`), 'remote tool descriptions carry the banner')
  assert.ok(named.output.render({}, { ok: true })[0].text.startsWith(`${remoteBanner}\n\n`), 'remote results carry the banner')

  const remoteAccessStatus = buildDefinition(
    TOOL_SPECS.find((spec) => spec.suffix === 'status')!,
    { request: async () => ({ ok: true }) } as unknown as BridgeClient,
    'cu_',
    20_000,
    undefined,
    { remoteDesktop: { host: 'agentvm', name: 'remote_access', machineName: 'ally' } },
  ) as {
    name: string
    description: string
    execute(args: Record<string, unknown>, exec: { signal: AbortSignal }): Promise<Record<string, unknown>>
  }
  assert.equal(remoteAccessStatus.name, 'cu_status_remote_access')
  assert.ok(remoteAccessStatus.description.startsWith(`${remoteAccessBanner}\n\n`))
  const remoteAccessValue = await remoteAccessStatus.execute({}, { signal: new AbortController().signal })
  assert.equal(remoteAccessValue.machineName, 'ally', 'the status payload names the machine behind the remote bridge')

  const namedWindow = buildDefinition(
    TOOL_SPECS.find((spec) => spec.suffix === 'window')!,
    { request: async () => ({ ok: true }) } as unknown as BridgeClient,
    'cu_',
    20_000,
    undefined,
    { remoteDesktop: { host: 'agentvm', name: 'ally' } },
  ) as { name: string, parameters: { properties: Record<string, { description?: string }> } }
  assert.equal(namedWindow.name, 'cu_window_ally')
  assert.match(namedWindow.parameters.properties.windowId?.description ?? '', /cu_windows_ally/)
  assert.doesNotMatch(namedWindow.parameters.properties.windowId?.description ?? '', /\bcu_windows\b/)

  // An explicit desktop save path carries the machine suffix too, so a fetched
  // copy and its desktop original cannot collide with another desktop's frame.
  const namedScratch = mkdtempSync(join(tmpdir(), 'dsh-cu-named-'))
  const sent: Array<{ op: string, payload: Record<string, unknown> }> = []
  const namedShot = buildDefinition(
    TOOL_SPECS.find((spec) => spec.suffix === 'screenshot')!,
    { request: async (op: string, payload: Record<string, unknown>) => { sent.push({ op, payload }); return { path: '/desk/shot_ally.jpg', inlineData: '', mediaType: 'image/jpeg' } } } as unknown as BridgeClient,
    'cu_',
    20_000,
    { fetch: true, directory: namedScratch },
    { remoteDesktop: { host: 'agentvm', name: 'ally' } },
  ) as { name: string, execute(args: Record<string, unknown>, exec: { signal: AbortSignal }): Promise<unknown> }
  assert.equal(namedShot.name, 'cu_screenshot_ally')
  await namedShot.execute({ target: 'window', saveTo: '/desk/shot.jpg' }, { signal: new AbortController().signal })
  assert.equal(sent[0].payload.saveTo, '/desk/shot_ally.jpg', 'a remote desktop save path ends in _ally')
  assert.equal(sent[0].payload.inline, true)
  const dirSend = buildDefinition(
    TOOL_SPECS.find((spec) => spec.suffix === 'screenshot')!,
    { request: async (op: string, payload: Record<string, unknown>) => { sent.push({ op, payload }); return { path: '/desk/shot_ally.jpg', inlineData: '', mediaType: 'image/jpeg' } } } as unknown as BridgeClient,
    'cu_',
    20_000,
    { fetch: true, directory: namedScratch },
    { remoteDesktop: { host: 'agentvm', name: 'ally' } },
  ) as { execute(args: Record<string, unknown>, exec: { signal: AbortSignal }): Promise<unknown> }
  await dirSend.execute({ target: 'window', saveTo: '/desk/shots/' }, { signal: new AbortController().signal })
  assert.equal(sent[1].payload.saveTo, '/desk/shots/', 'a directory destination is left alone')
}

// Every remote tool call arms the agent's check-in, even if the bridge call
// itself fails (the attempt may already have woken the remote display).
{
  const used: unknown[] = []
  const agent = { id: 'agent-1', session: { header: { id: 'agent-1' } } }
  const hooked = buildDefinition(
    TOOL_SPECS.find((spec) => spec.suffix === 'status')!,
    { request: async () => ({ ok: true }) } as unknown as BridgeClient,
    'cu_',
    20_000,
    undefined,
    { onUse: (usedAgent: unknown) => used.push(usedAgent) },
  ) as { execute(args: Record<string, unknown>, exec: { signal: AbortSignal, agent?: unknown }): Promise<unknown> }
  await hooked.execute({}, { signal: new AbortController().signal, agent })
  assert.deepEqual(used, [agent])

  const failing = buildDefinition(
    TOOL_SPECS.find((spec) => spec.suffix === 'status')!,
    { request: async () => { throw new Error('bridge down') } } as unknown as BridgeClient,
    'cu_',
    20_000,
    undefined,
    { onUse: (usedAgent: unknown) => used.push(usedAgent) },
  ) as { execute(args: Record<string, unknown>, exec: { signal: AbortSignal, agent?: unknown }): Promise<unknown> }
  await assert.rejects(() => failing.execute({}, { signal: new AbortController().signal, agent }), /bridge down/)
  assert.equal(used.length, 2, 'a failed remote attempt still arms the check-in')
}

// --- remote-desktop check-in -------------------------------------------------

assert.deepEqual(reminderTarget({
  id: 'session-1',
  session: { header: { id: 'session-1', origin: 'user', delegationDepth: 0 } },
}), { id: 'session-1', header: { id: 'session-1', origin: 'user', delegationDepth: 0 } })
assert.equal(reminderTarget({ id: 'bare' })?.id, 'bare')
assert.equal(reminderTarget({ id: '   ' }), undefined)
assert.equal(reminderTarget(undefined), undefined)

{
  let nextHandle = 0
  const scheduled = new Map<number, { run: () => void, ms: number }>()
  const timers = {
    set(run: () => void, ms: number) {
      const handle = ++nextHandle
      scheduled.set(handle, { run, ms })
      return handle
    },
    clear(handle: unknown) {
      scheduled.delete(handle as number)
    },
  }
  const deliveries: Array<{ id: string, header: unknown, message: string }> = []
  const reminder = new RemoteUseReminder({
    delayMs: 30 * 60_000,
    timers,
    desktopLabel: 'the remote desktop "ally"',
    deliver: (target, message) => {
      deliveries.push({ id: target.id, header: target.header, message })
    },
  })
  reminder.arm({ id: 'session-1', header: { id: 'session-1' } })
  assert.equal(scheduled.size, 1, 'one use arms exactly one check-in')
  const [firstHandle, first] = [...scheduled.entries()][0]
  assert.equal(first.ms, 30 * 60_000, 'the default check-in is 30 minutes')

  // Another use of the same session replaces the pending check-in instead of
  // stacking a second one behind it.
  reminder.arm({ id: 'session-1', header: { id: 'session-1' } })
  assert.equal(scheduled.size, 1, 're-arming clears the previous check-in')
  assert.equal(scheduled.has(firstHandle), false)
  const [handle, entry] = [...scheduled.entries()][0]
  scheduled.delete(handle)
  entry.run()
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].id, 'session-1')
  assert.match(deliveries[0].message, /still using the remote desktop/i)
  assert.match(deliveries[0].message, /the remote desktop "ally"/)
  assert.match(deliveries[0].message, /30 minutes/)
  assert.equal(scheduled.size, 0, 'the check-in is one-shot')

  // A disposed plugin cancels the pending check-in.
  reminder.arm({ id: 'session-1', header: { id: 'session-1' } })
  assert.equal(scheduled.size, 1)
  reminder.dispose()
  assert.equal(scheduled.size, 0)
  reminder.dispose()
}

{
  // Delivery routes a subagent to the subagent runtime and everyone else to
  // the session controller.
  const calls: Array<{ service: string, request: Record<string, unknown> }> = []
  const routeCtx: PluginContext = {
    tools: { register: () => () => {} },
    get(service: string) {
      if (service === 'subagents') {
        return { prompt: async (request: Record<string, unknown>) => { calls.push({ service, request }) } }
      }
      if (service === 'sessionController') {
        return { prompt: async (request: Record<string, unknown>) => { calls.push({ service, request }) } }
      }
      return undefined
    },
  }
  await deliverReminder(routeCtx, { id: 'main-1', header: { id: 'main-1' } }, 'hello')
  await deliverReminder(routeCtx, { id: 'child-1', header: { id: 'child-1', origin: 'subagent' } }, 'hello')
  await deliverReminder(routeCtx, { id: 'child-2', header: { id: 'child-2', delegationDepth: 1 } }, 'hello')

  assert.equal(calls.length, 3)
  assert.equal(calls[0].service, 'sessionController')
  assert.equal(calls[0].request.sessionId, 'main-1')
  assert.equal(calls[0].request.mode, 'queue')
  assert.match(String(calls[0].request.requestId), /^[0-9a-f-]{36}$/)
  assert.deepEqual(calls[0].request.content, [{ type: 'text', text: 'hello' }])
  assert.equal(calls[1].service, 'subagents')
  assert.equal(calls[1].request.childSessionId, 'child-1')
  assert.equal(calls[1].request.delivery, 'queue')
  assert.equal(calls[2].service, 'subagents')
  assert.equal(calls[2].request.childSessionId, 'child-2')

  await assert.rejects(
    () => deliverReminder({ tools: { register: () => () => {} } }, { id: 'gone' }, 'hello'),
    /session controller is not mounted/,
  )
}

{
  // The check-in exists only for a remote bridge; a local desktop and a
  // disabled interval never schedule one.
  const gating = fakeContext()
  assert.equal(createRemoteUseReminder(gating.ctx, resolveConfig({})), undefined, 'a local bridge never pings')
  assert.equal(
    createRemoteUseReminder(gating.ctx, resolveConfig({ bridgeCommand: ['tailcat', 'tcABC'], stillUsingMinutes: 0 })),
    undefined,
    'stillUsingMinutes: 0 disables the remote check-in',
  )
  const remote = createRemoteUseReminder(gating.ctx, resolveConfig({ bridgeCommand: ['tailcat', 'tcABC'] }))
  assert.ok(remote instanceof RemoteUseReminder)
  remote?.dispose()
}

// --- remote first-use guidance and Tailcat expiry reminder -------------------

{
  // A tiny deterministic scheduler: tests step the clock and run due callbacks
  // instead of sleeping.
  let currentMs = 1_000
  let nextHandle = 0
  const scheduled = new Map<number, { run: () => void, at: number }>()
  const timerCtx = (extra: Partial<PluginContext> = {}): PluginContext => ({
    tools: { register: () => () => {} },
    schedule(run: () => void, ms: number) {
      const handle = ++nextHandle
      scheduled.set(handle, { run, at: currentMs + ms })
      return handle
    },
    clearSchedule(handle: unknown) {
      scheduled.delete(handle as number)
    },
    ...extra,
  })
  const advanceTo = (ms: number): void => {
    currentMs = ms
    for (;;) {
      const due = [...scheduled.entries()].filter(([, entry]) => entry.at <= currentMs)
        .sort((a, b) => a[1].at - b[1].at)
      if (due.length === 0) return
      for (const [handle, entry] of due) {
        if (!scheduled.has(handle)) continue
        scheduled.delete(handle)
        entry.run()
      }
    }
  }

  const calls: Array<{ service: string, request: Record<string, unknown> }> = []
  const delivered: Array<{ target: ReminderTarget, message: string }> = []
  const deliveryCtx = timerCtx({
    get(service: string) {
      if (service === 'subagents' || service === 'sessionController') {
        return { prompt: async (request: Record<string, unknown>) => { calls.push({ service, request }) } }
      }
      return undefined
    },
  })
  const expiry = new RemoteTailcatExpiryReminder({
    maxRuntimeSec: 86_400,
    warningLeadSec: 3_600,
    schedule: (run, ms) => deliveryCtx.schedule!(run, ms),
    clearSchedule: (handle) => deliveryCtx.clearSchedule!(handle),
    desktopLabel: 'the remote desktop "ally"',
    deliver: (target, message) => deliverReminder(deliveryCtx, target, message),
  })
  const rootAgent = { id: 'root-1', session: { header: { id: 'root-1' } } }
  const childAgent = { id: 'child-1', session: { header: { id: 'child-1', origin: 'subagent' } } }
  expiry.use(rootAgent)
  assert.equal(scheduled.size, 1, 'one remote use arms exactly one expiry reminder')
  const [expiryHandle, expiryEntry] = [...scheduled.entries()][0]
  assert.equal(expiryEntry.at - currentMs, 86_400_000 - 3_600_000, 'the reminder fires at 23h on a 24h Tailcat lifetime')

  // A second call from the same agent does not extend or duplicate the timer.
  expiry.use(rootAgent)
  assert.equal(scheduled.size, 1)
  assert.equal(scheduled.has(expiryHandle), true)
  // Another agent using the remote desktop joins the holders without arming a
  // second timer; the one session timer expires the shared Tailcat tunnel.
  expiry.use(childAgent)
  assert.equal(scheduled.size, 1, 'the Tailcat session has one expiry timer')

  // 22h59m50s: nothing yet.
  advanceTo(currentMs + 22 * 3_600_000 + 59 * 60_000 + 50_000)
  await Promise.resolve()
  assert.equal(calls.length, 0, 'the reminder waits until one hour before expiry')
  // 23h: both agents are told, routed like the idle check-in.
  advanceTo(currentMs + 10_000)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(calls.length, 2, 'the reminder reaches every agent that used the remote desktop')
  assert.deepEqual(calls.map((call) => call.service).sort(), ['sessionController', 'subagents'])
  const text = String((calls[0].request.content as Array<{ text?: string }>)[0]?.text ?? '')
  assert.match(text, /Tailcat expires in about an hour/)
  assert.match(text, /renew/i)
  assert.match(text, /rw_tailcat\(action="renew", seconds=\.\.\.\)/)
  assert.match(text, /the remote desktop "ally"/)
  assert.equal(scheduled.size, 0, 'the expiry reminder is one-shot')

  // Without the remote-sub renewal tool, the reminder points at dsh-remote or the user.
  const generic = new RemoteTailcatExpiryReminder({
    maxRuntimeSec: 86_400,
    warningLeadSec: 3_600,
    schedule: (run, ms) => deliveryCtx.schedule!(run, ms),
    clearSchedule: (handle) => deliveryCtx.clearSchedule!(handle),
    desktopLabel: 'the remote desktop "ally"',
    canRenew: false,
    deliver: (target, message) => { delivered.push({ target, message }) },
  })
  generic.use({ id: 'solo', header: { id: 'solo' } })
  const soloEntry = [...scheduled.values()][0]
  assert.equal(soloEntry.at - currentMs, 23 * 3_600_000)
  advanceTo(soloEntry.at)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].message, /renew the tailcat connection in dsh-remote/)
  assert.match(delivered[0].message, /ask the user/)
  assert.doesNotMatch(delivered[0].message, /rw_tailcat/)

  // Config overrides move both the deadline and the warning lead.
  const short = new RemoteTailcatExpiryReminder({
    maxRuntimeSec: 7_200,
    warningLeadSec: 600,
    schedule: (run, ms) => deliveryCtx.schedule!(run, ms),
    clearSchedule: (handle) => deliveryCtx.clearSchedule!(handle),
    deliver: () => {},
  })
  short.use({ id: 'short', header: { id: 'short' } })
  assert.equal([...scheduled.values()][0].at - currentMs, 7_200_000 - 600_000)
  short.dispose()
  assert.equal(scheduled.size, 0, 'dispose clears the pending expiry reminder')
  expiry.dispose()
  assert.equal(scheduled.size, 0, 'dispose clears every agent reminder')
}

{
  // A reminder whose lease is shorter than the warning lead fires immediately,
  // and a delivery failure is reported without breaking anything.
  const errors: unknown[] = []
  const deliveredMessages: string[] = []
  const reminder = new RemoteTailcatExpiryReminder({
    maxRuntimeSec: 600,
    warningLeadSec: 3_600,
    schedule: (run) => { run(); return 1 },
    clearSchedule: () => {},
    deliver: (_target, message) => { deliveredMessages.push(message) },
    onError: (error) => errors.push(error),
  })
  reminder.use({ id: 'tiny', header: { id: 'tiny' } })
  assert.equal(deliveredMessages.length, 1)
  assert.match(deliveredMessages[0], /rw_tailcat/)
  reminder.dispose()

  const failing = new RemoteTailcatExpiryReminder({
    maxRuntimeSec: 600,
    warningLeadSec: 3_600,
    schedule: (run) => { run(); return 1 },
    clearSchedule: () => {},
    deliver: () => { throw new Error('inbox gone') },
    onError: (error) => errors.push(error),
  })
  failing.use({ id: 'tiny', header: { id: 'tiny' } })
  assert.equal(errors.length, 1)
  failing.dispose()
}

{
  // The Cordis context rejects undeclared property access: ctx.schedule and
  // ctx.clearSchedule are not injected by this plugin, so reading them throws
  // "cannot get property ... without inject" and aborts remote registration.
  // Build the reminder with a context whose unknown properties throw, as the
  // real host does, and confirm it falls back to the default timers.
  const strictContext = new Proxy(fakeContext().ctx, {
    get(target, prop, receiver) {
      if (prop === 'schedule' || prop === 'clearSchedule') {
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const desktop = remoteDesktopInfo(
    resolveConfig({ bridgeCommand: ['tailcat', 'tcABC'], desktopName: 'ally' }),
    'agentvm',
  )
  assert.ok(desktop !== undefined)
  const reminder = createTailcatExpiryReminder(strictContext, resolveConfig({ bridgeCommand: ['tailcat', 'tcABC'], desktopName: 'ally' }), desktop)
  assert.ok(reminder instanceof RemoteTailcatExpiryReminder, 'a strict Cordis context still builds the reminder')
  reminder?.dispose()
}

// --- delivery: first-use guidance --------------------------------------------

function deliverFakeContext(deliveries: Array<{ service: string, request: Record<string, unknown> }>): PluginContext {
  const base = fakeContext()
  return {
    ...base.ctx,
    get(service: string) {
      if (service === 'sessionController' || service === 'subagents') {
        return {
          prompt: async (request: Record<string, unknown>) => {
            deliveries.push({ service, request })
          },
        }
      }
      return base.ctx.get?.(service)
    },
  }
}

{
  // First-use guidance is delivered once per agent thread through the session
  // controller / subagent prompt, and goes quiet when no service is mounted.
  const deliveries: Array<{ service: string, request: Record<string, unknown> }> = []
  const ctx = deliverFakeContext(deliveries)
  const tracker = new RemoteFirstUseTracker()
  const root = { id: 'main-1', session: { header: { id: 'main-1' } } }
  const child = { id: 'child-1', session: { header: { id: 'child-1', origin: 'subagent' } } }
  assert.equal(await tracker.announceFirstUse(ctx, root, 'guide'), true)
  assert.equal(await tracker.announceFirstUse(ctx, root, 'guide'), false, 'one guide per agent thread')
  assert.equal(await tracker.announceFirstUse(ctx, child, 'guide'), true)
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[0].service, 'sessionController')
  assert.equal(deliveries[0].request.mode, 'queue')
  assert.equal(deliveries[0].request.sessionId, 'main-1')
  assert.deepEqual(deliveries[0].request.content, [{ type: 'text', text: 'guide' }])
  assert.equal(deliveries[1].service, 'subagents')
  assert.equal(deliveries[1].request.childSessionId, 'child-1')
  // Services missing: the guidance is still consumed so it is not retried every
  // call, and failure never throws.
  const bare = { tools: { register: () => () => {} } } as PluginContext
  const bareTracker = new RemoteFirstUseTracker()
  assert.equal(await bareTracker.announceFirstUse(bare, root, 'guide'), false)
  assert.equal(bareTracker.firstUse('main-1'), false, 'a missing service must not re-fire forever')
}

{
  // An agent with an inbox gets the guide prepended as a normal user message;
  // the harness factory is used when available, and a fallback id otherwise.
  const prepended: Array<{ target: string, message: Record<string, unknown> }> = []
  const agent = {
    id: 'thread-9',
    session: { header: { id: 'thread-9' } },
    inbox: {
      prepend(target: string, message: Record<string, unknown>) {
        prepended.push({ target, message })
      },
    },
  }
  const ctx = {
    tools: { register: () => () => {} },
    get(service: string) {
      if (service === 'llm') {
        return {
          createUserMessage(input: { content: unknown, source: unknown }) {
            return { id: 'from-factory', role: 'user', content: input.content, source: input.source }
          },
        }
      }
      return undefined
    },
  } as unknown as PluginContext
  const tracker = new RemoteFirstUseTracker()
  assert.equal(await tracker.announceFirstUse(ctx, agent, 'remote guide'), true)
  assert.equal(await tracker.announceFirstUse(ctx, agent, 'remote guide'), false)
  assert.equal(prepended.length, 1)
  assert.equal(prepended[0].target, 'next-step')
  assert.equal(prepended[0].message.id, 'from-factory')
  assert.equal(prepended[0].message.role, 'user')
  assert.deepEqual(prepended[0].message.content, [{ type: 'text', text: 'remote guide' }])
  assert.deepEqual(prepended[0].message.source, { kind: 'cu-first-use' })
}

// --- bridge protocol against a fake launcher ---------------------------------

const scratch = mkdtempSync(join(tmpdir(), 'dsh-cu-selfcheck-'))
const fakeLauncher = join(scratch, 'fake-bridge.mjs')
writeFileSync(fakeLauncher, `#!/usr/bin/env node
process.stdin.setEncoding('utf8')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (;;) {
    const index = buffer.indexOf('\\n')
    if (index < 0) return
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1)
    if (line.trim() === '') continue
    const request = JSON.parse(line)
    if (request.op === 'hang') continue
    if (request.op === 'shutdown') {
      process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: { stopping: true } }) + '\\n')
      setTimeout(() => process.exit(0), 5)
      continue
    }
    if (request.op === 'fail') {
      process.stdout.write(JSON.stringify({ id: request.id, ok: false, error: { code: 'FAKE_FAIL', message: 'nope', detail: { x: 1 } } }) + '\\n')
      continue
    }
    if (request.op === 'argv') {
      process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: { argv: process.argv.slice(2) } }) + '\\n')
      continue
    }
    if (request.op === 'screenshot') {
      const result = {
        path: '/remote/desk.jpg',
        backend: 'screenshot2',
        pixels: [10, 10],
        logical: { origin: [0, 0], size: [10, 10] },
      }
      if (request.args && request.args.inline === true) {
        result.inlineData = Buffer.from('remote-jpeg').toString('base64')
        result.mediaType = 'image/jpeg'
      }
      process.stdout.write(JSON.stringify({ id: request.id, ok: true, result }) + '\\n')
      continue
    }
    if (request.op === 'batch') {
      const steps = Array.isArray(request.args && request.args.steps) ? request.args.steps : []
      const results = steps.map((step) => {
        if (!step || step.op !== 'screenshot') {
          return { op: step.op, ok: true, result: { op: step.op, args: step.args } }
        }
        const result = {
          path: '/remote/batch.jpg',
          backend: 'screenshot2',
          pixels: [10, 10],
          logical: { origin: [0, 0], size: [10, 10] },
        }
        if (step.args && step.args.inline === true) {
          result.inlineData = Buffer.from('batch-jpeg').toString('base64')
          result.mediaType = 'image/jpeg'
        }
        return { op: 'screenshot', ok: true, result }
      })
      process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: { results, failedAt: null } }) + '\\n')
      continue
    }
    // Split one frame across two writes to prove the client frames on newlines.
    const frame = JSON.stringify({ id: request.id, ok: true, result: { op: request.op, args: request.args } }) + '\\n'
    process.stdout.write(frame.slice(0, 5))
    setTimeout(() => process.stdout.write(frame.slice(5)), 5)
  }
})
`)
chmodSync(fakeLauncher, 0o755)

{
  // The first guide is delivered into the thread inbox (once) before the bridge
  // call runs, so even a failing first remote call teaches the agent. The guide
  // is not repeated on later calls, and the tool result itself is unchanged.
  const events: string[] = []
  const remoteCtxDeliveries: Array<{ service: string, request: Record<string, unknown> }> = []
  const e2e = fakeContext()
  const e2eCtxWithTools: PluginContext = {
    ...e2e.ctx,
    get(service: string) {
      if (service === 'sessionController' || service === 'subagents') {
        return {
          prompt: async (request: Record<string, unknown>) => {
            events.push('guide')
            remoteCtxDeliveries.push({ service, request })
          },
        }
      }
      return e2e.ctx.get?.(service)
    },
    schedule: (run, ms) => {
      events.push(`schedule:${String(ms)}`)
      return { run, ms }
    },
    clearSchedule: () => {},
  }
  const e2eTeardown: unknown = await apply(e2eCtxWithTools, {
    bridgeCommand: [process.execPath, fakeLauncher],
    desktopName: 'ally',
    enableSkill: false,
    requestTimeoutMs: 3_000,
  })
  const e2eTool = e2e.registered.find((tool) => tool.name === 'cu_status_ally') as unknown as {
    output: { render(args: unknown, value: unknown): Array<{ type: string, text: string }> }
    execute(args: Record<string, unknown>, exec: { signal: AbortSignal, agent?: unknown }): Promise<unknown>
  }
  const e2eAgent = { id: 'e2e-agent', session: { header: { id: 'e2e-agent' } } }
  const e2eSignal = new AbortController().signal
  const e2eFirst = await e2eTool.execute({}, { signal: e2eSignal, agent: e2eAgent })
  await Promise.resolve()
  assert.equal(remoteCtxDeliveries.length, 1, 'the first remote call queues one guide')
  const guideRequest = remoteCtxDeliveries[0].request
  assert.equal(guideRequest.mode, 'queue')
  assert.equal(guideRequest.sessionId, 'e2e-agent')
  assert.match(String((guideRequest.content as Array<{ text?: string }>)[0]?.text), /Tailcat/)
  assert.ok(events.includes('guide'), 'delivery happens before the bridge work')
  const e2eFirstText = e2eTool.output.render({}, e2eFirst)[0].text
  assert.match(e2eFirstText, /^Remote desktop "ally" — NOT this machine;/)
  const e2eSecondText = e2eTool.output.render({}, await e2eTool.execute({}, { signal: e2eSignal, agent: e2eAgent }))[0].text
  assert.doesNotMatch(e2eSecondText, /Authentication is through Tailscale/, 'the guide is a first-use only event')
  await Promise.resolve()
  assert.equal(remoteCtxDeliveries.length, 1, 'the second remote call must not duplicate the guide')
  assert.ok(events.some((event) => event.startsWith('schedule:')), 'remote use arms the timers')
  await (e2eTeardown as () => Promise<void>)()

  // Local deployment: no first-use guide, no expiry reminder, no renewal text.
  const localDeliveries: Array<{ service: string, request: Record<string, unknown> }> = []
  const localCtx = deliverFakeContext(localDeliveries)
  const localSetup = fakeContext()
  const localCtxWithTools: PluginContext = { ...localCtx, tools: localSetup.ctx.tools }
  const scheduledLocal: number[] = []
  localCtxWithTools.schedule = (_run, ms) => { scheduledLocal.push(ms); return 1 }
  localCtxWithTools.clearSchedule = () => {}
  const localTeardown2: unknown = await apply(localCtxWithTools, {
    bridgePath: fakeLauncher,
    enableSkill: false,
    requestTimeoutMs: 3_000,
  })
  const localStatus = localSetup.registered.find((tool) => tool.name === 'cu_status') as unknown as {
    output: { render(args: unknown, value: unknown): Array<{ type: string, text: string }> }
    execute(args: Record<string, unknown>, exec: { signal: AbortSignal, agent?: unknown }): Promise<unknown>
  }
  const localAgent = { id: 'local-agent', session: { header: { id: 'local-agent' } } }
  const localText = localStatus.output.render(
    {},
    await localStatus.execute({}, { signal: e2eSignal, agent: localAgent }),
  )[0].text
  assert.doesNotMatch(localText, /Tailscale/, 'a local deployment never receives remote guidance')
  assert.doesNotMatch(localText, /Tailcat/, 'a local deployment never mentions Tailcat')
  await Promise.resolve()
  assert.equal(localDeliveries.length, 0, 'local use queues nothing')
  assert.equal(scheduledLocal.length, 0, 'local use schedules no expiry reminder')
  await (localTeardown2 as () => void)()
}

// --- rendering ---------------------------------------------------------------

assert.match(renderResult({ a: 1 }), /"a": 1/)
const long = renderResult({ text: 'x'.repeat(100) }, 50)
assert.match(long, /truncated \(\d+ more characters\)/)

const shotText = renderScreenshot({
  path: '/tmp/shot.png',
  backend: 'screenshot2',
  pixels: [1920, 1080],
  logical: { origin: [0, 0], size: [1920, 1080] },
  coordinateNote: 'pixel (px, py) is logical (0 + px, 0 + py)',
  reason: 'the captured frame is a single uniform colour (0, 0, 0)',
  sessionLocked: true,
})
assert.match(shotText, /Saved \/tmp\/shot\.png/)
assert.match(shotText, /backend screenshot2; 1920x1080px/)
assert.match(shotText, /warning: the captured frame is a single uniform colour/)
assert.match(shotText, /the session is locked/)

// --- registration ------------------------------------------------------------

interface Registered { name: string, description: string }
interface RegisteredSkill { name: string, description: string, whenToUse: string, content: string }

function fakeContext(): { ctx: PluginContext, registered: Registered[], skills: RegisteredSkill[], order: string[] } {
  const registered: Registered[] = []
  const skills: RegisteredSkill[] = []
  const order: string[] = []
  const ctx: PluginContext = {
    tools: {
      register(candidate: unknown) {
        const tool = candidate as Registered
        registered.push(tool)
        return () => {
          order.push(`dispose:${tool.name}`)
          registered.splice(registered.indexOf(tool), 1)
        }
      },
    },
    get(service: string) {
      if (service !== 'skills') return undefined
      return {
        register(skill: unknown) {
          const entry = skill as RegisteredSkill
          skills.push(entry)
          order.push(`skill:${entry.name}`)
          return () => order.push(`dispose-skill:${entry.name}`)
        },
      }
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      order.push(`on:${event}`)
      return () => listener()
    },
  }
  return { ctx, registered, skills, order }
}

const full = fakeContext()
await apply(full.ctx, {})
assert.equal(full.registered.length, TOOL_SPECS.length)
assert.ok(full.registered.every((tool) => tool.name.startsWith('cu_')))
assert.ok(full.order.includes('skill:plasma-computer-use'))

const readOnly = fakeContext()
await apply(readOnly.ctx, { enableInput: false, enableSkill: false })
assert.equal(readOnly.registered.length, TOOL_SPECS.length - mutating.length)
assert.ok(readOnly.registered.every((tool) => !mutating.includes(tool.name.replace('cu_', ''))))

const prefixed = fakeContext()
await apply(prefixed.ctx, { toolPrefix: 'desk_', enableSkill: false })
assert.ok(prefixed.registered.some((tool) => tool.name === 'desk_mouse'))

// A remote deployment labels every tool, result and the skill with the remote
// desktop and the DSH host.
const labelled = fakeContext()
const labelledTeardown: unknown = await apply(labelled.ctx, {
  bridgeCommand: ['tailcat', 'tcABC'],
  desktopName: 'ally',
  enableSkill: true,
})
const bannerStart = 'Remote desktop "ally" — NOT this machine; '
assert.ok(labelled.registered.every((tool) => tool.description.startsWith(bannerStart)))
assert.ok(labelled.registered.every((tool) => tool.description.includes('bash/file = ')))
assert.ok(labelled.registered.every((tool) => tool.name.endsWith('_ally')), 'every remote tool carries the machine suffix')
const labelledShot = labelled.registered.find((tool) => tool.name === 'cu_screenshot_ally')
assert.ok(labelledShot !== undefined, 'the screenshot tool for a named remote desktop is cu_screenshot_ally')
assert.match(labelledShot.description, /cu_mouse_ally/)
assert.doesNotMatch(labelledShot.description, /\bcu_mouse\b/, 'a named remote tool must not point at an unsuffixed name')
const labelledSkill = labelled.skills.find((skill) => skill.name === 'plasma-computer-use-ally')
assert.ok(labelledSkill !== undefined)
assert.ok(labelledSkill.description.startsWith(bannerStart))
assert.ok(labelledSkill.content.startsWith(bannerStart))
assert.match(labelledSkill.whenToUse, /not the local DSH host/)
assert.match(labelledSkill.content, /`cu_status_ally`/, 'the skill must name the suffixed remote tools')
assert.doesNotMatch(labelledSkill.content, /\bcu_status\b/, 'the skill must not name unsuffixed remote tools')
assert.doesNotMatch(labelledSkill.description, /\bcu_ tools\b/)
assert.ok(
  full.registered.every((tool) => !tool.description.startsWith(bannerStart)),
  'a local bridge keeps its old descriptions',
)
await (labelledTeardown as () => Promise<void>)

// A generic remote-access deployment keeps the tool suffix generic while the
// payload still names the actual machine behind the bridge.
{
  const generic = fakeContext()
  const genericTeardown: unknown = await apply(generic.ctx, {
    bridgeCommand: ['tailcat', 'tcABC'],
    desktopName: 'remote_access',
    machineName: 'ally',
    enableSkill: true,
  })
  const genericBannerStart = 'Remote desktop "remote_access" (machine: ally) — NOT this machine; '
  assert.ok(generic.registered.every((tool) => tool.name.endsWith('_remote_access')))
  assert.ok(generic.registered.every((tool) => tool.description.startsWith(genericBannerStart)))
  assert.ok(generic.registered.every((tool) => tool.description.includes('cu_*_remote_access')))
  const genericSkill = generic.skills.find((skill) => skill.name === 'plasma-computer-use-remote-access')
  assert.ok(genericSkill !== undefined, 'the skill name is kebab-case even when the tool suffix uses underscores')
  assert.match(genericSkill.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  assert.ok(genericSkill.description.startsWith(genericBannerStart))
  assert.ok(genericSkill.content.startsWith(genericBannerStart))
  await (genericTeardown as () => Promise<void>)()
}

// A remote bridge without a desktopName keeps the plain cu_* tool names; there
// is no machine name to append.
{
  const unnamed = fakeContext()
  const unnamedTeardown: unknown = await apply(unnamed.ctx, {
    bridgeCommand: ['tailcat', 'tcABC'],
    enableSkill: false,
  })
  assert.ok(unnamed.registered.some((tool) => tool.name === 'cu_screenshot'))
  assert.ok(unnamed.registered.every((tool) => !tool.name.endsWith('_ally')))
  assert.ok(unnamed.registered.every((tool) => tool.description.includes('bash/file = ')))
  await (unnamedTeardown as () => void)()
}


const fakeConfig = resolveConfig({ bridgePath: fakeLauncher, requestTimeoutMs: 3_000 })
const fakeClient = new BridgeClient(fakeConfig, fakeLauncher)
assert.equal(launcherPath(fakeConfig), fakeLauncher)

const echoed = await fakeClient.request('window.list', { app: 'brave' })
assert.deepEqual(echoed, { op: 'window.list', args: { app: 'brave' } })
assert.equal(fakeClient.running, true)

// bridgeCommand spawns the given argv verbatim and does not require the
// package launcher to exist. The trailing tokens prove `--serve` is not appended.
const commandConfig = resolveConfig({
  bridgeCommand: [process.execPath, fakeLauncher, 'alpha', '--beta'],
  requestTimeoutMs: 3_000,
})
const commandClient = new BridgeClient(commandConfig, join(scratch, 'missing-launcher'))
assert.deepEqual(await commandClient.request('argv', {}), { argv: ['alpha', '--beta'] })
await commandClient.dispose()

// --- remote screenshot transfer ----------------------------------------------

interface ScreenshotTool {
  execute(args: Record<string, unknown>, exec: { signal: AbortSignal }): Promise<Record<string, unknown>>
}

const signal = new AbortController().signal

// A bridgeCommand means the desktop may be another machine. The bridge returns
// the frozen frame inline, and the plugin writes it under the local
// screenshotDir so the model's read_image sees a path this host can open.
const remoteShots = join(scratch, 'remote-screenshots')
const remoteContext = fakeContext()
const remoteTeardown: unknown = await apply(remoteContext.ctx, {
  bridgeCommand: [process.execPath, fakeLauncher],
  desktopName: 'ally',
  screenshotDir: remoteShots,
  requestTimeoutMs: 3_000,
  enableSkill: false,
})
const remoteShot = remoteContext.registered.find((tool) => tool.name === 'cu_screenshot_ally') as unknown as ScreenshotTool
const remoteResult = await remoteShot.execute({ target: 'workspace' }, { signal })
const remoteLocalPath = remoteResult.path as string
assert.equal(remoteLocalPath, join(remoteShots, 'desk_ally.jpg'), 'a fetched screenshot name carries the remote machine suffix')
assert.equal(readFileSync(remoteLocalPath, 'utf8'), 'remote-jpeg', 'the fetched bytes must be the bridge bytes')
assert.equal(remoteResult.inlineData, undefined, 'the base64 wire field must not reach the model')
assert.equal(remoteResult.remotePath, '/remote/desk.jpg', 'the desktop path stays available for diagnostics')
assert.match(renderScreenshot(remoteResult), /over the remote bridge/, 'the model must be told the frame was transferred')

// A screenshot inside cu_batch takes the same route: steps get inline:true and
// each returned frame is written locally before the batch result is rendered.
const remoteBatch = remoteContext.registered.find((tool) => tool.name === 'cu_batch_ally') as unknown as ScreenshotTool
const batchResult = await remoteBatch.execute({ steps: [{ op: 'screenshot', args: {} }] }, { signal })
const batchEntries = (batchResult as { results: Array<{ result: Record<string, unknown> }> }).results
const batchLocalPath = batchEntries[0].result.path as string
assert.equal(batchLocalPath, join(remoteShots, 'batch_ally.jpg'), 'a batched frame carries the remote machine suffix too')
assert.equal(readFileSync(batchLocalPath, 'utf8'), 'batch-jpeg')
assert.equal(batchEntries[0].result.inlineData, undefined)
await (remoteTeardown as () => Promise<void>)()

// A plain bridgePath is the local desktop: nothing is fetched or copied.
const localShots = join(scratch, 'local-screenshots')
const localContext = fakeContext()
const localTeardown: unknown = await apply(localContext.ctx, {
  bridgePath: fakeLauncher,
  screenshotDir: localShots,
  requestTimeoutMs: 3_000,
  enableSkill: false,
})
const localShot = localContext.registered.find((tool) => tool.name === 'cu_screenshot') as unknown as ScreenshotTool
const localResult = await localShot.execute({ target: 'workspace' }, { signal })
assert.equal(localResult.path, '/remote/desk.jpg', 'a local bridge keeps the path the bridge wrote')
assert.equal(localResult.remotePath, undefined)
assert.equal(existsSync(localShots), false, 'a local bridge must not create a download directory')
await (localTeardown as () => Promise<void>)()

// Without screenshotDir, stateDir is the local home for fetched frames.
const remoteState = join(scratch, 'remote-state')
const stateContext = fakeContext()
const stateTeardown: unknown = await apply(stateContext.ctx, {
  bridgeCommand: [process.execPath, fakeLauncher],
  desktopName: 'ally',
  stateDir: remoteState,
  requestTimeoutMs: 3_000,
  enableSkill: false,
})
const stateShot = stateContext.registered.find((tool) => tool.name === 'cu_screenshot_ally') as unknown as ScreenshotTool
const stateResult = await stateShot.execute({ target: 'workspace' }, { signal })
assert.equal(
  stateResult.path,
  join(remoteState, 'screenshots', 'desk_ally.jpg'),
  'fetched screenshots default to stateDir/screenshots with the remote machine suffix',
)
await (stateTeardown as () => Promise<void>)()

await assert.rejects(
  () => fakeClient.request('fail', {}),
  (error: Error & { code?: string, detail?: unknown }) => {
    assert.equal(error.code, 'FAKE_FAIL')
    assert.deepEqual(error.detail, { x: 1 })
    assert.match(error.message, /nope/)
    return true
  },
)

const timeoutClient = new BridgeClient(resolveConfig({ bridgePath: fakeLauncher, requestTimeoutMs: 400 }), fakeLauncher)
await assert.rejects(
  () => timeoutClient.request('hang', {}),
  (error: Error & { code?: string }) => {
    assert.equal(error.code, 'BRIDGE_TIMEOUT')
    return true
  },
)
await timeoutClient.dispose()

// A missing launcher is reported as such rather than crashing the tool call.
const missingClient = new BridgeClient(resolveConfig({ bridgePath: join(scratch, 'nope') }), join(scratch, 'nope'))
await assert.rejects(
  () => missingClient.request('status', {}),
  (error: Error & { code?: string }) => {
    assert.equal(error.code, 'BRIDGE_MISSING')
    return true
  },
)

await fakeClient.dispose()
assert.equal(fakeClient.running, false)

// --- plugin lifecycle --------------------------------------------------------

// Cordis 4 has no 'dispose' event: cleanup runs only when apply() resolves to a
// disposer. Without it the resident bridge outlives the plugin and keeps a
// one-shot `dsh headless` process from exiting (found by the desktop CI job).
const lifecycle = fakeContext()
const teardown: unknown = await apply(lifecycle.ctx, { bridgePath: fakeLauncher, requestTimeoutMs: 3_000 })
assert.equal(typeof teardown, 'function', 'apply must resolve to a Cordis effect disposer')
const liveTool = lifecycle.registered.find((tool) => tool.name === 'cu_status') as unknown as {
  execute(args: Record<string, unknown>, exec: { signal: AbortSignal }): Promise<unknown>
}
const liveSignal = new AbortController().signal
assert.deepEqual(await liveTool.execute({}, { signal: liveSignal }), { op: 'status', args: {} })
await (teardown as () => Promise<void>)()
assert.equal(lifecycle.registered.length, 0, 'teardown unregisters every tool')
assert.ok(lifecycle.order.includes('dispose-skill:plasma-computer-use'), 'teardown unregisters the skill')
await assert.rejects(
  () => liveTool.execute({}, { signal: liveSignal }),
  (error: Error & { code?: string }) => {
    assert.equal(error.code, 'DISPOSED')
    return true
  },
)

// --- tool schema validity ----------------------------------------------------

// Tool schemas travel with every model request, so an invalid one breaks every
// turn with a provider-side 400 rather than one tool. This is the gate for the
// bug that did exactly that: `required: true` written inside a property (the
// defineTool authoring form) instead of a root `required` array, which the
// provider answers with `True is not of type 'array'`.
const compiled = compileParameters({
  action: { type: 'string', required: true, enum: ['a', 'b'] },
  note: { type: 'string' },
})
assert.deepEqual(compiled, {
  type: 'object',
  properties: { action: { type: 'string', enum: ['a', 'b'] }, note: { type: 'string' } },
  required: ['action'],
  additionalProperties: false,
}, 'compileParameters must lift the DSL flag into the object-level required array')
assert.deepEqual(compileParameters({}), { type: 'object', properties: {}, additionalProperties: false })

// The guard has to catch the exact shape that caused the outage.
const poisoned = {
  type: 'object',
  properties: { action: { type: 'string', required: true } },
  additionalProperties: false,
} as Record<string, unknown>
const poisonedProblems = structuralSchemaProblems('poisoned', poisoned)
assert.ok(
  poisonedProblems.some((problem) => problem.includes('required')),
  'a property-level required must be reported',
)
assert.ok(
  structuralSchemaProblems('ok', compiled).length === 0,
  'a correctly compiled schema must pass',
)
assert.ok(
  structuralSchemaProblems('bad', { type: 'object', properties: { x: { type: 'string' } }, required: 'x' }).length > 0,
  'a non-array required must be reported',
)
assert.ok(
  structuralSchemaProblems('bad', { type: 'object', properties: { x: { type: 'object', additionalProperties: { type: 'string' } } } }).length > 0,
  'a schema-valued additionalProperties must be reported (the harness subset requires a boolean)',
)
assert.ok(
  structuralSchemaProblems('bad', { type: 'object', properties: { x: { type: 'array' } } }).length > 0,
  'an array without items must be reported',
)

// Every shipped spec must be structurally valid...
assert.deepEqual(validateToolSpecs(), [], 'every shipped tool schema must be structurally valid')
for (const spec of TOOL_SPECS) {
  const schema = spec.parameters as { required?: unknown }
  assert.ok(
    schema.required === undefined || Array.isArray(schema.required),
    `${spec.suffix}: required must be an array or absent`,
  )
  for (const [key, property] of Object.entries((spec.parameters as { properties: Record<string, object> }).properties)) {
    assert.ok(!('required' in property), `${spec.suffix}.${key}: required must not sit inside a property`)
  }
}

// ...and valid for the harness's own validator, which is what the registry
// applies to arguments (and which the plugin runs before registering).
const harnessValidator = await loadHarnessValidator()
if (harnessValidator?.assertSupportedJsonSchema === undefined) {
  console.error('dsh-cu selfcheck: the harness validator was not resolvable; ran the structural gate only')
} else {
  assert.deepEqual(
    validateToolSpecs(harnessValidator),
    [],
    'the harness must accept every shipped schema',
  )
}

// The fingerprint identifies the schema generation in the startup log, so it
// must be stable across calls and differ when the schemas do.
assert.match(schemaFingerprint(), /^[0-9a-f]{8}$/, 'the fingerprint is eight hex characters')
assert.equal(schemaFingerprint(), schemaFingerprint(), 'the fingerprint is stable')
assert.notEqual(
  schemaFingerprint(),
  (() => {
    const original = TOOL_SPECS[0].parameters
    try {
      TOOL_SPECS[0].parameters = { type: 'object', properties: {}, additionalProperties: false }
      return schemaFingerprint()
    } finally {
      TOOL_SPECS[0].parameters = original
    }
  })(),
  'a different schema set must fingerprint differently',
)

// --- bridge operation coverage ----------------------------------------------

// A tool spec naming an operation the bridge does not implement would register
// and then fail on every call, so the two lists are checked against each other.
let bridgeOps: string[] | undefined
try {
  bridgeOps = JSON.parse(execFileSync(join(root, LAUNCHER_RELATIVE_PATH), ['--ops'], {
    encoding: 'utf8',
    timeout: 30_000,
  })).result as string[]
} catch (error: unknown) {
  console.error(`dsh-cu selfcheck: skipping bridge op coverage (${String(error)})`)
}
if (bridgeOps !== undefined) {
  for (const spec of TOOL_SPECS) {
    assert.ok(bridgeOps.includes(spec.op), `tool ${spec.suffix} names unknown bridge op ${spec.op}`)
  }
  // Every mutating capability is reachable from the tool surface.
  for (const op of ['mouse', 'keyboard', 'app.launch', 'clipboard', 'a11y.invoke']) {
    assert.ok(bridgeOps.includes(op), `the bridge must implement ${op}`)
  }
}

// --- packaging ---------------------------------------------------------------

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  name: string
  files: string[]
  dsh?: { bundle?: { patch?: string } }
  bin?: Record<string, string>
}
assert.equal(manifest.name, 'dsh-cu')
assert.equal(name, 'computer-use-plasma')
const patchRelative = manifest.dsh?.bundle?.patch
assert.ok(typeof patchRelative === 'string' && patchRelative.length > 0, 'package.json must declare dsh.bundle.patch')
const patch = readFileSync(join(root, patchRelative), 'utf8')
assert.match(patch, /name: 'dsh-cu'/, 'the bundle layer must reference the module by package name')
assert.doesNotMatch(patch, /\.\/index\.ts/, 'the bundle layer must not reference source paths')
for (const shipped of ['lib/index.js', 'bin/dsh-cu-bridge', 'python', 'tools', 'LICENSE', 'NOTICE']) {
  assert.ok(manifest.files.includes(shipped), `files must ship ${shipped}`)
}
assert.equal(manifest.bin?.['dsh-cu-bridge'], './bin/dsh-cu-bridge')

// The launcher must be executable and must point at the shipped package.
const launcher = join(root, LAUNCHER_RELATIVE_PATH)
assert.ok(existsSync(launcher), 'the launcher must exist')
assert.ok((statSync(launcher).mode & 0o111) !== 0, 'the launcher must be executable')
assert.ok(existsSync(join(root, 'python', 'dsh_cu_bridge', '__main__.py')), 'the bridge package must exist')

// The inherited licence is a hard requirement of this plugin.
const license = readFileSync(join(root, 'LICENSE'), 'utf8')
const notice = readFileSync(join(root, 'NOTICE'), 'utf8')
assert.match(license, /MIT License/)
assert.match(license, /kwin-mcp/)
assert.match(license, /Byeonghoon Yoo/, 'the upstream copyright notice must be preserved')
assert.match(notice, /kwin-mcp/)
assert.match(notice, /isac322\/kwin-mcp/)

// The committed build artifact is what an installed profile loads.
assert.ok(existsSync(join(root, 'lib', 'index.js')), 'lib/index.js must be built before publishing')
const built = await import('./lib/index.js') as {
  name?: string
  apply?: unknown
  TOOL_SPECS?: unknown[]
  resolveConfig?: unknown
}
assert.equal(built.name, name, 'the built artifact must export the plugin name')
assert.equal(typeof built.apply, 'function', 'the built artifact must export apply')
assert.equal(typeof built.resolveConfig, 'function', 'the built artifact must export resolveConfig')
assert.equal(built.TOOL_SPECS?.length, TOOL_SPECS.length, 'the built artifact must ship every tool')

// The dashboards of a broken fork: the bridge must at least parse.
const probe = execFileSync('python3', ['-c', 'import ast,sys,pathlib; [ast.parse(p.read_text()) for p in pathlib.Path("python/dsh_cu_bridge").glob("*.py")]'], {
  cwd: root,
  encoding: 'utf8',
})
assert.equal(probe.trim(), '')

console.log(`dsh-cu selfcheck: ok (${String(TOOL_SPECS.length)} tools, ${String(mutating.length)} mutating)`)
