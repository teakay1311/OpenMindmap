/** A geometry failure is recoverable with a temporary layout; other errors are not. */
export class GeometryError extends Error {
  constructor(where: string) {
    super(`Không thể biểu diễn hình học hữu hạn (${where}). Hãy giảm khoảng cấp hoặc kiểm tra tọa độ.`)
    this.name = 'GeometryError'
  }
}

export function assertFiniteNumbers(where: string, ...values: number[]): void {
  if (!values.every(Number.isFinite)) throw new GeometryError(where)
}

export function assertFiniteBox(b: { x: number; y: number; w: number; h: number }, where: string): void {
  assertFiniteNumbers(where, b.x, b.y, b.w, b.h, b.x + b.w, b.y + b.h)
}

/** Generated paths may use scientific notation for large finite coordinates. */
export function pathNumbers(d: string): number[] {
  if (/NaN|Infinity/.test(d)) throw new GeometryError('đường nối')
  const values = (d.match(/[-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number)
  if (!values.every(Number.isFinite)) throw new GeometryError('đường nối')
  return values
}
