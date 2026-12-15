/** Identity and session captured with a board intent. A later session cannot replay it. */
export type DeliverySession = { readonly owner: string; readonly epoch: number }

type ScopeDeliver = (workspaceId: string, changed: boolean) => Promise<void>

type ReplicaDeliveryHost = {
  capture(): DeliverySession
  matches(session: DeliverySession): boolean
  accessReserved(): boolean
  canStart(duringAction: boolean): boolean
  activeWorkspaceId(): string
  workspaceJobs(session: DeliverySession): readonly WorkspaceDeliveryJob[]
  backgroundJobs(session: DeliverySession): readonly DeliveryJob[]
  prepare(): Promise<void>
  reload(session: DeliverySession): Promise<void>
  provision(session: DeliverySession): Promise<string[]>
  catchingUp(): boolean
  begin(boardOnly: boolean): void
  end(): void
  report(failures: readonly string[], boardOnly: boolean): void
  fail(cause: unknown, session: DeliverySession): void
  afterFullPass(session: DeliverySession): Promise<void>
}

export type DeliveryJob = {
  key: string
  available(): boolean
  needsRetry(): boolean
  run(current: () => boolean): Promise<string | undefined>
  workspaceId?: string
}

type WorkspaceDeliveryJob = DeliveryJob & { workspaceId: string; selectable: boolean }

type RunningScopes = { deliverBoard: ScopeDeliver; retry: () => void }
type ScopeTask = { key: string; run: () => Promise<void>; settle: PromiseWithResolvers<void> }
type ScopeScheduler = ReturnType<typeof createScopeScheduler>
type PassContext = {
  host: ReplicaDeliveryHost
  canContinue(): boolean
  scheduler: ScopeScheduler
  requested: Set<string>
  changed: Set<string>
  backgroundTurn: { n: number }
  bindScopes(scopes: RunningScopes): void
}

/** Prioritize selected workspaces and serialize each job key within the current session. */
export function createReplicaDelivery(host: ReplicaDeliveryHost, backgroundLimit: number) {
  const scheduler = createScopeScheduler(backgroundLimit)
  const followUp = createReplicationFollowUp()
  const requested = new Set<string>()
  const changed = new Set<string>()
  const backgroundTurn = { n: 0 }
  let pending: DeliverySession | undefined
  let running: Promise<void> | undefined
  let scopes: RunningScopes | undefined
  const pass = (session: DeliverySession, duringAction: boolean): PassContext => ({
    host, scheduler, requested, changed, backgroundTurn, bindScopes: active => { scopes = active },
    canContinue() {
      if (!host.matches(session)) return false
      if (duringAction || !host.accessReserved()) return true
      followUp.request()
      return false
    },
  })

  function note(workspaceId: string, didChange: boolean) {
    const session = host.capture()
    if (pending && (pending.owner !== session.owner || pending.epoch !== session.epoch)) {
      requested.clear()
      changed.clear()
    }
    pending = session
    requested.add(workspaceId)
    if (didChange) changed.add(workspaceId)
  }

  function retire() {
    pending = undefined
    requested.clear()
    changed.clear()
    followUp.reset()
  }

  function deliverBoard(intent: { workspaceId: string; changed: boolean }): Promise<void> {
    if (!intent.workspaceId) return deliverFull(false)
    if (host.accessReserved()) {
      note(intent.workspaceId, intent.changed)
      return Promise.resolve()
    }
    if (scopes) return scopes.deliverBoard(intent.workspaceId, intent.changed)
    note(intent.workspaceId, intent.changed)
    releaseReservation()
    return running ?? Promise.resolve()
  }

  function deliverFull(duringAction = false, refreshWorkspaceId?: string) {
    if (refreshWorkspaceId && running) {
      if (scopes && !host.accessReserved()) {
        // The current pass tracks and reports this newly scheduled scope read.
        void scopes.deliverBoard(refreshWorkspaceId, true).catch(() => undefined)
      } else note(refreshWorkspaceId, true)
    }
    if (!duringAction && !host.accessReserved()) scopes?.retry()
    return start(duringAction, "full")
  }

  async function checkBoardDuringManualSync(workspaceId: string): Promise<void> {
    if (!running || !workspaceId) return
    const session = host.capture()
    const scoped = pass(session, true)
    await host.prepare()
    if (!scoped.canContinue()) return
    const failures: string[] = []
    const jobs = host.workspaceJobs(session).filter(job => job.workspaceId === workspaceId && job.selectable)
    await Promise.all(jobs.map(job => enqueueBinding(scoped, failures, session, job, false, true)))
    if (scoped.canContinue() && failures.length) host.report(failures, true)
  }

  function releaseReservation() {
    if (running || !host.canStart(false)) return
    if (followUp.takeRequest()) {
      void start(false, "full")
      return
    }
    const session = pending
    if (!session || requested.size === 0 || !host.matches(session)) {
      if (session && !host.matches(session)) retire()
      return
    }
    void start(false, "board")
  }

  function start(duringAction: boolean, mode: "board" | "full"): Promise<void> {
    if (running) {
      if (mode === "full") followUp.request()
      return running
    }
    if (!host.canStart(duringAction)) {
      if (mode === "full") followUp.request()
      return Promise.resolve()
    }
    const boardOnly = mode === "board"
    if (!boardOnly) followUp.takeRequest()
    const session = host.capture()
    host.begin(boardOnly)
    const task = runDeliveryPass(pass(session, duringAction), session, boardOnly).catch(cause => { host.fail(cause, session) }).finally(async () => {
      scopes = undefined
      host.end()
      try {
        // Keep the reservation through the caller's post-pass checks.
        if (!boardOnly && host.matches(session)) await host.afterFullPass(session)
      } finally {
        running = undefined
        if (host.matches(session)) {
          if (followUp.next(!boardOnly && host.catchingUp())) followUp.request()
          releaseReservation()
        }
      }
    })
    running = task
    return task
  }

  return { deliverBoard, deliverFull, checkBoardDuringManualSync, releaseReservation, retire, currentPass: () => running ?? Promise.resolve() }
}

async function runDeliveryPass(pass: PassContext, session: DeliverySession, boardOnly: boolean) {
  const { host } = pass
  if (!pass.canContinue()) return
  await host.prepare()
  if (!pass.canContinue()) return
  if (!boardOnly && host.workspaceJobs(session).length + host.backgroundJobs(session).length === 0) await host.reload(session)
  if (!pass.canContinue()) return
  const failures: string[] = []
  const started = new Set<string>()
  const inflight = new Set<Promise<void>>()
  const enqueue = (job: DeliveryJob, background: boolean, follow = false) => {
    started.add(job.key)
    return rememberScope(inflight, enqueueBinding(pass, failures, session, job, background, follow))
  }
  const followIds = new Set(pass.changed)
  const foreground = new Set(boardOnly ? pass.requested : [host.activeWorkspaceId(), ...pass.requested])
  pass.requested.clear()
  pass.changed.clear()
  const queueBoard = (job: WorkspaceDeliveryJob, background: boolean, follow = followIds.has(job.workspaceId)) =>
    enqueue(job, background, follow)
  pass.bindScopes({
    async deliverBoard(workspaceId, didChange) {
      if (!host.matches(session)) return
      foreground.add(workspaceId)
      if (didChange) followIds.add(workspaceId)
      const jobs = host.workspaceJobs(session).filter(job => job.workspaceId === workspaceId && job.selectable)
      await Promise.all(jobs.map(job => queueBoard(job, false, didChange)))
    },
    retry() {
      if (!pass.canContinue()) return
      for (const job of [...host.workspaceJobs(session), ...host.backgroundJobs(session)]) {
        // Join any running retry. Leave scopes the pass has not reached in their original order.
        if (!started.has(job.key) || !job.needsRetry()) continue
        const background = job.workspaceId === undefined || !foreground.has(job.workspaceId)
        void enqueue(job, background)
      }
    },
  })
  const installed = host.workspaceJobs(session)
  const activeTasks = installed.filter(config => foreground.has(config.workspaceId))
    .map(config => queueBoard(config, false))
  const otherTasks = boardOnly ? [] : rotateBackground(installed.filter(config => !foreground.has(config.workspaceId)), pass.backgroundTurn.n++)
    .map(config => queueBoard(config, true))
  if (!boardOnly) await provisionFirst(pass, session, failures, activeTasks, otherTasks)
  const backgroundTasks = boardOnly || !pass.canContinue() ? [] : host.backgroundJobs(session).map(job => enqueue(job, true))
  await Promise.all([...activeTasks, ...otherTasks, ...backgroundTasks])
  await drainScopes(inflight)
  if (!pass.canContinue()) return
  if (boardOnly) {
    host.report(failures, true)
    return
  }
  await host.reload(session)
  if (!pass.canContinue()) return
  const appeared = host.workspaceJobs(session).filter(job => !started.has(job.key))
  await Promise.all(appeared.map(config => queueBoard(config, !foreground.has(config.workspaceId))))
  await drainScopes(inflight)
  if (!pass.canContinue()) return
  host.report(failures, false)
}

function enqueueBinding(pass: PassContext, failures: string[], session: DeliverySession, job: DeliveryJob,
  background: boolean, follow = false) {
  const current = () => pass.host.matches(session) && job.available()
  return pass.scheduler.enqueue(job, background, async () => {
    if (!current()) return
    if (!pass.canContinue()) {
      if (follow && job.workspaceId) pass.changed.add(job.workspaceId)
      return
    }
    const message = await job.run(current)
    if (message) failures.push(message)
  }, follow)
}

async function provisionFirst(pass: PassContext, session: DeliverySession, failures: string[], active: Promise<void>[], other: Promise<void>[]) {
  if (!pass.canContinue()) return
  try { failures.push(...await pass.host.provision(session)) }
  catch (cause) {
    await Promise.allSettled([...active, ...other])
    throw cause
  }
}

/** Drop a finished read immediately so one stalled binding cannot retain every later board. */
function rememberScope(inflight: Set<Promise<void>>, task: Promise<void>) {
  if (inflight.has(task)) return task
  inflight.add(task)
  void task.then(() => { inflight.delete(task) }, () => { inflight.delete(task) })
  return task
}

async function drainScopes(inflight: Set<Promise<void>>) {
  while (inflight.size) await Promise.all([...inflight])
}

function rotateBackground<T>(items: T[], turn: number): T[] {
  if (items.length < 2) return items
  const offset = turn % items.length
  return [...items.slice(offset), ...items.slice(0, offset)]
}

/** A queued binding can move ahead of blocked background work. One newer read waits; a selection joins the current read. */
function createScopeScheduler(limit: number) {
  const scheduled = new Map<string, ScopeTask>()
  const followUp = new Map<string, () => Promise<void>>()
  const waiting: ScopeTask[] = []
  let active = 0
  function start(task: ScopeTask, background: boolean) {
    if (background) active += 1
    void (async () => {
      let failure: unknown
      const once = async (run: () => Promise<void>) => {
        try { await run() } catch (cause) { failure = cause }
      }
      try {
        await once(task.run)
        for (;;) {
          const next = followUp.get(task.key)
          if (!next) break
          followUp.delete(task.key)
          failure = undefined
          await once(next)
        }
        if (failure) task.settle.reject(failure)
        else task.settle.resolve()
      } finally {
        scheduled.delete(task.key)
        if (background) active -= 1
        while (active < limit && waiting.length) start(waiting.shift()!, true)
      }
    })()
  }
  return {
    enqueue({ key }: DeliveryJob, background: boolean, run: () => Promise<void>, follow: boolean): Promise<void> {
      const existing = scheduled.get(key)
      if (existing) return replaceScheduled(existing, waiting, followUp, start, background, follow, run)
      const settle = Promise.withResolvers<void>()
      const task = { key, run, settle }
      scheduled.set(key, task)
      if (background && active >= limit) waiting.push(task)
      else start(task, background)
      return settle.promise
    },
  }
}

function replaceScheduled(existing: ScopeTask, waiting: ScopeTask[], followUp: Map<string, () => Promise<void>>,
  start: (task: ScopeTask, background: boolean) => void, background: boolean, follow: boolean, run: () => Promise<void>) {
  const index = waiting.indexOf(existing)
  if (index >= 0) {
    existing.run = run
    if (!background || follow) {
      waiting.splice(index, 1)
      start(existing, false)
    }
  } else if (follow) followUp.set(existing.key, run)
  return existing.settle.promise
}

/** Coalesce requests during a pass and bound retries until the next external trigger. */
export function createReplicationFollowUp() {
  let requested = false, retries = 0
  function takeRequest(): boolean {
    const queued = requested
    requested = false
    return queued
  }
  return {
    request: () => { requested = true },
    takeRequest,
    reset: () => { requested = false; retries = 0 },
    next(catchingUp: boolean): boolean {
      const retry = takeRequest() || (catchingUp && retries < 2)
      retries = catchingUp && retry ? retries + 1 : 0
      return retry
    },
  }
}
