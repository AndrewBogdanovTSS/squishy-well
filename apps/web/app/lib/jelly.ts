import { normalGeometry, positionGeometry, positionLocal, transformNormalToView, vec3 } from 'three/tsl'
import { liveFeel } from '~/config/feel'
import { asFloat, asVec3, type Vec3Node } from './tsl'

/** half the edge of blockGeometry(); the deformation is pinned to its base */
export const BLOCK_HALF = 0.46
const EDGE = BLOCK_HALF * 2

/**
 * The jelly, as a shader. Each block carries three numbers per instance -
 * squash, shear and tilt - and this turns them into a deformed cube.
 *
 * Everything is computed from positionGeometry, the rest shape, never from
 * positionLocal: by the time positionNode runs, three has already folded the
 * instance matrix into positionLocal, and deforming that would bend the block
 * around the middle of the well instead of around its own base.
 *
 * The rules are the ones that make a soft solid read as soft rather than as a
 * cube being scaled:
 *  - the base is pinned. Whatever the block is resting on holds it there, so
 *    it compresses down onto its feet, not towards its centre.
 *  - volume is kept. Squashing by s widens by 1/sqrt(1 - s), and the widening
 *    is weighted to mid-height, so a squashed block bulges at the waist
 *    instead of growing uniformly like a scaled box.
 *  - shear bends. The top lags by shear * u^2, zero slope at the base, so a
 *    sideways shove curves the block rather than skewing it into a rhombus.
 *
 * The normals are corrected analytically - the inverse transpose of this
 * map's Jacobian, minus the small terms - because without it the highlights
 * stay painted on where the faces used to be, and moving highlights are most
 * of what sells a wobble.
 */
export function jellyNodes(jelly: Vec3Node): { positionNode: Vec3Node; normalNode: Vec3Node } {
  const p = positionGeometry
  const squash = asFloat(jelly.x)
  const shear = asFloat(jelly.y)
  const tilt = asFloat(jelly.z)

  // 0 at the base, 1 at the top
  const u = asFloat(p.y.add(BLOCK_HALF).div(EDGE).clamp(0, 1))
  const sy = asFloat(squash.oneMinus().max(0.2))
  const grow = asFloat(sy.inverseSqrt().sub(1))
  // mean of 0.6 + 0.63 sin(pi u) over the height is ~1, so the volume holds
  const waist = asFloat(u.mul(Math.PI).sin().mul(0.63).add(0.6))
  const lateral = asFloat(grow.mul(waist).add(1))
  const lateralDu = asFloat(grow.mul(u.mul(Math.PI).cos().mul(0.63 * Math.PI)))

  const x = asFloat(p.x.mul(lateral).add(shear.mul(u.mul(u))))
  const y = asFloat(p.y.add(BLOCK_HALF).mul(sy).sub(BLOCK_HALF))
  const z = asFloat(p.z.mul(lateral))

  const c = asFloat(tilt.cos())
  const s = asFloat(tilt.sin())
  const deformed = asVec3(vec3(x.mul(c).sub(y.mul(s)), x.mul(s).add(y.mul(c)), z))
  const positionNode = asVec3(positionLocal.add(deformed.sub(p)))

  // J = [[L, b, 0], [0, sy, 0], [0, cz, L]]; J^-T n, scaled through by L
  const n = normalGeometry
  const b = asFloat(p.x.mul(lateralDu).add(shear.mul(u).mul(2)).div(EDGE))
  const cz = asFloat(p.z.mul(lateralDu).div(EDGE))
  const ny = asFloat(lateral.mul(n.y).sub(b.mul(n.x)).sub(cz.mul(n.z)).div(sy))
  const bent = asVec3(vec3(n.x.mul(c).sub(ny.mul(s)), n.x.mul(s).add(ny.mul(c)), n.z).normalize())
  const normalNode = asVec3(transformNormalToView(bent))

  return { positionNode, normalNode }
}

/**
 * The CPU half: one damped spring per degree of freedom.
 *
 * Firmness and damping are the only two numbers that matter, and they are
 * stated the way a person tunes them - a frequency in Hz and a damping ratio -
 * rather than as a stiffness constant nobody can picture. Semi-implicit Euler
 * at a fixed substep, so the wobble is the same at 30 fps and at 144.
 */
export const JELLY_STEP = 1 / 240

export function springOmega(): number {
  return Math.PI * 2 * liveFeel.jelly.firmnessHz
}

/**
 * The velocity that makes a resting spring peak at roughly `amount`. Impacts
 * are kicks, not displacements: a block that teleports to fully squashed reads
 * as a sprite swap, one that is kicked gets there on its own.
 */
export function kickFor(amount: number): number {
  return amount * springOmega() * 1.3
}

/** a spring with nothing left in it, below anything a pixel could show */
export const AT_REST = 1e-4

export type Spring = { x: number; v: number }

/** advances one spring by one substep, with an external acceleration */
export function stepSpring(sp: Spring, accel: number, omega: number, zeta: number, limit: number): void {
  sp.v += (accel - omega * omega * sp.x - 2 * zeta * omega * sp.v) * JELLY_STEP
  sp.x += sp.v * JELLY_STEP
  if (sp.x > limit) {
    sp.x = limit
    if (sp.v > 0) sp.v = 0
  } else if (sp.x < -limit) {
    sp.x = -limit
    if (sp.v < 0) sp.v = 0
  }
}

export function springAtRest(sp: Spring): boolean {
  return Math.abs(sp.x) < AT_REST && Math.abs(sp.v) < AT_REST * 10
}
