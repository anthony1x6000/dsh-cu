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
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "computer-use-plasma";
/** The tool registry is the one hard dependency; the bridge is loaded from config. */
export declare const inject: string[];
/** Default interpreter used to launch the bridge. */
export declare const DEFAULT_PYTHON = "python3";
/** Relative path of the bridge launcher inside this package. */
export declare const LAUNCHER_RELATIVE_PATH = "bin/dsh-cu-bridge";
/** Package specifier of the harness tools module, used only to validate schemas. */
export declare const TOOLS_SPECIFIER = "@deepseek-ai/dsh-tools";
/** Default prefix every registered tool name starts with. */
export declare const DEFAULT_TOOL_PREFIX = "cu_";
/** Default per-request budget for a bridge operation (ms). */
export declare const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
/** Default budget for `cu_launch`, which waits for a window to appear (ms). */
export declare const DEFAULT_LAUNCH_TIMEOUT_MS = 20000;
/** Default long-edge bound for screenshots; 0 keeps the capture at full size. */
export declare const DEFAULT_SCREENSHOT_MAX_EDGE = 0;
/** Default minutes before a remote-desktop agent is asked whether it still needs the desktop. */
export declare const DEFAULT_STILL_USING_MINUTES = 30;
/** Default Tailcat session lifetime (24 hours). */
export declare const DEFAULT_TAILCAT_SESSION_MAX_RUNTIME_SEC = 86400;
/** Default lead time before Tailcat expiry for the renewal reminder (1 hour). */
export declare const DEFAULT_TAILCAT_WARNING_LEAD_SEC = 3600;
/** How long a disposed bridge gets to exit on its own before it is killed (ms). */
export declare const DISPOSE_GRACE_MS = 2000;
/**
 * Plugin configuration. Every field is optional; the environment fills the gaps
 * (`DSH_CU_PYTHON`, `DSH_CU_SCRIPT_DIR`, `DSH_CU_STATE_DIR`,
 * `DSH_CU_SCREENSHOT_DIR`).
 */
export interface Config {
    /** Interpreter used to run the bridge. Default `python3`. */
    python?: string;
    /** Absolute path to the launcher, when it was moved out of this package. */
    bridgePath?: string;
    /**
     * Argv of an external bridge process, when the bridge does not run from this
     * package. The command must speak the bridge protocol on stdio (`--serve` for
     * the bundled launcher). The first element is the executable; the rest are
     * passed verbatim. A tailcat client that reaches
     * `tailcat serve exec -- dsh-cu-bridge --serve` is one example. Mutually
     * exclusive with `bridgePath`.
     */
    bridgeCommand?: string[];
    /**
     * Directory KWin can read for the temporary scripts window control needs.
     * Set this when the harness runs with a private `/tmp` (a sandbox), because
     * KWin is a different process and cannot see a private mount.
     */
    scriptDir?: string;
    /** Directory for bridge logs and the default screenshot location. */
    stateDir?: string;
    /**
     * Directory screenshots are written to. A local bridge writes there; with a
     * `bridgeCommand` the fetched remote frame is saved there on the DSH host.
     */
    screenshotDir?: string;
    /** Per-request budget in milliseconds. Default 60000. */
    requestTimeoutMs?: number;
    /** Budget for launching an app and waiting for its window. Default 20000. */
    launchTimeoutMs?: number;
    /**
     * Prefix for every tool name. Default `cu_`. A remote desktop with a
     * `desktopName` appends `_<desktopName>` to every tool name.
     */
    toolPrefix?: string;
    /**
     * Register the input, launch, and clipboard tools. Default true. Set false to
     * expose an observation-only surface (windows, screenshots, accessibility).
     */
    enableInput?: boolean;
    /** Register the bundled skill that explains the observe/act/verify loop. Default true. */
    enableSkill?: boolean;
    /**
     * Name of the remote desktop. Appended to every remote tool name and every
     * fetched screenshot filename (`cu_screenshot_ally`, `shot_ally.jpg`) and
     * shown in tool descriptions, results and the idle check-in. Must match
     * `[A-Za-z0-9_-]+`. Ignored for a local bridge.
     */
    desktopName?: string;
    /**
     * Actual machine behind the remote bridge, such as `ally`. Shown in the
     * remote banner and status payload while `desktopName` stays generic.
     * Must match `[A-Za-z0-9_-]+`. Ignored for a local bridge.
     */
    machineName?: string;
    /**
     * Minutes after the last remote computer-use call before the agent is asked
     * whether it still needs the remote desktop. Default 30; 0 disables. Only a
     * `bridgeCommand` (remote) deployment arms the timer.
     */
    stillUsingMinutes?: number;
    /**
     * Lifetime of the remote Tailcat session in seconds. Default 86400 (24 hours).
     * Around one hour before this lifetime ends, agents that used the remote
     * desktop are asked whether to renew. Ignored for a local bridge.
     */
    tailcatSessionMaxRuntimeSec?: number;
    /**
     * Seconds before the Tailcat lifetime ends when the renewal reminder fires.
     * Default 3600 (one hour). 0 fires at expiry. Ignored for a local bridge.
     */
    tailcatWarningLeadSec?: number;
    /** Extra environment variables for the bridge, merged last. */
    env?: Record<string, string>;
}
/** The subset of the Cordis context this plugin uses. */
export interface PluginContext {
    tools: {
        register(definition: unknown): () => void;
        /** Optional registry lookup, used to detect a mounted `rw_tailcat` tool. */
        get?(name: string): unknown;
    };
    get?(service: string): unknown;
    /** Injectable one-shot scheduler; defaults to ref'd `setTimeout`. */
    schedule?(callback: () => void, ms: number): unknown;
    /** Cancel a handle returned by `schedule`. */
    clearSchedule?(handle: unknown): void;
    logger?: {
        info(message: string, ...rest: unknown[]): void;
        warn(message: string, ...rest: unknown[]): void;
        error(message: string, ...rest: unknown[]): void;
    };
    on?(event: string, listener: (...args: unknown[]) => void): () => void;
}
/** Resolved configuration, with every default applied and every type checked. */
export interface ResolvedConfig {
    python: string;
    bridgePath: string | undefined;
    bridgeCommand: string[] | undefined;
    scriptDir: string | undefined;
    stateDir: string | undefined;
    screenshotDir: string | undefined;
    requestTimeoutMs: number;
    launchTimeoutMs: number;
    toolPrefix: string;
    enableInput: boolean;
    enableSkill: boolean;
    desktopName: string | undefined;
    machineName: string | undefined;
    stillUsingMinutes: number;
    tailcatSessionMaxRuntimeSec: number;
    tailcatWarningLeadSec: number;
    env: Record<string, string>;
}
/** How a screenshot result from an external bridge is made readable locally. */
export interface ScreenshotTransfer {
    /** Fetch the frame over the bridge instead of trusting the returned path. */
    fetch: boolean;
    /** Local directory fetched frames are written to. */
    directory: string;
}
/** A transport- or operation-level failure, carrying the bridge's own code. */
export declare class BridgeError extends Error {
    /** Machine-routable code from the bridge (`NO_SUCH_WINDOW`, `EIS_UNAVAILABLE`, ...). */
    readonly code: string;
    /** Optional structured detail from the bridge. */
    readonly detail: unknown;
    /**
     * @param message - human-readable failure.
     * @param code - machine-routable code.
     * @param detail - optional structured detail.
     */
    constructor(message: string, code?: string, detail?: unknown);
}
/**
 * Apply defaults and validate one plugin config object.
 * @param config - raw plugin config, possibly empty.
 * @returns the resolved configuration.
 */
export declare function resolveConfig(config?: Config): ResolvedConfig;
/** Identity of the desktop behind a remote bridge. */
export interface RemoteDesktop {
    /** Hostname of the DSH host; bash and file tools act there. */
    host: string;
    /** Configured remote desktop name, such as `remote_access`. */
    name?: string;
    /** Actual machine behind the bridge, such as `ally`. */
    machineName?: string;
}
/**
 * Resolve the remote desktop identity from a configuration.
 * @param config - resolved plugin configuration.
 * @param localHost - hostname of the DSH host.
 * @returns undefined for a local bridge.
 */
export declare function remoteDesktopInfo(config: ResolvedConfig, localHost: string): RemoteDesktop | undefined;
/**
 * The suffix appended to remote tool names and fetched screenshot filenames.
 * @param desktop - remote desktop identity.
 * @returns `_<name>`, or an empty string when the remote desktop has no name.
 */
export declare function remoteDesktopSuffix(desktop: RemoteDesktop | undefined): string;
/**
 * The kebab-case suffix appended to the remote skill name. Tool names may use
 * underscores, but the skill registry requires lowercase kebab-case.
 * @param desktop - remote desktop identity.
 * @returns `-<kebab-name>`, or an empty string when the remote desktop has no name.
 */
export declare function remoteDesktopSkillSuffix(desktop: RemoteDesktop | undefined): string;
/**
 * Short identity line carried by every remote tool description and result.
 * @param desktop - remote desktop identity.
 * @param prefix - tool-name prefix.
 * @returns the banner text.
 */
export declare function remoteDesktopBanner(desktop: RemoteDesktop, prefix?: string): string;
/**
 * Rewrite the literal `cu_*` tool names in model-facing text to the names this
 * deployment actually registers, so a remote desktop with a suffix never tells
 * an agent to call a bare `cu_screenshot` that does not exist.
 * @param text - description, skill body, or parameter description.
 * @param desktop - remote desktop identity.
 * @param prefix - tool-name prefix.
 * @returns text with every known tool name replaced.
 */
export declare function rewriteToolNames(text: string, desktop: RemoteDesktop | undefined, prefix: string): string;
/** A session that receives the remote-desktop idle check-in. */
export interface ReminderTarget {
    id: string;
    header?: {
        id?: string;
        origin?: string;
        delegationDepth?: number;
    };
}
/** Timer hooks, injectable so tests use a fake clock. */
export interface ReminderTimers {
    set(callback: () => void, ms: number): unknown;
    clear(handle: unknown): void;
}
/** True for a session that belongs to a subagent. */
export declare function isSubagentHeader(header: ReminderTarget['header']): boolean;
/**
 * Extract the session identity that made a tool call.
 * @param agent - the harness Agent passed to tool execution.
 * @returns the session id and the header fields that choose the delivery route.
 */
export declare function reminderTarget(agent: unknown): ReminderTarget | undefined;
/**
 * Build a user message shaped like the harness's `createUserMessage`, using
 * the `llm` service factory when it is mounted and falling back to a plain
 * identified message otherwise. Session restore requires a non-empty `id`.
 * @param ctx - plugin context that may expose `llm`.
 * @param text - message text.
 * @param kind - source kind.
 * @returns the message object.
 */
export declare function createUserMessageLike(ctx: PluginContext, text: string, kind?: string): {
    id: string;
    role: 'user';
    content: Array<{
        type: 'text';
        text: string;
    }>;
    source: {
        kind: string;
    };
};
/**
 * Tracks which agent threads have already received the remote first-use guide.
 * One guide per thread, even when the first call fails or delivery is missing.
 */
export declare class RemoteFirstUseTracker {
    private readonly seen;
    private readonly anonymous;
    private nextAnonymous;
    private keyFor;
    /** Consume the first use of a key: true only the first time. */
    firstUse(key: string): boolean;
    /** True the first time this agent calls a remote tool, false after that. */
    consume(agent: unknown): boolean;
    /**
     * Consume first use for the agent and deliver the guide. Returns true only
     * when this call was the first for the thread and a route accepted it.
     */
    announceFirstUse(ctx: PluginContext, agent: unknown, message: string): Promise<boolean>;
}
/**
 * True when the deployment can renew Tailcat through the remote plugin: its
 * `dshRemote` service is mounted or `rw_tailcat` is a registered tool.
 * @param ctx - plugin context.
 * @returns whether `rw_tailcat(action="renew", ...)` is available.
 */
export declare function hasTailcatRenewal(ctx: PluginContext): boolean;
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
export declare function remoteFirstUseGuidance(desktop: RemoteDesktop, prefix?: string, maxRuntimeSec?: number): string;
/**
 * Text of the renewal reminder delivered around one hour before a remote
 * Tailcat session expires.
 * @param options - desktop label, lead time, and whether rw_tailcat is available.
 * @returns the reminder text.
 */
export declare function tailcatRenewalMessage(options: {
    desktopLabel: string;
    warningLeadSec?: number;
    canRenew?: boolean;
}): string;
/** Options for {@link RemoteTailcatExpiryReminder}. */
export interface RemoteTailcatExpiryReminderOptions {
    maxRuntimeSec: number;
    warningLeadSec: number;
    desktopLabel: string;
    deliver: (target: ReminderTarget, message: string) => Promise<void> | void;
    schedule?: (callback: () => void, ms: number) => unknown;
    clearSchedule?: (handle: unknown) => void;
    canRenew?: boolean | (() => boolean);
    onError?: (error: unknown) => void;
}
/**
 * One-shot Tailcat expiry reminder for the remote desktop session. Armed by the
 * first remote use; when it fires (warningLeadSec before maxRuntimeSec) every
 * agent that used the remote desktop is asked whether to renew.
 */
export declare class RemoteTailcatExpiryReminder {
    private readonly delayMs;
    private readonly warningLeadSec;
    private readonly desktopLabel;
    private readonly deliver;
    private readonly schedule;
    private readonly clearSchedule;
    private readonly canRenew;
    private readonly onError;
    private readonly holders;
    private handle;
    private token;
    private fired;
    private disposed;
    constructor(options: RemoteTailcatExpiryReminderOptions);
    /** Register an agent that used the remote desktop; arms the timer once. */
    use(agent: unknown): void;
    private fire;
    private safeCanRenew;
    /** Cancel the pending reminder and forget the holders. */
    dispose(): void;
}
/**
 * Build the Tailcat expiry reminder for a remote bridge and its context hooks.
 * @param ctx - plugin context (clock, scheduler, delivery services).
 * @param config - resolved configuration.
 * @param desktop - derived remote identity.
 * @returns the reminder, or undefined for a local bridge.
 */
export declare function createTailcatExpiryReminder(ctx: PluginContext, config: ResolvedConfig, desktop: RemoteDesktop | undefined): RemoteTailcatExpiryReminder | undefined;
/**
 * Queue a text prompt into the session that used the remote desktop.
 * @param ctx - plugin context with `sessionController` or `subagents`.
 * @param target - session identity.
 * @param message - prompt text.
 */
export declare function deliverReminder(ctx: PluginContext, target: ReminderTarget, message: string): Promise<void>;
/** Options for a remote-desktop idle check-in. */
export interface RemoteUseReminderOptions {
    delayMs: number;
    deliver: (target: ReminderTarget, message: string) => Promise<void> | void;
    timers?: ReminderTimers;
    desktopLabel?: string;
    toolsLabel?: string;
    onError?: (error: unknown) => void;
}
/**
 * Per-agent one-shot timer armed by remote computer use. A fresh use resets
 * the timer; expiry asks that same agent whether it still needs the desktop.
 */
export declare class RemoteUseReminder {
    private readonly delayMs;
    private readonly deliver;
    private readonly timers;
    private readonly desktopLabel;
    private readonly toolsLabel;
    private readonly onError;
    private readonly pending;
    private disposed;
    constructor(options: RemoteUseReminderOptions);
    /** Arm, or re-arm, this agent's check-in. */
    arm(target: ReminderTarget | undefined): void;
    /** Cancel every pending check-in. */
    dispose(): void;
}
/**
 * Build the check-in for a remote bridge. Local bridges and `0` minutes never
 * get one.
 * @param ctx - plugin context for prompt delivery.
 * @param config - resolved configuration.
 * @param desktop - derived remote identity; computed when omitted.
 * @returns the reminder, or undefined when it does not apply.
 */
export declare function createRemoteUseReminder(ctx: PluginContext, config: ResolvedConfig, desktop?: RemoteDesktop | undefined): RemoteUseReminder | undefined;
/**
 * Walk up from a module URL until the `package.json` naming this package is
 * found, so the plugin works both from `lib/` and straight from `index.ts`.
 * @param startDir - directory of the running module.
 * @returns the package root, or the start directory when no marker is found.
 */
export declare function findPackageRoot(startDir: string): string;
/** Directory of the running module. */
export declare function moduleDir(): string;
/** This package's root directory, resolved from the running module. */
export declare function packageRoot(): string;
/**
 * Resolve the launcher path for this installation.
 * @param config - resolved configuration.
 * @returns the absolute launcher path.
 */
export declare function launcherPath(config: ResolvedConfig): string;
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
export declare function transferredScreenshotDir(config: ResolvedConfig): string;
/** One newline-delimited JSON-RPC client over a resident bridge process. */
export declare class BridgeClient {
    private readonly config;
    private readonly launcher;
    private child;
    private buffer;
    private nextId;
    private readonly pending;
    private disposed;
    /**
     * @param config - resolved plugin configuration.
     * @param launcher - absolute path of the bridge launcher.
     */
    constructor(config: ResolvedConfig, launcher: string);
    /** Whether the bridge process is currently running. */
    get running(): boolean;
    /** Environment for the bridge child: the session plus every configured override. */
    private childEnv;
    /** Start the bridge process when it is not already running. */
    private ensureChild;
    /** Handle one chunk of the response stream, framing on newlines. */
    private onData;
    /** Resolve or reject one response frame. */
    private onFrame;
    /** Reject every in-flight request when the child disappears. */
    private onExit;
    /** Reject every pending request with one error. */
    private failAll;
    /**
     * Run one operation on the bridge.
     * @param op - bridge operation name (`window.list`, `mouse`, ...).
     * @param args - operation arguments.
     * @param options - per-call signal and timeout budget.
     * @returns the operation result as parsed JSON.
     */
    request(op: string, args: Record<string, unknown>, options?: {
        signal?: AbortSignal;
        timeoutMs?: number;
    }): Promise<unknown>;
    /** True when the bridge answers a liveness probe. */
    probe(): Promise<boolean>;
    /** Ask the bridge to stop and close the child. */
    dispose(): Promise<void>;
}
/** One registered tool: its schema, its bridge operation, and its behaviour. */
interface ToolSpec {
    /** Tool name without the configured prefix. */
    suffix: string;
    /** Model-facing description. */
    description: string;
    /** Bridge operation name. */
    op: string;
    /** Raw JSON Schema for the arguments (the registry's own contract). */
    parameters: Record<string, unknown>;
    /** Cooperative timeout budget in milliseconds. */
    timeoutMs?: number;
    /** Whether the call is marked safe to overlap with sibling calls. */
    concurrencySafe: boolean;
    /** Whether the tool mutates the desktop (gated by `enableInput`). */
    mutating?: boolean;
    /** Fold model arguments into the bridge payload. Defaults to identity. */
    toPayload?(args: Record<string, unknown>): Record<string, unknown>;
}
/** One author-facing parameter: JSON Schema keywords plus the DSL's `required` flag. */
export type PropertySpec = Record<string, unknown> & {
    required?: true;
};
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
export declare function compileParameters(properties: Record<string, PropertySpec>): Record<string, unknown>;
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
export declare function structuralSchemaProblems(tool: string, schema: Record<string, unknown>): string[];
/** The harness's own schema validator, when it can be resolved. */
interface HarnessValidator {
    assertSupportedJsonSchema?(schema: unknown): void;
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
export declare function loadHarnessValidator(): Promise<HarnessValidator | undefined>;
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
export declare function validateToolSpecs(validator?: HarnessValidator): string[];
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
export declare function schemaFingerprint(): string;
/** Render one bridge result as digestible text, bounded so a tree cannot flood the context. */
export declare function renderResult(value: unknown, limit?: number): string;
/** Describe a screenshot result in one line, since the image itself is a file. */
export declare function renderScreenshot(value: unknown): string;
/** Tool specifications, in the order they are registered. */
export declare const TOOL_SPECS: readonly ToolSpec[];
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
export declare function buildDefinition(spec: ToolSpec, client: BridgeClient, prefix: string, launchTimeoutMs: number, transfer?: ScreenshotTransfer, hooks?: {
    onUse?: (agent: unknown) => void;
    onFirstUse?: (agent: unknown) => void;
    remoteDesktop?: RemoteDesktop;
}): unknown;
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
export declare function apply(ctx: PluginContext, config?: Config): Promise<() => Promise<void>>;
/** The skill body: terse loop for agents. */
export declare const SKILL_CONTENT = "# Plasma computer use\n\nDrive KDE Plasma 6 Wayland: windows, screenshots, pointer, keyboard, a11y, flatpak.\n\n## Loop\n\n1. `cu_status`: check KWin, input, screenshots, a11y, lock. Once at start; again after failure. Each capability fails alone.\n2. `cu_windows`: get window id + geometry.\n3. `cu_window` `action: \"activate\"`: focus. Input hits focused window only.\n4. Read text first. `cu_a11y_windows` says if app has tree. Read with `cu_a11y_find` (`query`, `app`, `states`) or `cu_a11y_tree` (`app`, `role`, `maxElements`). JSON gives names, roles, states, values, text. Element `text` cut at 200 chars. Long doc/editor: screenshot. Use `cu_screenshot` + `read_image` when no tree, visual content (canvas, game, page, map), or empty tree.\n5. Act: `cu_a11y_invoke` for named control; else `cu_mouse`/`cu_keyboard` at coords.\n6. Verify with same observation. Never assume click worked.\n\n## Wait\n\nWait inside tool. `cu_windows`/`cu_screenshot` take `waitFor` (substring of app id, caption, resource name) and `waitMs` (budget, default 15 s). Returns when window appears. `cu_launch` waits for its window.\n\nPoll only what no tool waits for. Bounded cheap poll, 1 s cycle. No long sleep.\n\n## Speed\n\n* `cu_batch`: look, hold key, sleep, click, screenshot in one call. Held key acts across model turns; batch releases on time.\n* Hold, not latch. `cu_keyboard` `hold` releases itself. `down` lease = `leaseMs` (default 1 s). Never rely on `up`.\n* Wait in tool, not loop.\n* Verify once: end batch with one screenshot.\n* Small images: JPEG default (4 ms vs 70 ms PNG). `format: \"png\"` only for exact pixels. `maxEdge` shrinks. Prefer `cu_a11y_invoke` over pixel hunt.\n* Remote frames: remote bridge fetches frame and returns local path; `read_image` works. Batch screenshots same.\n* ScreenShot2 needs auth (`tools/authorize-screenshot.sh`). `cu_status` shows backend. Spectacle ~560 ms/frame; ScreenShot2 ~25 ms.\n\n## Coords\n\nGlobal logical pixels: `cu_windows`, `cu_a11y_find`, `cu_mouse`. Screenshot maps to same space; result gives logical origin/size; downscale formula included. Elements with `unavailable` have no trustworthy rect. Do not click.\n\n## Flatpak\n\nInput + screenshots normal: KWin composites; compositor injection reaches sandbox. Identity + a11y differ:\n\n* `cu_windows` gives `flatpakAppId`.\n* Flatpak a11y tree comes via sandbox `xdg-dbus-proxy`; AT-SPI shows proxy pid. `cu_a11y_windows` gives `proxyPid` + `flatpakAppId`.\n* `cu_launch { appId }` waits for window in app cgroup scope.\n* No tree? `cu_flatpak { appId }`: sandbox may lack `org.a11y.Bus`, or a11y off (tools enable it; app may need restart).\n\n## Traps\n\n* Locked: `cu_status` reports. Screenshot = lock screen; input hits it. Unlock first.\n* Blank frame: uniform color = display off, no compositor render, or locked. Result says when it can. Input usually wakes.\n* Typing: `cu_keyboard` = US-QWERTY keycodes. Other chars: `unicode: true` (clipboard paste, restores clipboard).\n* Terminals: paste refuses when chord unknown (wrong chord sends `^V`).\n* No tree: Wine, Flutter, some Electron. Use screenshot + coords.\n";
export {};
