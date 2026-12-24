type ShortcutList = 'favorites' | 'recent'

/** Serializes account-scoped local preference writes with account transitions.
 * Network directory lookups remain outside the queue. */
export class AccountEffects {
  private tail: Promise<unknown> = Promise.resolve()
  private generation = 0
  private changes = 0
  private members: Set<string> | undefined
  private readonly forgotten = new Set<string>()
  // A committed workspace deletion updates memory even if SecureStore is
  // temporarily unavailable. Retry those snapshots on a later directory refresh.
  private readonly shortcutCleanup = new Map<ShortcutList, string | undefined>()

  needsShortcutCleanup(list: ShortcutList): boolean { return this.shortcutCleanup.has(list) }

  markShortcutCleanup(list: ShortcutList, error?: string): void {
    this.shortcutCleanup.set(list, error ?? this.shortcutCleanup.get(list))
  }

  completeShortcutCleanup(list: ShortcutList): void { this.shortcutCleanup.delete(list) }

  get shortcutCleanupError(): string | undefined {
    return [...this.shortcutCleanup.values()].find(value => value !== undefined)
  }

  clearShortcutCleanup(): void { this.shortcutCleanup.clear() }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation)
    this.tail = next.catch(() => undefined)
    return next
  }

  beginChange(): void {
    ++this.generation
    ++this.changes
    this.members = undefined
    this.forgotten.clear()
  }

  endChange(): void { --this.changes }

  capture(): () => boolean {
    const generation = this.generation
    const ready = this.changes === 0
    return () => ready && this.changes === 0 && generation === this.generation
  }

  reconcileMembers(ids: readonly string[]): void {
    this.members = new Set(ids)
    this.forgotten.clear()
  }

  forgetMember(id: string): void { this.forgotten.add(id) }

  allowsHost(id: string): boolean { return !this.forgotten.has(id) && (this.members === undefined || this.members.has(id)) }
}
