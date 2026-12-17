/** Identity and session captured for delivery. A later session cannot replay it. */
export type DeliverySession = { readonly owner: string; readonly epoch: number }

type ReplicaDeliveryHost = {
  capture(): DeliverySession
  matches(session: DeliverySession): boolean
  accessReserved(): boolean
  canStart(duringAction: boolean): boolean
  backgroundJobs(session: DeliverySession): readonly DeliveryJob[]
  prepare(): Promise<void>
  reload(session: DeliverySession): Promise<void>
  provision(session: DeliverySession): Promise<string[]>
  catchingUp(): boolean
  begin(): void
  end(): void
  report(failures: readonly string[]): void
  fail(cause: unknown, session: DeliverySession): void
}

export type DeliveryJob = {
  key: string
  available(): boolean
  run(current: () => boolean): Promise<string | undefined>
}

type ScopeTask = { key: string; run: () => Promise<void>; settle: PromiseWithResolvers<void> }
/** Serialize Identity delivery within the current session. */
export function createReplicaDelivery(host: ReplicaDeliveryHost, backgroundLimit: number) {
  const scheduler = createScopeScheduler(backgroundLimit)
  const followUp = createReplicationFollowUp()
  let running: Promise<void> | undefined

  function retire() {
    followUp.reset()
  }

  function canRun(session: DeliverySession, duringAction: boolean) {
    if (!host.matches(session)) return false
    if (duringAction || !host.accessReserved()) return true
    followUp.request()
    return false
  }

  function submit(session: DeliverySession, duringAction: boolean, failures: string[],
    job: DeliveryJob) {
    const current = () => host.matches(session) && job.available()
    return scheduler.enqueue(job, async () => {
      if (!current()) return
      if (!canRun(session, duringAction)) {
        return
      }
      const message = await job.run(current)
      if (message) failures.push(message)
    })
  }

  function deliverFull(duringAction = false) {
    return start(duringAction)
  }

  function releaseReservation() {
    if (running || !host.canStart(false)) return
    if (followUp.takeRequest()) {
      void start(false)
    }
  }

  async function runPass(session: DeliverySession, duringAction: boolean) {
    const live = () => canRun(session, duringAction)
    if (!live()) return
    await host.prepare()
    if (!live()) return
    if (host.backgroundJobs(session).length === 0) await host.reload(session)
    if (!live()) return

    const failures: string[] = []
    const inflight = new Set<Promise<void>>()
    let failure: { cause: unknown } | undefined
    function enqueue(job: DeliveryJob) {
      const task = submit(session, duringAction, failures, job)
      if (inflight.has(task)) return task
      inflight.add(task)
      void task.then(() => inflight.delete(task), cause => {
        inflight.delete(task)
        failure ??= { cause }
      })
      return task
    }
    async function drain() {
      while (inflight.size) await Promise.allSettled(inflight)
      if (failure) throw failure.cause
    }
    try {
      if (live()) failures.push(...await host.provision(session))
      if (live()) for (const job of host.backgroundJobs(session)) void enqueue(job)
      await drain()
      if (!live()) return
      await host.reload(session)
      if (!live()) return
      await drain()
      if (live()) host.report(failures)
    } catch (cause) {
      await Promise.allSettled(inflight)
      throw cause
    }
  }

  function start(duringAction: boolean): Promise<void> {
    if (running || !host.canStart(duringAction)) {
      followUp.request()
      return running ?? Promise.resolve()
    }
    followUp.takeRequest()
    const session = host.capture()
    host.begin()
    const task = runPass(session, duringAction).catch(cause => { host.fail(cause, session) }).finally(async () => {
      host.end()
      running = undefined
      if (host.matches(session)) {
        if (followUp.next(host.catchingUp())) followUp.request()
        releaseReservation()
      }
    })
    running = task
    return task
  }

  return { deliverFull, releaseReservation, retire, currentPass: () => running ?? Promise.resolve() }
}

/** Bound concurrent Identity requests and join an existing request for the same credential. */
function createScopeScheduler(limit: number) {
  const scheduled = new Map<string, ScopeTask>()
  const waiting: ScopeTask[] = []
  let active = 0
  function start(task: ScopeTask) {
    active += 1
    void (async () => {
      let failure: unknown
      const once = async (run: () => Promise<void>) => {
        try { await run() } catch (cause) { failure = cause }
      }
      try {
        await once(task.run)
        if (failure) task.settle.reject(failure)
        else task.settle.resolve()
      } finally {
        scheduled.delete(task.key)
        active -= 1
        while (active < limit && waiting.length) start(waiting.shift()!)
      }
    })()
  }
  return {
    enqueue({ key }: DeliveryJob, run: () => Promise<void>): Promise<void> {
      const existing = scheduled.get(key)
      if (existing) return existing.settle.promise
      const settle = Promise.withResolvers<void>()
      const task = { key, run, settle }
      scheduled.set(key, task)
      if (active >= limit) waiting.push(task)
      else start(task)
      return settle.promise
    },
  }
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
