import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type QuotaWindow = {
  id: string
  percent: number
  resetsAt?: number
  used?: number
  limit?: number
  unit?: string
  limited?: boolean
}

type ProviderReport = {
  providerID: string
  plan?: string
  windows: QuotaWindow[]
  error?: string
  fetchedAt: number
}

type ScopeState = {
  key: string
  server: string
  directory: string
  reports: Record<string, ProviderReport>
  pending: Record<string, boolean>
  rpcErrors: Record<string, string>
  names: Record<string, string>
  namesLoaded: boolean
  namesPending: boolean
  go?: GoUsage
  goFetchedAt?: number
  goError?: string
  goPending: boolean
  loaded: boolean
}

const GO = "opencode-go"

const KNOWN = [
  "opencode-go",
  "zai-coding-plan",
  "zhipuai-coding-plan",
  "kimi-code-plan-global",
  "kimi-code-plan-cn",
  "stepfun-ai-step-plan",
  "stepfun-step-plan",
] as const

const REMOTE = [
  "zai-coding-plan",
  "zhipuai-coding-plan",
  "kimi-code-plan-global",
  "kimi-code-plan-cn",
  "stepfun-ai-step-plan",
  "stepfun-step-plan",
] as const

const FALLBACK: Record<string, string> = {
  "opencode-go": "OpenCode Go",
  "zai-coding-plan": "Z.AI Coding Plan",
  "zhipuai-coding-plan": "Zhipu AI Coding Plan",
  "kimi-code-plan-global": "Kimi Code",
  "kimi-code-plan-cn": "Kimi Code (CN)",
  "stepfun-ai-step-plan": "StepFun Step Plan",
  "stepfun-step-plan": "StepFun Step Plan (CN)",
}

const WINDOW_ORDER = ["5h", "week", "month", "topup"]

const WINDOW_KEY: Record<string, string> = {
  "5h": "window.5h",
  week: "window.week",
  month: "window.month",
  topup: "window.topup",
}

const WARN_AT = 70
const DANGER_AT = 90

const clamp = (value: number) => Math.max(0, Math.min(100, value))

type Tone = "normal" | "warning" | "danger"

const toneOf = (percent?: number): Tone =>
  percent === undefined ? "normal" : percent >= DANGER_AT ? "danger" : percent >= WARN_AT ? "warning" : "normal"

const toneColor = (percent?: number): SemanticToken => {
  const tone = toneOf(percent)
  if (tone === "danger") return "status-danger"
  if (tone === "warning") return "status-warning"
  return "text-strong"
}

const barColor = (percent?: number): SemanticToken => {
  const tone = toneOf(percent)
  if (tone === "danger") return "status-danger"
  if (tone === "warning") return "status-warning"
  return "accent"
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const rpcUnavailable = (json: unknown) => {
  if (!json || typeof json !== "object") return false
  const value = json as { _tag?: unknown; type?: unknown }
  return value._tag === "RpcError" && value.type === "rpc.unavailable"
}

const retryableResponse = (response: ServerResponse<unknown>) =>
  response.status === 0 ||
  response.status >= 500 ||
  (response.status === 400 && rpcUnavailable(response.json))

export default plugin.defineWindow((ctx) => {
  const sessions = ctx.GetService("Sessions")
  const server = ctx.GetService("Server")
  const layout = ctx.GetService("Layout")
  const composer = ctx.GetService("Composer")
  const i18n = ctx.GetService("I18n")
  const changed = ctx.CreateSignal()

  const scopes = new Map<string, ScopeState>()
  const selectedProviders = new Map<string, string>()
  let now = Date.now()
  let disposed = false
  let pill: Contribution | undefined
  let panel: Contribution | undefined
  let menuItem: Contribution | undefined
  let slot: Contribution | undefined
  let loop: TaskHandle | undefined

  const fire = () => {
    if (disposed) return
    changed.Fire()
    pill?.Refresh()
  }

  const formatLeft = (ms: number): string => {
    if (ms <= 0) return i18n.T("left.now")
    const minutes = Math.ceil(ms / 60_000)
    const hours = Math.floor(minutes / 60)
    const days = Math.floor(hours / 24)
    if (days > 0) return i18n.T("left.days", { days, hours: hours % 24 })
    if (hours > 0) return i18n.T("left.hours", { hours, minutes: minutes % 60 })
    return i18n.T("left.minutes", { minutes })
  }

  const percentText = (value?: number) => (value === undefined ? "—" : `${i18n.Number(Math.round(value))}%`)
  const compactNumber = (value: number) => {
    const locale = i18n.Locale().id
    const chinese = locale === "zh" || locale === "zht"
    const units = chinese
      ? [
          { limit: 1e12, suffix: locale === "zh" ? "万亿" : "兆" },
          { limit: 1e8, suffix: locale === "zh" ? "亿" : "億" },
          { limit: 1e4, suffix: "万" },
        ]
      : [
          { limit: 1e12, suffix: { en: "T", ru: "трлн", de: "Bio.", fr: "mld" }[locale] ?? "T" },
          { limit: 1e9, suffix: { en: "B", ru: "млрд", de: "Mrd.", fr: "md" }[locale] ?? "B" },
          { limit: 1e6, suffix: { en: "M", ru: "млн", de: "Mio.", fr: "m" }[locale] ?? "M" },
          { limit: 1e3, suffix: { en: "k", ru: "тыс.", de: "Tsd.", fr: "k" }[locale] ?? "k" },
        ]
    const unit = units.find((item) => Math.abs(value) >= item.limit)
    if (!unit) return i18n.Number(value, { maxFraction: 1 })
    const number = i18n.Number(value / unit.limit, { maxFraction: 1 })
    return chinese || locale === "en" ? `${number}${unit.suffix}` : `${number} ${unit.suffix}`
  }

  const scopeKeyOf = (serverId: string, directory: string) => JSON.stringify([serverId, directory])
  const sessionKeyOf = (session: Session) => `${scopeKeyOf(session.serverId, session.directory)}\n${session.id}`

  const resolveSession = (sessionId?: string, serverKey?: string): Session | null => {
    if (!sessionId) return sessions.Routed() ?? null
    if (serverKey) {
      const exact = sessions.Get(sessionId, serverKey)
      if (exact) return exact
    }
    const open = sessions.Open()
    const fromOpen =
      open.find((item) => item.id === sessionId && (!serverKey || item.serverId === serverKey)) ??
      open.find((item) => item.id === sessionId)
    if (fromOpen) return fromOpen
    return sessions.Get(sessionId)
  }

  const openPanel = (sessionId: string) => {
    layout.OpenPanel("limits", { sessionId, mode: "select" })
  }

  const loadRemote = async (scope: ScopeState, providerID: string, force: boolean) => {
    if (scope.pending[providerID]) return
    scope.pending[providerID] = true
    fire()
    const delays = [0.5, 1, 2]
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await server.RpcAsync<{ output?: { providers: ProviderReport[] } }>(
            "quota",
            "usage",
            { providerID, force },
            { server: scope.server, directory: scope.directory },
          )
          if (response.ok) {
            const providers = response.json?.output?.providers
            if (Array.isArray(providers)) {
              const report = providers.find((item) => item.providerID === providerID)
              const next = { ...scope.reports }
              if (report) next[providerID] = report
              else delete next[providerID]
              scope.reports = next
              delete scope.rpcErrors[providerID]
              return
            }
            scope.rpcErrors[providerID] = "Invalid RPC response"
            return
          } else if (!retryableResponse(response) || attempt === delays.length) {
            scope.rpcErrors[providerID] = response.error ?? `HTTP ${response.status}`
            return
          }
        } catch (error) {
          if (attempt === delays.length) {
            scope.rpcErrors[providerID] = messageOf(error)
            return
          }
        }
        await task.wait(delays[attempt])
      }
    } finally {
      scope.pending[providerID] = false
      fire()
    }
  }

  const loadGo = async (scope: ScopeState) => {
    if (scope.goPending) return
    scope.goPending = true
    fire()
    try {
      const response = await server.RequestAsync<{ data: { go?: GoUsage } | null }>(
        "GET",
        "/api/experimental/usage/limits",
        undefined,
        { server: scope.server, directory: scope.directory },
      )
      if (response.ok) {
        const go = response.json?.data?.go
        scope.go = go
        scope.goFetchedAt = go ? Date.now() : undefined
        scope.goError = undefined
        return
      }
      scope.goError = response.error ?? `HTTP ${response.status}`
    } catch (error) {
      scope.goError = messageOf(error)
    } finally {
      scope.goPending = false
      fire()
    }
  }

  const loadNames = async (scope: ScopeState, force = false) => {
    if ((!force && scope.namesLoaded) || scope.namesPending) return
    scope.namesPending = true
    let updated = false
    try {
      const response = await server.RequestAsync<{ data: Array<{ id: string; name: string }> }>(
        "GET",
        "/api/provider",
        undefined,
        { server: scope.server, directory: scope.directory },
      )
      const data = response.json?.data
      if (!response.ok || !Array.isArray(data)) return
      const names: Record<string, string> = {}
      for (const item of data) {
        if (item && typeof item.id === "string" && typeof item.name === "string" && item.name)
          names[item.id] = item.name
      }
      scope.names = names
      scope.namesLoaded = true
      updated = true
    } catch {
      // Fallback names remain until the next refresh.
    } finally {
      scope.namesPending = false
      if (updated) fire()
    }
  }

  const loadScope = async (scope: ScopeState, force: boolean, refreshNames = force) => {
    await Promise.all([
      ...REMOTE.map((providerID) => loadRemote(scope, providerID, force)),
      loadGo(scope),
      loadNames(scope, refreshNames),
    ])
  }

  const schedule = (work: () => Promise<void>) => {
    task.defer(() => {
      task.spawn(work)
    })
  }

  const activateScope = (session: Session): ScopeState => {
    const key = scopeKeyOf(session.serverId, session.directory)
    let scope = scopes.get(key)
    if (!scope) {
      scope = {
        key,
        server: session.serverId,
        directory: session.directory,
        reports: {},
        pending: {},
        rpcErrors: {},
        names: {},
        namesLoaded: false,
        namesPending: false,
        goPending: false,
        loaded: false,
      }
      scopes.set(key, scope)
    }
    if (!scope.loaded) {
      scope.loaded = true
      const target = scope
      schedule(() => loadScope(target, false))
    }
    return scope
  }

  const pruneScopes = () => {
    const activeSessions = [...sessions.Open()]
    const routed = sessions.Routed()
    if (routed) activeSessions.push(routed)
    const activeScopes = new Set<string>()
    const activeSessionKeys = new Set<string>()
    for (const session of activeSessions) {
      activeScopes.add(scopeKeyOf(session.serverId, session.directory))
      activeSessionKeys.add(sessionKeyOf(session))
    }
    for (const [key, scope] of scopes) {
      if (activeScopes.has(key)) continue
      const busy = Object.values(scope.pending).some(Boolean) || scope.goPending || scope.namesPending
      if (!busy) scopes.delete(key)
    }
    for (const key of selectedProviders.keys()) {
      if (!activeSessionKeys.has(key)) selectedProviders.delete(key)
    }
  }

  const goWindows = (scope: ScopeState): QuotaWindow[] => {
    const go = scope.go
    if (!go) return []
    return [
      { id: "5h", percent: go.rolling.percent, resetsAt: go.rolling.resetsAt, limited: go.rolling.limited },
      { id: "week", percent: go.weekly.percent, resetsAt: go.weekly.resetsAt, limited: go.weekly.limited },
      { id: "month", percent: go.monthly.percent, resetsAt: go.monthly.resetsAt, limited: go.monthly.limited },
    ]
  }

  const reportOf = (scope: ScopeState, providerID: string): ProviderReport | undefined =>
    providerID === GO ? undefined : scope.reports[providerID]

  const errorOf = (scope: ScopeState, providerID: string): string | undefined =>
    providerID === GO ? scope.goError : scope.reports[providerID]?.error

  const planOf = (scope: ScopeState, providerID: string): string | undefined =>
    providerID === GO ? undefined : scope.reports[providerID]?.plan

  const windowsFor = (scope: ScopeState, providerID: string): QuotaWindow[] =>
    providerID === GO ? goWindows(scope) : scope.reports[providerID]?.windows ?? []

  const smallest = (scope: ScopeState, providerID: string): QuotaWindow | undefined => {
    const list = windowsFor(scope, providerID)
    for (const id of WINDOW_ORDER) {
      const found = list.find((item) => item.id === id)
      if (found) return found
    }
    return list[0]
  }

  const nameOf = (scope: ScopeState, providerID: string): string =>
    scope.names[providerID] ?? FALLBACK[providerID] ?? providerID

  const pendingFor = (scope: ScopeState, providerID: string): boolean =>
    providerID === GO ? scope.goPending : scope.pending[providerID] === true

  const refreshing = (scope: ScopeState): boolean =>
    REMOTE.some((providerID) => scope.pending[providerID] === true)

  const providersFor = (scope: ScopeState, current: string | undefined) =>
    KNOWN.filter((providerID) => {
      if (providerID === GO) return current === GO || goWindows(scope).length > 0
      return reportOf(scope, providerID) !== undefined
    })

  const recentStamp = (scope: ScopeState): number | undefined => {
    const stamps = Object.values(scope.reports).map((item) => item.fetchedAt)
    if (scope.goFetchedAt !== undefined) stamps.push(scope.goFetchedAt)
    if (stamps.length === 0) return undefined
    return Math.min(...stamps)
  }

  const statusFor = (scope: ScopeState, at: number): string => {
    if (refreshing(scope)) return i18n.T("refreshing")
    const stamp = recentStamp(scope)
    if (stamp === undefined) return ""
    const age = at - stamp
    if (age < 5_000) return i18n.T("updated.now")
    return i18n.T("updated.ago", { time: formatLeft(age) })
  }

  const tooltipFor = (
    scope: ScopeState,
    providerID: string | undefined,
    small: QuotaWindow | undefined,
    at: number,
  ): string => {
    if (!providerID || !small) return i18n.T("ring.none")
    return i18n.T("ring.title", {
      provider: nameOf(scope, providerID),
      percent: Math.round(small.percent),
      time: small.resetsAt ? formatLeft(small.resetsAt - at) : "—",
    })
  }

  const ringNode = (percent: number | undefined, loading: boolean, size: number) => {
    if (loading) return ui.loader({ size })
    return ui.progressCircle({
      percentage: clamp(percent ?? 0),
      size,
      progress: toneColor(percent),
      track: "surface-4",
    })
  }

  const windowNode = (item: QuotaWindow, at: number) => {
    const key = WINDOW_KEY[item.id]
    const label = key ? i18n.T(key) : item.id
    const used =
      item.used !== undefined && item.limit !== undefined
        ? i18n.T("window.used", { used: compactNumber(item.used), limit: compactNumber(item.limit) })
        : ""
    const reset = item.resetsAt ? formatLeft(item.resetsAt - at) : ""
    const percent = percentText(item.percent)
    return ui.col({ key: item.id, w: "full", gap: 8, py: 10 }, [
      ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
        ui.text(label, {
          size: 14,
          weight: "medium",
          color: "text-strong",
          grow: 1,
          shrink: true,
          minW: 0,
          noWrap: true,
          truncate: true,
        }),
        ui.text(percent, {
          size: 13,
          weight: "semibold",
          color: toneColor(item.percent),
          tabular: true,
          noWrap: true,
        }),
      ]),
      ui.frame(
        {
          w: "full",
          h: 6,
          radius: 999,
          fill: "surface-4",
          clip: true,
        },
        [
          ui.frame({
            w: "full",
            h: "full",
            fill: barColor(item.percent),
            opacity: 0.22,
            pin: { left: 0, top: 0, right: 0, bottom: 0 },
          }),
          ui.frame({
            w: `${clamp(item.percent)}%`,
            h: "full",
            radius: 999,
            fill: barColor(item.percent),
            pin: { left: 0, top: 0 },
          }),
          // The host progressBar supplies the progressbar role but no track color.
          ui.progressBar({
            value: clamp(item.percent),
            max: 100,
            tone: "accent",
            height: 6,
            opacity: 0,
            label: `${label} ${percent}`,
            pin: { left: 0, top: 0, right: 0, bottom: 0 },
          }),
        ],
      ),
      ...(used || reset
        ? [
            ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
              ui.text(used, {
                size: 12,
                color: "text-muted",
                tabular: true,
                grow: 1,
                shrink: true,
                minW: 0,
                noWrap: true,
                truncate: true,
              }),
              ui.text(reset, { size: 12, color: "text-muted", tabular: true, noWrap: true }),
            ]),
          ]
        : []),
    ])
  }

  const providerNode = (
    view: View,
    scope: ScopeState,
    session: Session,
    providerID: string,
    expanded: boolean,
    at: number,
  ) => {
    const windows = windowsFor(scope, providerID)
    const small = smallest(scope, providerID)
    const plan = planOf(scope, providerID)
    const error = errorOf(scope, providerID)
    const pending = pendingFor(scope, providerID)
    const body: UiNode[] = []
    if (expanded) {
      if (windows.length > 0) {
        windows.forEach((item, index) => {
          if (index > 0) body.push(ui.divider({ w: "full", color: "border-weak" }))
          body.push(windowNode(item, at))
        })
      } else if (!error) {
        body.push(ui.text(i18n.T("empty"), { size: 13, color: "text-muted", py: 5 }))
      }
      if (error) {
        body.push(
          ui.text(
            error === "no credential" ? i18n.T("error.noCredential") : i18n.T("error", { message: error }),
            { size: 12, color: "status-danger", py: 5 },
          ),
        )
      }
    }
    const segments: UiRichItem[] = [{ text: nameOf(scope, providerID), weight: "semibold" }]
    if (plan) segments.push({ text: ` | ${plan}`, color: "text-muted", size: 13 })
    return ui.frame(
      {
        key: providerID,
        w: "full",
        border: "border-weak",
        radius: 10,
        fill: expanded ? "surface-2" : "surface-1",
        clip: true,
        direction: "col",
      },
      [
        ui.row(
          {
            key: "head",
            w: "full",
            align: "center",
            gap: 8,
            px: 14,
            py: 12,
            hover: "surface-hover",
            press: "surface-press",
            role: "button",
            label: nameOf(scope, providerID),
            focusable: true,
            onPress: view.Handler(() => {
              selectedProviders.set(sessionKeyOf(session), providerID)
              fire()
            }),
          },
          [
            ringNode(small?.percent, pending, 16),
            ui.rich(segments, {
              size: 14,
              color: "text-strong",
              grow: 1,
              shrink: true,
              minW: 0,
              noWrap: true,
              truncate: true,
            }),
            ui.text(percentText(small?.percent), {
              size: 14,
              weight: "semibold",
              color: toneColor(small?.percent),
              tabular: true,
              noWrap: true,
            }),
            ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 16, color: "icon-weak" }),
          ],
        ),
        ...(expanded
          ? [ui.col({ key: "body", w: "full", gap: 0, px: 14, pt: 8, pb: 8 }, body)]
          : []),
      ],
    )
  }

  const panelNode = (
    view: View,
    scope: ScopeState,
    session: Session,
    selected: string | undefined,
    current: string | undefined,
    at: number,
  ) => {
    const expanded = selected ?? current ?? GO
    const busy = refreshing(scope)
    const rpcError = Object.values(scope.rpcErrors)[0]
    return ui.col(
      { key: "panel", w: "full", h: "full", gap: 14, px: 16, pt: 16, pb: 8, scrollY: true, color: "text-base" },
      [
        ui.row({ key: "top", w: "full", align: "center", justify: "between", gap: 8 }, [
          ui.text(statusFor(scope, at), {
            size: 12,
            color: "text-muted",
            grow: 1,
            shrink: true,
            minW: 0,
            noWrap: true,
            truncate: true,
          }),
          ui.iconButton({
            icon: "refresh",
            size: "small",
            variant: "ghost",
            label: i18n.T("refresh"),
            help: i18n.T("refresh"),
            disabled: busy,
            onPress: view.Handler(async () => {
              await loadScope(scope, true)
            }),
          }),
        ]),
        ...(rpcError
          ? [ui.text(i18n.T("error", { message: rpcError }), { size: 12, color: "status-danger" })]
          : []),
        ...providersFor(scope, current).map((providerID) =>
          providerNode(view, scope, session, providerID, expanded === providerID, at),
        ),
      ],
    )
  }

  const headerNode = (
    view: View,
    scope: ScopeState,
    session: Session,
    providerID: string | undefined,
    compact: boolean,
    at: number,
  ) => {
    const small = providerID ? smallest(scope, providerID) : undefined
    const busy = providerID ? pendingFor(scope, providerID) : false
    const title = tooltipFor(scope, providerID, small, at)
    return ui.row(
      {
        key: "quota-chip",
        role: "button",
        label: title,
        help: title,
        focusable: true,
        align: "center",
        gap: 6,
        h: 24,
        px: 8,
        border: "border-base",
        radius: 999,
        hover: "surface-hover",
        press: "surface-press",
        onPress: view.Handler(() => openPanel(session.id)),
      },
      [
        ringNode(small?.percent, busy, 14),
        ...(compact
          ? []
          : [ui.text(percentText(small?.percent), { size: 12, weight: "semibold", color: toneColor(small?.percent), tabular: true, noWrap: true })]),
      ],
    )
  }

  slot = ctx.AddSlot({
    id: "header",
    at: "session.header",
    order: 20,
    render: (view, props) => {
      const session = resolveSession(props.sessionId, props.server)
      if (!session) return null
      const scope = activateScope(session)
      const providerID = composer.Model()?.providerId ?? session.providerId
      const locale = i18n.Locale().tag
      const at = now
      const compact = props.compact === true
      const version = JSON.stringify([
        changed.Version(),
        session.version,
        sessionKeyOf(session),
        providerID ?? null,
        compact,
        props.active === true,
        locale,
        at,
      ])
      return view.Memo(`quota.header:${sessionKeyOf(session)}`, version, () =>
        headerNode(view, scope, session, providerID, compact, at),
      )
    },
  })

  panel = ctx.AddPanel({
    id: "limits",
    get title() {
      return i18n.T("tab.title")
    },
    icon: "window-analytics",
    mobile: {
      get title() {
        return i18n.T("tab.title")
      },
      order: 55,
      kind: "menu",
      icon: "window-analytics",
    },
    render: (view, props) => {
      const session = resolveSession(props.sessionId)
      if (!session) return null
      const scope = activateScope(session)
      const selected = selectedProviders.get(sessionKeyOf(session))
      const providerID = composer.Model()?.providerId ?? session.providerId
      const locale = i18n.Locale().tag
      const at = now
      const version = JSON.stringify([
        changed.Version(),
        session.version,
        sessionKeyOf(session),
        selected ?? null,
        providerID ?? null,
        props.width,
        props.height,
        props.placement,
        props.compact === true,
        locale,
        at,
      ])
      return view.Memo(`quota.panel:${sessionKeyOf(session)}`, version, () =>
        panelNode(view, scope, session, selected, providerID, at),
      )
    },
  })

  menuItem = ctx.AddMenuItem({
    menu: "session.panel",
    id: "limits",
    get title() {
      return i18n.T("menu.title")
    },
    icon: "window-analytics",
    run: (sessionId?: string) => {
      const session = resolveSession(sessionId)
      if (session) openPanel(session.id)
    },
  })

  pill = ctx.AddComposerPill({
    id: "limits",
    show(props) {
      if (!layout.Narrow()) return undefined
      const session = resolveSession(props.sessionId)
      if (!session) return undefined
      const scope = activateScope(session)
      const providerID = composer.Model()?.providerId ?? session.providerId
      const small = providerID ? smallest(scope, providerID) : undefined
      const tone = toneOf(small?.percent)
      return {
        label: percentText(small?.percent),
        icon: "window-analytics",
        tone: tone === "danger" ? "danger" : tone === "warning" ? "warning" : undefined,
        title: tooltipFor(scope, providerID, small, now),
      }
    },
    run(props) {
      const session = resolveSession(props.sessionId)
      if (session) openPanel(session.id)
    },
  })

  i18n.Changed.Connect(() => {
    if (disposed) return
    panel?.Refresh()
    menuItem?.Refresh()
    slot?.Refresh()
    fire()
  })

  const loopTask = async () => {
    let lastRefresh = Date.now()
    while (!disposed) {
      await task.wait(30)
      if (disposed) return
      pruneScopes()
      now = Date.now()
      fire()
      if (now - lastRefresh >= 300_000) {
        lastRefresh = now
        await Promise.all([...scopes.values()].map((scope) => loadScope(scope, false, true)))
      }
    }
  }

  loop = task.spawn(() => loopTask().catch(() => {}))

  ctx.Disposing.Connect(() => {
    disposed = true
    loop?.cancel()
  })
})
