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
  findPackageRoot,
  launcherPath,
  LAUNCHER_RELATIVE_PATH,
  name,
  renderResult,
  renderScreenshot,
  resolveConfig,
  loadHarnessValidator,
  structuralSchemaProblems,
  TOOL_SPECS,
  schemaFingerprint,
  validateToolSpecs,
  type PluginContext,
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

function fakeContext(): { ctx: PluginContext, registered: Registered[], order: string[] } {
  const registered: Registered[] = []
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
          const entry = skill as { name: string }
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
  return { ctx, registered, order }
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
  screenshotDir: remoteShots,
  requestTimeoutMs: 3_000,
  enableSkill: false,
})
const remoteShot = remoteContext.registered.find((tool) => tool.name === 'cu_screenshot') as unknown as ScreenshotTool
const remoteResult = await remoteShot.execute({ target: 'workspace' }, { signal })
const remoteLocalPath = remoteResult.path as string
assert.ok(remoteLocalPath.startsWith(remoteShots), 'the fetched frame must land under the local screenshotDir')
assert.equal(readFileSync(remoteLocalPath, 'utf8'), 'remote-jpeg', 'the fetched bytes must be the bridge bytes')
assert.equal(remoteResult.inlineData, undefined, 'the base64 wire field must not reach the model')
assert.equal(remoteResult.remotePath, '/remote/desk.jpg', 'the desktop path stays available for diagnostics')
assert.match(renderScreenshot(remoteResult), /over the remote bridge/, 'the model must be told the frame was transferred')

// A screenshot inside cu_batch takes the same route: steps get inline:true and
// each returned frame is written locally before the batch result is rendered.
const remoteBatch = remoteContext.registered.find((tool) => tool.name === 'cu_batch') as unknown as ScreenshotTool
const batchResult = await remoteBatch.execute({ steps: [{ op: 'screenshot', args: {} }] }, { signal })
const batchEntries = (batchResult as { results: Array<{ result: Record<string, unknown> }> }).results
const batchLocalPath = batchEntries[0].result.path as string
assert.ok(batchLocalPath.startsWith(remoteShots), 'a batched frame must also be saved locally')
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
  stateDir: remoteState,
  requestTimeoutMs: 3_000,
  enableSkill: false,
})
const stateShot = stateContext.registered.find((tool) => tool.name === 'cu_screenshot') as unknown as ScreenshotTool
const stateResult = await stateShot.execute({ target: 'workspace' }, { signal })
assert.ok(
  (stateResult.path as string).startsWith(join(remoteState, 'screenshots')),
  'fetched screenshots default to stateDir/screenshots',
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
