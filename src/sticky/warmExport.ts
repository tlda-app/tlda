/**
 * Embed every snapshot of a marked-PDF section once, before its first tile is rendered.
 *
 * The embed is one CPU-bound pass over the whole page whose time grows with host load. Run
 * inside the first tile it counts against that tile's 60 s export deadline and fails a healthy
 * export on a busy host; run here it has the embed's own budget (embedBudget.ts), and the
 * tiles that follow only rasterize.
 */
export interface WarmShapeUtil {
  warmExport?: (shape: unknown, options: { strict: boolean; signal?: AbortSignal }) => Promise<void>
}

export async function warmSnapshotEmbeds(
  editor: { getShapeUtil: (shape: never) => unknown },
  shapes: readonly unknown[],
  signal?: AbortSignal,
): Promise<void> {
  for (const shape of shapes) {
    const util = editor.getShapeUtil(shape as never) as WarmShapeUtil
    await util.warmExport?.(shape, { strict: true, signal })
    signal?.throwIfAborted()
  }
}
