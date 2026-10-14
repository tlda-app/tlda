/**
 * Gate on the stroke tools for the two-finger shape gesture. Skip: "write through
 * on the docview shape which still two finger move and resizes" (chat id
 * 9330268). With the draw or highlight tool active, two fingers on the docview
 * neither move nor resize it. Other fleet shapes keep the gesture.
 */
export function twoFingerShapeGestureSuppressed(shapeType: string, toolId: string): boolean {
  return shapeType === 'fleet-docview' && (toolId === 'draw' || toolId === 'highlight')
}
