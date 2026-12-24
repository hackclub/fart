import { useSyncExternalStore } from 'react'
import { connectSpaceMouse, onSpaceMouseState, spaceMouseState } from '.'

export default function SpaceMouseButton({ className }: { className: string }) {
  const state = useSyncExternalStore(onSpaceMouseState, spaceMouseState)
  if (state === 'idle') return null
  return (
    <button
      type="button"
      className={className}
      disabled={state === 'connecting'}
      title={
        state === 'missing'
          ? '3DxWare didn’t answer. Check that it is running and that this site may reach apps on your device, then try again.'
          : 'Connect a 3Dconnexion SpaceMouse through 3DxWare. Your browser may ask for permission.'
      }
      onClick={() => void connectSpaceMouse()}
    >
      {state === 'missing' ? 'SpaceMouse not found' : 'SpaceMouse'}
    </button>
  )
}
