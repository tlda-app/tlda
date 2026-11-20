export interface CursorLaserStroke {
  x1: number
  y1: number
  x2: number
  y2: number
  start?: boolean
}

/** Build the static highlight before publishing it to the canvas. */
export function cursorLaserPoints(strokes: CursorLaserStroke[]) {
  const groups: Array<Array<{ x: number; y: number; z: number }>> = []
  for (const stroke of strokes) {
    if (stroke.start || !groups.length) groups.push([])
    const points = groups[groups.length - 1]
    for (let i = 0; i < 5; i++) {
      const t = i / 4
      const point = {
        x: stroke.x1 + (stroke.x2 - stroke.x1) * t,
        y: stroke.y1 + (stroke.y2 - stroke.y1) * t + Math.sin(t * Math.PI) * 1.5,
        z: 0.5,
      }
      const previous = points[points.length - 1]
      // Match ScribbleManager.addPointToSession's distance threshold.
      if (!previous || ((previous.y - point.y) ** 2 + (previous.x - point.x) ** 2) ** 0.5 >= 1) points.push(point)
    }
  }
  return groups
}
