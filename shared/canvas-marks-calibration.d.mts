export type CalibrationPoint = { x: number; y: number }
export type CalibrationCircle = { cx: number; cy: number; r?: number }
export type CalibrationFit = { ax: number; bx: number; ay: number; by: number }

export function parseGuidePoints(raw: string | null | undefined): CalibrationPoint[]
export function clusterAxis(values: number[], k: number, axis: 'x' | 'y'): number[]
export function calibrateFromLattice(circles: CalibrationCircle[], guides: CalibrationPoint[]): CalibrationFit
