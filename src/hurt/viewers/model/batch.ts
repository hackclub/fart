import * as THREE from 'three'

// Below this many parts, drawing each one costs less than keeping a second copy of its triangles.
const FEWEST = 4

export interface Slot {
  batch: THREE.BatchedMesh
  instance: number
}

export interface Batchable {
  mesh: THREE.Mesh
  geometry: THREE.BufferGeometry
  assign: (slot: Slot) => void
}

export function batchSurfaces(items: Batchable[]) {
  const groups = new Map<string, Batchable[]>()
  for (const item of items) {
    const material = item.mesh.material as THREE.Material
    if (material.transparent || item.mesh.matrix.determinant() < 0) continue
    const { attributes, index } = item.geometry
    const key = [material.uuid, index ? 'indexed' : '', ...Object.keys(attributes).sort()].join('|')
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return [...groups.values()].flatMap((group) => fill(group, group[0].mesh.material as THREE.Material) ?? [])
}

export function batchLines(items: Batchable[], material: THREE.Material) {
  const batch = fill(items, material)
  return batch && asLines(batch)
}

// The renderer picks what to draw from these flags, and a batch only knows triangles.
export function asLines(batch: THREE.BatchedMesh): THREE.BatchedMesh {
  return Object.assign(batch, { isMesh: false, isLine: true, isLineSegments: true })
}

function fill(items: Batchable[], material: THREE.Material) {
  if (items.length < FEWEST) return null
  const geometries = new Set(items.map((item) => item.geometry))
  let vertices = 0
  let corners = 0
  for (const { attributes, index } of geometries) {
    vertices += attributes.position.count
    corners += index?.count ?? 0
  }
  const batch = new THREE.BatchedMesh(items.length, vertices, corners, material)
  batch.frustumCulled = false
  batch.raycast = () => {}
  const ids = new Map<THREE.BufferGeometry, number>()
  for (const geometry of geometries) ids.set(geometry, batch.addGeometry(geometry))
  for (const item of items) {
    const instance = batch.addInstance(ids.get(item.geometry)!)
    batch.setMatrixAt(instance, item.mesh.matrix)
    item.assign({ batch, instance })
  }
  return batch
}

export function place(slot: Slot | null, matrix: THREE.Matrix4) {
  slot?.batch.setMatrixAt(slot.instance, matrix)
}

export function show(slot: Slot | null, on: boolean) {
  slot?.batch.setVisibleAt(slot.instance, on)
}
