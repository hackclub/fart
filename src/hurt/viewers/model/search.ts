import { BufferAttribute, BufferGeometry } from 'three'
import { MeshBVH, type SerializedBVH } from 'three-mesh-bvh'
import { transferablesOf } from '../../core/workers'

export function searchTree(geometry: BufferGeometry) {
  return new MeshBVH(geometry, { indirect: true })
}

export async function buildSearchTree({ position, index }: Record<string, unknown>) {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(position as Float32Array, 3))
  if (index) geometry.setIndex(new BufferAttribute(index as Uint32Array, 1))
  const result = { ...MeshBVH.serialize(searchTree(geometry), { cloneBuffers: false }), index: null }
  return { result, transfer: transferablesOf(result) }
}

export function openSearchTree(tree: SerializedBVH, geometry: BufferGeometry) {
  return MeshBVH.deserialize(tree, geometry, { setIndex: false })
}
