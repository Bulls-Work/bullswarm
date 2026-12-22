/* @jsxRuntime classic */
/* @jsx h */
/* @jsxFrag Fragment */
import type { ElementTable, RenderElement } from 'claude-code'

import type {
  BullswarmAction,
  BullswarmAssignment,
  BullswarmPool,
  BullswarmRun,
  BullswarmRunDetail,
  BullswarmRung,
  BullswarmStep,
} from '../types'
import type { OverviewLine } from './overview'
import { METER_AMBER, METER_GREEN, METER_RED, meterBar, poolRows, severityColor } from './pool-rows'
import { ageOf, standaloneTasks } from './runs'
import { shapeStep, taskStepPane, type StepMode, type StepPaneRow } from './step'

export type PaneUi = Pick<ElementTable<'terminal' | 'desktop'>, 'Box' | 'Text' | 'Button'>

export type PaneModel = {
  runs: readonly BullswarmRun[]
  selected: BullswarmRun | null
  /** The standalone task explicitly selected, or promoted because no workflow exists. */
  selectedTask: BullswarmAssignment | null
  overview: readonly OverviewLine[] | null
  detail: BullswarmRunDetail | null
  /** The action the person opened, when one is open. */
  action: BullswarmAction | null
  /** That step as `action show` reports it, when read. */
  step: BullswarmStep | null
  /** Pane-local mode/turn state; the host may persist and update these. */
  stepMode?: StepMode
  expandedStepTurn?: number | null
  /** The head of the step's task file, one entry per line. */
  promptPreview: readonly string[]
  /** The tail of that action's output file, when read. */
  outputTail: string | null
  pools: readonly BullswarmPool[]
  assignments: readonly BullswarmAssignment[]
  /** Every pool × tier rung, for the expanded pools section. */
  rungs: readonly BullswarmRung[]
  /** The pools page is open instead of the run. */
  poolsPage: boolean
  /** How that page groups the rungs. */
  rungsBy: 'tier' | 'pool'
  readAt: number | null
  nowMs: number
  error: string | null
  names: ReadonlyMap<string, string>
  /** The first scrollable row the overview shows; 0 at the top. */
  offset: number
  /** The rows the pane body has, as the engine drew it. */
  bodyRows: number
}

/** How the overview's own window sits over its scrollable rows. */
export type PaneScroll = {
  offset: number
  contentRows: number
  windowRows: number
}

export type PaneActions = {
  select: (shortId: string) => void
  selectTask: (taskId: string) => void
  openAction: (actionId: string) => void
  /** Optional until the host wires the pane's v/Enter controls to state. */
  toggleStep?: () => void
  setStepMode?: (mode: StepMode) => void
  expandStepTurn?: (turnIndex: number) => void
  /** Moves the overview's window to its top or bottom. */
  scrollTo: (where: 'start' | 'end') => void
  /** Opens the pools page: every meter window and the model per tier. */
  openPools: () => void
  /** Groups the rung table by effort tier (lane) or by pool. */
  setRungsBy: (by: 'tier' | 'pool') => void
  back: () => void
  close: () => void
}

/** The single-row Usage header, including the oldest failed meter reason. */
export function poolsHeaderText(
  pools: readonly BullswarmPool[],
  nowMs: number,
  nameOf: (pool: string | null) => string = pool => pool ?? '',
): string {
  // A login whose access key lapsed keeps its old reading until somebody uses
  // it; that says nothing about how fresh the other pools are.
  const dated = pools.filter(p => !!p.capturedAt)
  const renewing = dated.filter(p => p.meterError !== 'expired')
  const sampled = (renewing.length ? renewing : dated)
    .sort((a, b) => Date.parse(a.capturedAt!) - Date.parse(b.capturedAt!))
  const oldest = sampled[0] ?? null
  const oldestError = sampled.find(p => !!p.meterError) ?? null
  const shown = oldestError ?? oldest
  if (!shown) return 'Pools · no meter snapshot yet'
  const age = ageOf(shown.capturedAt, nowMs) || '0m'
  return oldestError
    ? `Pools · ${nameOf(shown.name)} sampled ${age} ago · ${oldestError.meterError}`
    : `Pools · sampled ${age} ago`
}

/** Below this many body rows the pane draws its compact layout (a phone terminal, a short inline pane). */
export const COMPACT_ROWS = 20
/** Blank rows drawn past the footer so the engine reports the pane's true height. */
const PROBE_ROWS = 8

const toneColor = (tone: OverviewLine['tone']): string | undefined =>
  tone === 'ok' ? 'green' : tone === 'fail' ? 'red' : tone === 'running' ? 'cyan' : undefined

type AssignmentRecord = BullswarmAssignment & {
  id?: string
  startedAt?: string
  project?: string
  projectName?: string
  cwd?: string
  taskFile?: string
  task?: string
  description?: string
}

const pathTail = (value: string): string => value.split(/[\\/]/).filter(Boolean).pop() ?? value

/** Best available project/task label from a live assignment record. */
const assignmentWork = (a: BullswarmAssignment): string => {
  const record = a as AssignmentRecord
  const value = [record.taskFile, record.projectName, record.project, record.cwd, record.description, record.task]
    .find(candidate => typeof candidate === 'string' && candidate.trim())
  return value ? pathTail(value) : 'task unavailable'
}

/** Greedy word wrap to `width` cells, one string per row; long words are cut. */
export function wrapText(text: string, width: number): string[] {
  const w = Math.max(8, width)
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    let line = raw
    if (!line.trim()) {
      out.push('')
      continue
    }
    while (line.length > w) {
      let cut = line.lastIndexOf(' ', w)
      if (cut < w * 0.5) cut = w
      out.push(line.slice(0, cut))
      line = line.slice(cut).replace(/^\s+/, '')
    }
    out.push(line)
  }
  return out
}

/** The action id a frame line names, when it is one of the run's actions. */
function actionOf(text: string, actions: readonly BullswarmAction[]): BullswarmAction | null {
  let best: BullswarmAction | null = null
  for (const a of actions) {
    const re = new RegExp(`(^|[\\s│├└─✓✗×·])${a.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s·])`)
    if (re.test(text) && (!best || a.id.length > best.id.length)) best = a
  }
  return best
}

/**
 * The docked pane. Overview mode: the run's header and `[Top] [End]` stay
 * put, the frame `bullswarm workflow tui --overview` draws scrolls under
 * them (every step row a button that opens the step, the pools at the
 * bottom), and the run switcher stays put beneath. The mod owns that
 * window (`ui.scroll`), so the tree is never taller than the body. Step
 * mode: that action's attempt, files and the tail of its output, which
 * the engine scrolls.
 */
export function paneView(
  kit: { ui: PaneUi; columns: number },
  model: PaneModel,
  actions: PaneActions,
): { tree: RenderElement; scroll: PaneScroll | null } {
  const { Box, Text, Button } = kit.ui
  const run = model.selected
  const rule = '─'.repeat(Math.max(1, Math.min(kit.columns, 120)))
  const nameOf = (pool: string | null) => (pool ? (model.names.get(pool) ?? pool) : '')
  const looseTask = model.selectedTask

  // Compact: a phone terminal or a short inline pane. One header row, one
  // nav row with [Top] [End] beside it and no [close] (the frame's ✕ does
  // that), and nothing else pinned, so the window keeps most of the body.
  // Pools stay one press away: [usage].
  const compact = model.bodyRows < COMPACT_ROWS
  const runButtons = model.runs.map((r, i) => (
    <Button
      key={`run-${r.shortId}`}
      hotkey={i < 9 ? String(i + 1) : undefined}
      label={run && r.shortId === run.shortId && !model.poolsPage ? `● ${r.shortId}` : r.shortId}
      onPress={() => actions.select(r.shortId)}
    />
  ))
  const taskButtons = standaloneTasks(model.assignments).map(task => {
    const id = task.id!
    const tail = id.length > 8 ? id.slice(-8) : id
    const active = looseTask && (looseTask as AssignmentRecord).id === id && !model.poolsPage
    return <Button key={`task-${id}`} label={`${active ? '● ' : ''}task ${tail}`} onPress={() => actions.selectTask(id)} />
  })
  const backButton = model.action || model.poolsPage || looseTask
    ? <Button key="back" hotkey="b" label="back" onPress={actions.back} />
    : null
  const usageButton = (
    <Button key="usage" hotkey="u" label={model.poolsPage ? '● usage' : 'usage'} onPress={actions.openPools} />
  )
  const closeButton = <Button key="close" hotkey="q" label="close" onPress={actions.close} />
  const switcher = compact ? (
    <Box key="switcher" flexDirection="row" gap={1} flexWrap="nowrap" overflow="hidden">
      {backButton}
      {runButtons}
      {taskButtons}
      {usageButton}
      <Button key="top" plain label="[Top]" onPress={() => actions.scrollTo('start')} />
      <Button key="end" plain label="[End]" onPress={() => actions.scrollTo('end')} />
    </Box>
  ) : (
    <Box key="switcher" flexDirection="row" gap={1} flexWrap="nowrap" overflow="hidden">
      {backButton}
      {runButtons}
      {taskButtons}
      {usageButton}
      {closeButton}
    </Box>
  )

  const poolsSection = model.pools.length ? (
    <Box key="pools" flexDirection="column">
      <Text wrap="truncate-end">
        <Text bold>Pools</Text>
        <Text dimColor> · used/elapsed · pace {'─'.repeat(Math.max(0, Math.min(kit.columns, 120) - 30))}</Text>
      </Text>
      {poolRows({ Box, Text }, model.pools, model.assignments, model.names)}
    </Box>
  ) : null

  // Both modes share one frame: fixed header rows, a window over `rows`
  // the mod scrolls itself, fixed footer rows. One element per row keeps
  // the window's arithmetic exact, so long text is wrapped here.
  const width = Math.max(20, Math.min(kit.columns, 120))
  const frame = (
    header: RenderElement[],
    rows: RenderElement[],
    footer: RenderElement[],
  ): { tree: RenderElement; scroll: PaneScroll } => {
    const fixedRows = header.length + footer.length
    const windowRows = Math.max(1, model.bodyRows - fixedRows)
    const contentRows = rows.length
    const offset = Math.max(0, Math.min(model.offset, Math.max(0, contentRows - windowRows)))
    const shown = rows.slice(offset, offset + windowRows)
    // Pad a short body so the footer always sits on the pane's last rows.
    while (shown.length < windowRows) shown.push(<Text key={`pad${String(shown.length)}`}> </Text>)
    // Blank rows past the footer, hidden below the body: they let the engine
    // report the rows it granted rather than the rows the frame drew.
    const probe = Array.from({ length: PROBE_ROWS }, (_, k) => <Text key={`probe${String(k)}`}> </Text>)
    const scrolled = offset > 0 || contentRows > offset + windowRows
    const position = scrolled ? ` · ${String(offset + 1)}–${String(offset + shown.length)}/${String(contentRows)}` : ''
    return {
      tree: (
        <Box flexDirection="column">
          {header.map((el, k) => (k === 0 ? <Box key="hdr" flexDirection="row">{el}<Text dimColor>{position}</Text></Box> : el))}
          {shown}
          {footer}
          {probe}
        </Box>
      ),
      scroll: { offset, contentRows, windowRows },
    }
  }
  const nav = (
    <Box key="nav" flexDirection="row" gap={1} flexWrap="nowrap">
      <Button key="top" plain label="[Top]" onPress={() => actions.scrollTo('start')} />
      <Button key="end" plain label="[End]" onPress={() => actions.scrollTo('end')} />
      <Text dimColor wrap="truncate-end">
        {' '}
        wheel · arrows · PgUp/PgDn when the pane has focus
      </Text>
    </Box>
  )
  const dim = (key: string, text: string) => (
    <Text key={key} dimColor wrap="truncate-end">
      {text}
    </Text>
  )
  const plain = (key: string, text: string, color?: string) => (
    <Text key={key} wrap="truncate-end" color={color}>
      {text}
    </Text>
  )
  const blank = (key: string) => <Text key={key}> </Text>

  if (model.poolsPage) {
    const header: RenderElement[] = [
      <Text key="h0" wrap="truncate-end">
        <Text bold color="cyan">
          Pools
        </Text>
        <Text dimColor>{poolsHeaderText(model.pools, model.nowMs, nameOf).slice('Pools'.length)}</Text>
      </Text>,
    ]
    if (!compact) header.push(nav)
    if (model.error) header.push(plain('err', model.error, 'red'))
    // The note sits whole, wrapped, right above the nav, where it is read;
    // compact panes carry it as the page's first rows instead.
    const note = wrapText('read-only · adjust pools and rungs with `bullswarm setup` (or `bullswarm strategy`)', width)
    const noteRows = note.map((l, k) => dim(`note${String(k)}`, l))
    const pageRows = poolsPageRows({ Box, Text, Button }, model, width, nameOf, actions)
    const footer: RenderElement[] = compact ? [switcher] : [...noteRows, switcher]
    return frame(header, compact ? [...noteRows, ...pageRows] : pageRows, footer)
  }

  if (!run && !model.step && !looseTask) {
    return {
      tree: (
        <Box flexDirection="column">
          <Text key="empty" dimColor>No ongoing workflow run. `bullswarm workflow goal` launches one.</Text>
          {model.error ? <Text key="idle-error" color={METER_RED}>{model.error}</Text> : null}
          {poolsSection}
          {switcher}
        </Box>
      ),
      scroll: null,
    }
  }

  if (model.action || model.step || looseTask) {
    // The Step model is shaped without UI concerns. This branch only maps
    // rows to the Claude engine's Text/Button elements.
    const page = model.step
    const assignment = looseTask as AssignmentRecord | null
    const a = model.action ?? {
      id: page?.id ?? assignment?.id ?? assignmentWork(assignment!),
      status: page?.status ?? (assignment ? 'running' : 'unknown'),
      attempts: page?.attempt ? 1 : 0,
      startedAt: page?.attempt?.startedAt ?? null,
      finishedAt: page?.attempt?.finishedAt ?? null,
      outputFile: page?.outputFile ?? null,
      lastFailure: page?.lastFailure ?? null,
      latest: null,
    }
    const st = model.step
    const stepOptions = {
      mode: model.stepMode,
      expandedTurn: model.expandedStepTurn,
      promptPreview: model.promptPreview.length ? model.promptPreview : assignment?.description ? [assignment.description] : [],
      outputTail: model.outputTail,
      width,
      nowMs: model.nowMs,
    }
    const shaped = st ?? page ? shapeStep(st ?? page, stepOptions) : taskStepPane(assignment, stepOptions)
    const poolColor = (pool: string): string => {
      const colors = ['#a99cf0', '#70b7c7', '#d596c7', '#86b98a', '#d39b72']
      let hash = 0
      for (const char of pool) hash = ((hash * 31) + char.charCodeAt(0)) >>> 0
      return colors[hash % colors.length]!
    }
    const toneProps = (tone: StepPaneRow['tone'], pool?: string): { color?: string; bold?: boolean; dimColor?: boolean } => {
      if (tone === 'good') return { color: METER_GREEN }
      if (tone === 'bad') return { color: METER_RED }
      if (tone === 'running') return { color: METER_AMBER }
      if (tone === 'strong') return { bold: true }
      if (tone === 'pool') return { color: poolColor(pool ?? '') }
      if (tone === 'dim') return { dimColor: true }
      return {}
    }
    const rowText = (entry: StepPaneRow): RenderElement[] => {
      if (entry.toggle) {
        // Rule 14: the toggle sits in the activity heading, straight after the
        // heading word; the current view is marked, each word switches to its view.
        const { lead, trail } = entry.toggle
        return [
          <Box key={entry.key} flexDirection="row">
            <Text dimColor>──</Text>
            <Text {...toneProps(entry.tone)}>{lead.slice(2)}</Text>
            <Button key="overview" plain label={shaped.mode === 'overview' ? '● overview' : 'overview'} onPress={() => actions.setStepMode?.('overview')} />
            <Text dimColor> · </Text>
            <Button key="detail" plain label={shaped.mode === 'detail' ? '● detail' : 'detail'} onPress={() => actions.setStepMode?.('detail')} />
            <Text {...toneProps(entry.tone)}>{trail.slice(0, -2)}</Text>
            <Text dimColor>──</Text>
          </Box>,
        ]
      }
      const lines = wrapText(entry.text, width)
      if (entry.segments && lines.length === 1) return [
        <Text key={entry.key} wrap="truncate-end">
          {entry.segments.map((part, index) => <Text key={`${entry.key}-part-${String(index)}`} {...toneProps(part.tone, part.pool)}>{part.text}</Text>)}
        </Text>,
      ]
      if (entry.kind === 'section') return lines.map((line, index) => {
        const leading = line.startsWith('──')
        const trailing = line.endsWith('──')
        const body = line.slice(leading ? 2 : 0, trailing ? -2 : undefined)
        return <Text key={`${entry.key}-${String(index)}`} {...toneProps(entry.tone)}><Text dimColor>{leading ? '──' : ''}</Text>{body}<Text dimColor>{trailing ? '──' : ''}</Text></Text>
      })
      if (entry.kind === 'fold' && entry.opensDetail) return [
        <Button key={entry.key} plain label={entry.text} onPress={() => actions.setStepMode?.('detail')} />,
      ]
      if (entry.kind === 'response' && entry.expandable) {
        const [first, ...rest] = lines
        if (entry.selected) return [
          <Box key={entry.key} flexDirection="row">
            <Button
              key={`${entry.key}-close`}
              plain
              label="▶"
              onPress={() => entry.turnIndex === undefined ? undefined : actions.expandStepTurn?.(entry.turnIndex)}
            />
            <Text inverse wrap="truncate-end">{(first ?? entry.text).replace(/^▶/, '')}</Text>
          </Box>,
          ...rest.map((line, index) => <Text key={`${entry.key}-continuation-${String(index)}`} inverse>{line}</Text>),
        ]
        return [
          <Button
            key={entry.key}
            plain
            label={first ?? entry.text}
            onPress={() => entry.turnIndex === undefined ? undefined : actions.expandStepTurn?.(entry.turnIndex)}
          />,
          ...rest.map((line, index) => <Text key={`${entry.key}-continuation-${String(index)}`} dimColor>{line}</Text>),
        ]
      }
      return lines.map((line, index) => <Text key={`${entry.key}-${String(index)}`} {...toneProps(entry.tone)}>{line}</Text>)
    }
    const rows: RenderElement[] = shaped.rows.flatMap(rowText)

    const header: RenderElement[] = [
      <Box key="h0" flexDirection="row">
        <Text bold>Step </Text>
      </Box>,
    ]
    if (!compact) header.push(nav)
    if (model.error) header.push(plain('err', model.error, 'red'))
    // The hint sits whole above the nav, as the usage page's note does.
    const hintText = looseTask
      ? `bullswarm workflow task show ${(looseTask as AssignmentRecord).id ?? a.id} · read-only Step view`
      : shaped.runId
        ? `bullswarm workflow action show ${shaped.runId} ${a.id}`
        : 'bullswarm run task · read-only Step view'
    const hint = wrapText(hintText, width)
    const stepModeButton = (
      <Button
        key="step-mode"
        hotkey="v"
        label="v"
        onPress={() => actions.toggleStep?.()}
      />
    )
    const stepModeFooter = <Box key="step-mode-footer" flexDirection="row" gap={1}>{stepModeButton}<Text dimColor>{shaped.toggleHint.replace(/^v\s+/, '')}</Text></Box>
    const footer: RenderElement[] = compact
      ? [stepModeFooter, switcher]
      : [...hint.map((l, k) => dim(`f${String(k)}`, l)), stepModeFooter, switcher]
    return frame(header, rows, footer)
  }

  // The only path below is the ordinary run overview. The explicit guard
  // keeps the standalone-task branch above type-safe when the host has no run.
  if (!run) return { tree: <Text dimColor>No run selected.</Text>, scroll: null }

  const age = ageOf(run.startedAt, model.nowMs)
  const read = model.readAt ? ageOf(new Date(model.readAt).toISOString(), model.nowMs) : ''
  const known = model.detail?.actions ?? []
  const lines = model.overview ?? []

  // One element per row, so the window's arithmetic holds: the frame lines
  // are already wrapped to the pane's width by `--width`.
  const rows: RenderElement[] = lines.map((line, i) => {
    if (line.kind === 'blank') return <Text key={`b${String(i)}`}> </Text>
    if (line.kind === 'header')
      return (
        <Text key={`h${String(i)}`} wrap="truncate-end">
          <Text bold>{line.text}</Text>
          <Text dimColor> {'─'.repeat(Math.max(0, Math.min(kit.columns, 120) - line.text.length - 1))}</Text>
        </Text>
      )
    if (line.kind === 'section')
      return (
        <Text key={`s${String(i)}`} wrap="truncate-end" bold color={toneColor(line.tone)}>
          {line.text}
        </Text>
      )
    const step = line.kind === 'detail' ? null : actionOf(line.text, known)
    if (step)
      return (
        <Box key={`a${String(i)}`} flexDirection="row">
          <Button
            key={`step-${step.id}-${String(i)}`}
            plain
            label={line.text}
            onPress={() => actions.openAction(step.id)}
          />
        </Box>
      )
    return (
      <Text
        key={`l${String(i)}`}
        wrap="truncate-end"
        dimColor={line.kind === 'detail'}
        color={line.kind === 'detail' ? undefined : toneColor(line.tone)}
      >
        {line.text}
      </Text>
    )
  })
  const poolsFooter: RenderElement[] = model.pools.length
    ? [
        <Text key="pools-rule" dimColor>
          {rule}
        </Text>,
        <Box key="pools" flexDirection="row">
          <Button key="pools-open" plain label="Pools ▸" onPress={actions.openPools} />
          <Text dimColor wrap="truncate-end">
            {' '}· used/elapsed · pace · ▏ marks elapsed · click for every window and the model per tier
          </Text>
        </Box>,
        ...poolRows({ Box, Text }, model.pools, model.assignments, model.names),
      ]
    : []

  const header: RenderElement[] = [
    <Text key="h0" wrap="truncate-end">
      <Text bold color="cyan">
        {run.shortId}
      </Text>
      <Text>
        {' '}
        {run.status}
        {age ? ` · ${age}` : ''} ·{' '}
      </Text>
      <Text color="green">
        {run.actionsSucceeded}/{run.actionsTotal}
      </Text>
      <Text dimColor>{model.overview ? ` · ${read || '0m'} old` : ' · reading…'}</Text>
    </Text>,
  ]
  if (!compact) header.push(nav)
  if (model.error) header.push(plain('err', model.error, 'red'))
  // The hint sits whole above the nav, as the usage page's note does.
  const hint = wrapText(`click a step to open it · bullswarm workflow watch ${run.shortId} --next`, width)
  const footer: RenderElement[] = compact
    ? [switcher]
    : [...poolsFooter, ...hint.map((l, k) => dim(`f${String(k)}`, l)), switcher]
  return frame(header, rows, footer)
}

/** `1h41m`, `2d9h` until an ISO time, or ''. */
const untilText = (iso: string | null, nowMs: number): string => {
  if (!iso) return ''
  const mins = Math.round((Date.parse(iso) - nowMs) / 60_000)
  if (!Number.isFinite(mins) || mins < 0) return 'now'
  if (mins < 60) return `${String(mins)}m`
  const h = Math.floor(mins / 60)
  if (h < 24) return `${String(h)}h${String(mins % 60).padStart(2, '0')}m`
  return `${String(Math.floor(h / 24))}d${String(h % 24)}h`
}

/** `on track −5pp`, `slow +36pp` (quota to spare) or `hot −20pp` (ahead of the window), with a color. */
const paceWord = (usedPct: number, elapsedPct: number | null): { text: string; color: string } => {
  if (elapsedPct === null) return { text: '', color: 'gray' }
  const pp = Math.round(elapsedPct - usedPct)
  const signed = `${pp >= 0 ? '+' : '−'}${String(Math.abs(pp))}pp`
  if (pp >= 15) return { text: `slow ${signed}`, color: METER_AMBER }
  if (pp <= -15) return { text: `hot ${signed}`, color: METER_RED }
  return { text: `on track ${signed}`, color: METER_GREEN }
}

/**
 * The pools page: every meter window of every pool as a full width bar
 * with the elapsed mark, its reset time and pace word, the credit meter
 * when there is one; then every pool × tier rung with its model and
 * reasoning. Read-only: the footer names the command that changes it.
 */
function poolsPageRows(
  ui: PaneUi,
  model: PaneModel,
  width: number,
  nameOf: (pool: string | null) => string,
  actions: Pick<PaneActions, 'setRungsBy'>,
): RenderElement[] {
  const { Box, Text, Button } = ui
  const rows: RenderElement[] = []
  const barWidth = Math.max(10, width - 4 - 8)
  for (const p of model.pools.filter(p => p.enabled)) {
    rows.push(
      <Text key={`x-${p.name}`} bold wrap="truncate-end">
        {nameOf(p.name)}
        {p.planType ? <Text dimColor> · {p.planType}</Text> : null}
      </Text>,
    )
    if (!p.windows.length) rows.push(<Text key={`x-${p.name}-none`} dimColor>  no meter reported</Text>)
    for (const w of p.windows) {
      const pace = paceWord(w.usedPct, w.elapsedPct)
      rows.push(
        <Box key={`x-${p.name}-${w.key}`} flexDirection="row">
          <Text dimColor>{w.key.padEnd(3)} </Text>
          {meterBar(Text, w.usedPct, w.elapsedPct, barWidth)}
          <Text color={severityColor(w.usedPct)}> {`${w.usedPct.toFixed(1)}%`.padStart(6)}</Text>
        </Box>,
        <Text key={`x-${p.name}-${w.key}-r`} wrap="truncate-end">
          <Text dimColor>    {w.resetsAt ? `resets ${untilText(w.resetsAt, model.nowMs)}` : 'no reset time'}</Text>
          {pace.text ? (
            <Text color={pace.color}>
              {' '}· {pace.text}
            </Text>
          ) : null}
        </Text>,
      )
    }
    if (p.credits)
      rows.push(
        <Text key={`x-${p.name}-credits`} dimColor wrap="truncate-end">
          {'    '}
          {String(p.credits.used)} / {String(p.credits.limit)} {p.credits.unit}
        </Text>,
      )
    rows.push(<Text key={`x-${p.name}-b`}> </Text>)
  }

  // The rungs: the model and reasoning each pool dispatches with per effort
  // tier, and what the local record says about it, grouped by tier (the
  // lane a task lands in) or by pool.
  const tiers = ['high', 'medium', 'low']
  const enabled = model.pools.filter(p => p.enabled)
  const short = (m: string | null) => (m ? (m.split('/').pop() ?? m) : '—')
  const recordOf = (r: BullswarmRung) =>
    r.dispatches
      ? `${String(r.dispatches)} run${r.dispatches === 1 ? '' : 's'}${r.okShare !== null ? ` · ${String(Math.round(r.okShare * 100))}% ok` : ''}${r.medianMinutes !== null ? ` · p50 ${String(Math.round(r.medianMinutes))}m` : ''}`
      : 'no runs yet'
  const rungRow = (key: string, _head: string, sub: string, r: BullswarmRung) => [
    <Text key={key} wrap="truncate-end">
      <Text>{'  '}</Text>
      <Text dimColor>{sub.padEnd(16).slice(0, 16)}</Text>
      <Text color="cyan">{short(r.model)}</Text>
      <Text>{r.reasoning ? ` · ${r.reasoning}` : ''}</Text>
    </Text>,
    <Text key={`${key}-r`} dimColor wrap="truncate-end">
      {' '.repeat(18)}
      {recordOf(r)}
    </Text>,
  ]
  // What each lane carries, from the program kinds table: the effort a
  // kind resolves to decides the tier a step dispatches on.
  const laneBlurb: Record<string, string> = {
    high: 'integration · architecture · adversarial-acceptance',
    medium: 'implement · check (the ordinary writers)',
    low: 'mechanical · io-read · digest',
  }
  const poolBlurb = (p: BullswarmPool) => {
    const meter = p.usedPct !== null && p.elapsedPct !== null ? `${String(Math.round(p.usedPct))}% used of ${String(Math.round(p.elapsedPct))}% elapsed` : 'no meter'
    const window = p.pacingWindow === 'monthly' ? 'monthly' : p.pacingWindow === 'weekly' ? 'weekly' : p.pacingWindow ?? ''
    return [window ? `${window} window` : '', meter, p.quarantine ? 'quarantined' : '']
      .filter(Boolean)
      .join(' · ')
  }
  rows.push(
    <Text key="x-rungs" wrap="truncate-end">
      <Text bold>Rungs</Text>
      <Text dimColor> · model · reasoning · record, per lane and pool</Text>
    </Text>,
    <Box key="x-rungs-tabs" flexDirection="row" gap={1} flexWrap="nowrap">
      <Button key="rungs-tier" plain label={model.rungsBy === 'tier' ? '[● by lane]' : '[by lane]'} onPress={() => actions.setRungsBy('tier')} />
      <Button key="rungs-pool" plain label={model.rungsBy === 'pool' ? '[● by provider]' : '[by provider]'} onPress={() => actions.setRungsBy('pool')} />
    </Box>,
  )
  const group = (key: string, title: string, blurb: string) => [
    <Text key={`${key}-gap`}> </Text>,
    <Text key={`${key}-title`} wrap="truncate-end">
      <Text bold>{title}</Text>
      <Text dimColor> · {blurb}</Text>
    </Text>,
  ]
  if (model.rungsBy === 'tier') {
    for (const t of tiers) {
      const mine = enabled
        .map(p => ({ p, r: model.rungs.find(x => x.pool === p.name && x.tier === t) }))
        .filter((x): x is { p: BullswarmPool; r: BullswarmRung } => !!x.r?.model)
      if (!mine.length) continue
      rows.push(...group(`x-lane-${t}`, t, laneBlurb[t] ?? ''))
      for (const { p, r } of mine) rows.push(...rungRow(`x-rung-${t}-${p.name}`, '', nameOf(p.name), r))
    }
  } else {
    for (const p of enabled) {
      const mine = tiers
        .map(t => ({ t, r: model.rungs.find(x => x.pool === p.name && x.tier === t) }))
        .filter((x): x is { t: string; r: BullswarmRung } => !!x.r?.model)
      if (!mine.length) continue
      rows.push(...group(`x-pool-${p.name}`, nameOf(p.name), poolBlurb(p)))
      for (const { t, r } of mine) rows.push(...rungRow(`x-rung-${p.name}-${t}`, '', t, r))
    }
  }
  if (!model.rungs.length) rows.push(<Text key="x-rungs-none" dimColor>  reading rungs…</Text>)
  return rows
}
