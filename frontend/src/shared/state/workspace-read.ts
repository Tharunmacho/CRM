import { ApiError, takeEarlyRead } from '@/shared/api/client'
import { readDesk } from '@/shared/api/desk-read'
import type { User } from '@/shared/model/types'
import type { Bootstrap } from './crm-store'
import { expandDesk, type DeskWire } from './desk-wire'

export type WorkspaceSnapshot = { desk: Bootstrap; revision?: string }
export class WorkspaceIdentityChanged extends Error {
  constructor() { super('Your signed-in account changed. Reopen your workspace to continue.') }
}
const deskPath = '/bootstrap?compact=true&slim=true'

async function readWorkspaceSnapshot(signal: AbortSignal, early: boolean, previous: WorkspaceSnapshot | null) {
  const started = early ? await takeEarlyRead<Bootstrap & DeskWire>('desk', deskPath, signal) : null
  signal.throwIfAborted()
  const answer = started ? { same: false as const, payload: started }
    : await readDesk<Bootstrap & DeskWire>(deskPath, { signal, revision: previous?.revision })
  if (answer.same && previous?.revision) return previous
  if (answer.same || !answer.payload?.me?.id || !Array.isArray(answer.payload.candidates)) {
    throw new ApiError(502, 'The server returned an invalid workspace response.')
  }
  return expandDesk(answer.payload)
}

/** Start the transfer immediately, but release its result only to the session that owns it. */
export async function readConfirmedWorkspace({ signal, early, previous, identity, checked }: {
  signal: AbortSignal
  early: boolean
  previous: WorkspaceSnapshot | null
  identity: () => User | null
  checked?: Promise<void>
}): Promise<WorkspaceSnapshot> {
  let snapshot: WorkspaceSnapshot
  try {
    snapshot = await readWorkspaceSnapshot(signal, early, previous)
  } finally {
    // A fast workspace failure (including a 401) must also wait for the session decision.
    await checked
    signal.throwIfAborted()
  }
  const matches = (owner: User) => {
    const user = identity()
    return user !== null && owner.id === user.id && owner.role === user.role
  }
  if ((checked || early) && identity() && !matches(snapshot.desk.me)) {
    // An account switch may have overtaken the speculative read. Retry with the current cookie and no ETag.
    try {
      snapshot = await readWorkspaceSnapshot(signal, false, null)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ApiError && error.isUnauthorised) throw error
      throw new WorkspaceIdentityChanged()
    }
  }
  if (!matches(snapshot.desk.me)) throw new WorkspaceIdentityChanged()
  return snapshot
}
