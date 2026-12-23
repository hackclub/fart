import type { OcctMesh } from '../occt'

export type Matrix = ArrayLike<number>

export function multiply(a: Matrix, b: Matrix) {
  const out = new Float64Array(16)
  for (let column = 0; column < 4; column++)
    for (let row = 0; row < 4; row++)
      for (let k = 0; k < 4; k++) out[column * 4 + row] += a[k * 4 + row] * b[column * 4 + k]
  return out
}

export function scaledMove(matrix: Matrix, scale: number) {
  const out = Float64Array.from(matrix)
  for (let k = 12; k < 15; k++) out[k] *= scale
  return out
}

const isIdentity = (m: Matrix) => Array.from(m).every((value, i) => value === (i % 5 === 0 ? 1 : 0))

function turned(values: ArrayLike<number>, m: Matrix, [x, y, z]: number[]) {
  const out = new Float32Array(values.length)
  for (let i = 0; i < values.length; i += 3) {
    const [a, b, c] = [values[i], values[i + 1], values[i + 2]]
    out[i] = m[0] * a + m[4] * b + m[8] * c + x
    out[i + 1] = m[1] * a + m[5] * b + m[9] * c + y
    out[i + 2] = m[2] * a + m[6] * b + m[10] * c + z
  }
  return out
}

export function placedMesh(mesh: OcctMesh, matrix: Matrix): OcctMesh {
  if (isIdentity(matrix)) return mesh
  const { position, normal } = mesh.attributes
  return {
    ...mesh,
    attributes: {
      position: { array: turned(position.array, matrix, [matrix[12], matrix[13], matrix[14]]) },
      normal: normal && { array: turned(normal.array, matrix, [0, 0, 0]) },
    },
  }
}
