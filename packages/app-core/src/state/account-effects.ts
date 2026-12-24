/** Serializes account-scoped local preference writes with account transitions.
 * Network directory lookups remain outside the queue. */
export class AccountEffects {
  private tail: Promise<unknown> = Promise.resolve()
  private generation = 0
  private changes = 0
  private members: Set<string> | undefined
  private readonly forgotten = new Set<string>()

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
