/**
 * What a Dashboard card shows in place of its number. The page paints as soon as the session answers, so a card whose
 * figure is still on its way must say so instead of showing a zero: it is `waiting` (the number shimmers), and `failed`
 * only when its own read failed (a dash). A card counted from the workspace snapshot (Clients, Jobs, Email in Data Bank)
 * has no figure until that snapshot has landed, because the empty collections before it would read as "0".
 */
export type CardFigure = { state: 'ready'; value: number } | { state: 'waiting' } | { state: 'failed' }

export function cardFigure(value: number | null | undefined, options: { fromWorkspace: boolean; workspaceLoaded: boolean; failed: boolean }): CardFigure {
  const settled = !options.fromWorkspace || options.workspaceLoaded
  if (settled && typeof value === 'number') return { state: 'ready', value }
  return options.failed ? { state: 'failed' } : { state: 'waiting' }
}
