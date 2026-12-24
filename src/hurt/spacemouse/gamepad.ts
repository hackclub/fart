import * as THREE from 'three'
import type { Motion } from './view'

// Logitech sold 3Dconnexion's older devices under its own vendor number, beside ordinary gamepads.
const CONNEXION = '256f'
const LOGITECH = '046d'
const LOGITECH_SPACE_MICE = ['c603', 'c605', 'c606', 'c621', 'c623', 'c625', 'c626', 'c627', 'c628', 'c629', 'c62b']
const REST = 0.001
const FIT_BUTTON = 1

const MOVE = { light: 0.9, firm: 3.6 }
const ZOOM = { light: 1.4, firm: 4.1 }
const TURN = { light: 2.3, firm: 6.8 }

export function findGamepad(): Gamepad | null {
  try {
    return navigator.getGamepads().find((pad) => pad?.connected && pad.axes.length >= 6 && isSpaceMouse(pad.id)) ?? null
  } catch {
    return null
  }
}

function isSpaceMouse(id: string) {
  const ids =
    /vendor:\s*([0-9a-f]{4})\s+product:\s*([0-9a-f]{4})/i.exec(id) ?? /^([0-9a-f]{1,4})-([0-9a-f]{1,4})-/i.exec(id)
  if (!ids) return false
  const [vendor, product] = ids.slice(1).map((value) => value.toLowerCase().padStart(4, '0'))
  return vendor === CONNEXION || (vendor === LOGITECH && LOGITECH_SPACE_MICE.includes(product))
}

// Light pushes stay slow enough to place a model, and firm ones cross it quickly.
function speed(value: number, { light, firm }: { light: number; firm: number }) {
  const push = Math.min(1, Math.abs(value))
  return push < REST ? 0 : Math.sign(value) * (light * push ** 0.65 + firm * push ** 3)
}

// The device's own axes are x right, y towards the person and z down.
export function readMotion({ axes }: Gamepad): Motion {
  return {
    move: new THREE.Vector3(speed(axes[0], MOVE), -speed(axes[2], MOVE), speed(axes[1], ZOOM)),
    turn: new THREE.Vector3(speed(axes[3], TURN), -speed(axes[5], TURN), speed(axes[4], TURN)),
  }
}

export function pushOf({ axes }: Gamepad) {
  return Math.max(...axes.slice(0, 6).map(Math.abs))
}

export function fitPressed({ buttons }: Gamepad) {
  return buttons[FIT_BUTTON]?.pressed ?? false
}
