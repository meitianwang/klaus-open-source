export type CatalogChannel = 'session:list' | 'session:list-archived'
export interface CatalogHost { id: string; status: string; connected?: boolean; features: Record<string, unknown> }
export interface CatalogChange {
  accountId: string | null
  epoch: number
  channel: CatalogChannel
  hostId: string
  rows: any[]
  status: 'updated' | 'failed'
  error?: string
}
interface Dependencies {
  discover(signal: AbortSignal): Promise<{ accountId: string | null; hosts: CatalogHost[] }>
  read(hostId: string, channel: CatalogChannel, signal: AbortSignal): Promise<any[]>
  change(event: CatalogChange): void
  status(hostId: string, error: string): void
}

/** Keep local navigation independent of bounded remote catalog refreshes while retaining cached offline rows. */
export class DeviceSessionCatalog {
  private accountId: string | null | undefined
  private epoch = 0
  private caches = new Map<CatalogChannel, Map<string, any[]>>()
  private cursors = new Map<CatalogChannel, number>()
  private lastRefresh = new Map<CatalogChannel, number>()
  private cycles = new Map<CatalogChannel, { controller: AbortController; settled: Promise<void>; started: number }>()
  constructor(private readonly deps: Dependencies, private readonly budgetMs = 8000, private readonly now = () => Date.now()) {}

  setAccount(accountId: string | null): void {
    if (this.accountId === undefined) this.accountId = accountId
    else if (this.accountId !== accountId) this.reset(accountId)
  }

  /** Hydrate persisted remote session snapshots immediately at cold start without waiting for network I/O. */
  seed(accountId: string | null, byChannel: Partial<Record<CatalogChannel, Record<string, any[]>>>): void {
    this.setAccount(accountId)
    for (const channel of ['session:list', 'session:list-archived'] as const) {
      const hostMap = byChannel[channel]
      if (!hostMap) continue
      const cache = this.caches.get(channel) || new Map<string, any[]>()
      this.caches.set(channel, cache)
      let changedAny = false
      for (const [hostId, rows] of Object.entries(hostMap)) {
        if (!Array.isArray(rows) || cache.has(hostId)) continue
        cache.set(hostId, rows)
        changedAny = true
      }
      if (changedAny) {
        this.deps.change({ accountId: this.accountId ?? null, epoch: this.epoch, channel, hostId: '', rows: this.snapshot(channel).rows, status: 'updated' })
      }
    }
  }

  upsertSession(channel: CatalogChannel, hostId: string, row: any): void {
    if (!hostId || !row?.id) return
    const cache = this.caches.get(channel) || new Map<string, any[]>()
    this.caches.set(channel, cache)
    const existing = cache.get(hostId) || []
    const next = [row, ...existing.filter(item => item?.id !== row.id)]
    cache.set(hostId, next)
    this.deps.change({ accountId: this.accountId ?? null, epoch: this.epoch, channel, hostId, rows: next, status: 'updated' })
  }

  evictHost(hostId: string): void {
    if (!hostId) return
    for (const channel of ['session:list', 'session:list-archived'] as const) {
      const cache = this.caches.get(channel)
      if (!cache?.has(hostId)) continue
      cache.delete(hostId)
      this.deps.change({ accountId: this.accountId ?? null, epoch: this.epoch, channel, hostId, rows: [], status: 'updated' })
    }
  }

  reset(accountId: string | null): void {
    this.accountId = accountId; this.epoch++
    for (const cycle of this.cycles.values()) cycle.controller.abort()
    this.cycles.clear(); this.caches.clear(); this.lastRefresh.clear(); this.cursors.clear()
  }

  snapshot(channel: CatalogChannel): { accountId: string | null; epoch: number; rows: any[] } {
    return { accountId: this.accountId ?? null, epoch: this.epoch, rows: [...(this.caches.get(channel)?.values() || [])].flat() }
  }

  refresh(channel: CatalogChannel, force = false): void {
    if (!force && this.now() - (this.lastRefresh.get(channel) ?? -Infinity) < 15_000) return
    const previous = this.cycles.get(channel)
    if (previous && (!force || this.now() - previous.started < 1000)) return
    previous?.controller.abort()
    const controller = new AbortController(), revision = this.epoch
    const cycle = { controller, settled: Promise.resolve(), started: this.now() }
    this.cycles.set(channel, cycle); this.lastRefresh.set(channel, cycle.started)
    cycle.settled = this.run(channel, controller, revision).finally(() => {
      if (this.cycles.get(channel) === cycle) this.cycles.delete(channel)
    })
    void cycle.settled.catch(() => {})
  }

  async idle(): Promise<void> { await Promise.allSettled([...this.cycles.values()].map(cycle => cycle.settled)) }

  private async run(channel: CatalogChannel, controller: AbortController, revision: number): Promise<void> {
    const timer = setTimeout(() => controller.abort('catalog_budget'), this.budgetMs)
    try { await this.runCycle(channel, controller, revision) } finally { clearTimeout(timer) }
  }

  private owned<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = () => { signal.removeEventListener('abort', cancel); reject(new Error('The computer catalog refresh was cancelled or timed out.')) }
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      operation.then(value => { signal.removeEventListener('abort', cancel); resolve(value) }, error => { signal.removeEventListener('abort', cancel); reject(error) })
    })
  }

  private async runCycle(channel: CatalogChannel, controller: AbortController, revision: number): Promise<void> {
    let catalog: Awaited<ReturnType<Dependencies['discover']>>
    try { catalog = await this.owned(this.deps.discover(controller.signal), controller.signal) }
    catch (error) {
      if (this.epoch !== revision || controller.signal.aborted && controller.signal.reason !== 'catalog_budget') return
      const message = error instanceof Error ? error.message : String(error)
      this.deps.change({ accountId: this.accountId ?? null, epoch: revision, channel, hostId: '', rows: this.snapshot(channel).rows, status: 'failed', error: message })
      return
    }
    if (controller.signal.aborted || this.epoch !== revision) return
    this.setAccount(catalog.accountId)
    if (controller.signal.aborted || this.epoch !== revision) return
    if (catalog.accountId !== this.accountId) { this.reset(catalog.accountId); this.refresh(channel); return }
    const cache = this.caches.get(channel) || new Map<string, any[]>()
    this.caches.set(channel, cache)
    const connectedHosts = catalog.hosts.filter(host => host.connected !== false)
    const allowed = new Set(connectedHosts.map(host => host.id))
    // Evict devices removed from the account or disconnected on this computer;
    // connected offline computers keep their cached conversations visible.
    for (const id of cache.keys()) if (!allowed.has(id)) {
      cache.delete(id)
      this.deps.change({ accountId: this.accountId ?? null, epoch: revision, channel, hostId: id, rows: [], status: 'updated' })
    }
    const available = connectedHosts.filter(host => host.status === 'online' && host.features.desktopSessions === 1).slice(0, 64)
    if (!available.length) return
    const start = (this.cursors.get(channel) || 0) % Math.max(1, available.length)
    const hosts = [...available.slice(start), ...available.slice(0, start)]
    let index = 0
    const worker = async () => {
      while (!controller.signal.aborted && this.epoch === revision && index < hosts.length) {
        const host = hosts[index++]!
        this.cursors.set(channel, (start + index) % hosts.length)
        try {
          const rows = await this.owned(this.deps.read(host.id, channel, controller.signal), controller.signal)
          if (controller.signal.aborted || this.epoch !== revision) continue
          if (!Array.isArray(rows)) throw new Error('The computer returned an invalid conversation catalog.')
          const changed = JSON.stringify(cache.get(host.id)) !== JSON.stringify(rows)
          cache.set(host.id, rows)
          if (changed) this.deps.change({ accountId: this.accountId ?? null, epoch: revision, channel, hostId: host.id, rows, status: 'updated' })
        } catch (error) {
          if (this.epoch !== revision) continue
          const message = error instanceof Error ? error.message : String(error)
          this.deps.status(host.id, message)
          this.deps.change({ accountId: this.accountId ?? null, epoch: revision, channel, hostId: host.id, rows: cache.get(host.id) || [], status: 'failed', error: message })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, hosts.length) }, worker))
  }
}
