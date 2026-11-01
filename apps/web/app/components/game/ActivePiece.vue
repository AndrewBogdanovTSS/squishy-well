<template>
  <primitive :object="mesh" />
</template>

<script setup lang="ts">
import * as THREE from 'three/webgpu'
import { instancedBufferAttribute } from 'three/tsl'
import { cellsOf, collides } from '@tetris/core'
import { PALETTE, PALETTE_ACCESSIBLE } from '~/config/palette'
import { liveFeel } from '~/config/feel'
import { asFloat, asVec3 } from '~/lib/tsl'
import { blockGeometry, blockMaterial, worldX, worldY } from '~/lib/three'
import {
  BLOCK_HALF,
  JELLY_STEP,
  kickFor,
  springAtRest,
  springOmega,
  stepSpring,
  type Spring,
} from '~/lib/jelly'

const { accessible = false } = defineProps<{ accessible?: boolean }>()
const session = inject(GameSessionKey)!

/**
 * Separate from the stack because it updates on a completely different
 * schedule: the stack changes when a piece locks, this changes every frame.
 */
const colorArray = new Float32Array(4 * 3)
const colorAttr = new THREE.InstancedBufferAttribute(colorArray, 3)
colorAttr.setUsage(THREE.DynamicDrawUsage)

// seeded by slot within the piece, so the four cells differ from each other but
// none of them churns while the piece is falling
const seedAttr = new THREE.InstancedBufferAttribute(new Float32Array([0.4, 2.9, 5.6, 8.1]), 1)

const jellyArray = new Float32Array(4 * 3)
const jellyAttr = new THREE.InstancedBufferAttribute(jellyArray, 3)
jellyAttr.setUsage(THREE.DynamicDrawUsage)

const colorNode = asVec3(instancedBufferAttribute(colorAttr))
// brighter than the stack: the piece you are steering should hold the eye
const material = blockMaterial(
  colorNode,
  0.4,
  asFloat(instancedBufferAttribute(seedAttr)),
  asVec3(instancedBufferAttribute(jellyAttr)),
)

const mesh = new THREE.InstancedMesh(blockGeometry(), material, 4)
mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
mesh.castShadow = true
mesh.frustumCulled = false
mesh.count = 0

const _m = new THREE.Matrix4()
const _v = new THREE.Vector3()
const _q = new THREE.Quaternion()
const _s = new THREE.Vector3(1, 1, 1)
const _c = new THREE.Color()

/** rendered position, chases the logical one so movement is not a teleport */
let renderX = 0
let renderY = 0
let primed = false
/** decaying visual nudge when a rotation only fit thanks to a wall kick */
let nudgeX = 0
let nudgeY = 0

/**
 * The piece is one lump of jelly with inertia. Sideways, its springs are
 * driven by what the rendered piece actually does, not by input events: when
 * the chase starts it moving the top is left behind, when it stops the top
 * overshoots. Input events would wobble a piece that never visibly moved, and
 * miss the wall stop that makes the best slosh of all.
 *
 * Vertically there is deliberately no inertia. Gravity moves the piece in
 * steps, and a kick per step made a piece that was touching nothing bounce
 * its whole way down the well. Squash comes from contact only.
 *
 * `shear` is the lag at the top of the whole piece, not per cube: a vertical I
 * spreads it over four cubes, so a tall piece bends as far as a flat one
 * instead of four times as far.
 */
const squash: Spring = { x: 0, v: 0 }
const shear: Spring = { x: 0, v: 0 }
const tilt: Spring = { x: 0, v: 0 }
let lastVelX = 0
let stepDebt = 0

/**
 * Squash on contact, not on lock.
 *
 * The LOCK event is the obvious hook and it is the wrong one: the engine holds
 * a grounded piece for the whole lock delay before it locks, so hanging the
 * impact off LOCK plays the wobble half a second after the piece visibly
 * touches down. Lock delay is a rules mechanic and stays exactly as it is -
 * this is a view concern, so the view decides for itself when contact happened.
 *
 * Two conditions, both needed. Grounded is the logical test: nothing below, so
 * the piece cannot fall further. Settled is the visual one: the rendered
 * position chases the logical one, so at the instant the engine calls it
 * grounded the piece can still be a few hundredths above the surface, and
 * squashing then reads as a wobble in mid-air.
 */
const CONTACT_EPSILON = 0.06
let touching = false

/** a jump this big in one frame is a spawn or a hold swap, not motion */
const TELEPORT = 2.5

const offRotate = session.bus.on('ROTATE', (e) => {
  if (session.quality.reducedMotion.value) return
  // clockwise turns leave the cubes lagging anticlockwise, and the reverse
  const turn = (e.to - e.from + 4) % 4
  const dir = turn === 1 ? 1 : turn === 3 ? -1 : 1.5
  tilt.v += kickFor(liveFeel.jelly.rotateTilt) * dir
  if (e.kickIndex === 0) return
  const n = liveFeel.piece.kickNudge * Math.min(2, e.kickIndex)
  nudgeX = -Math.sign(e.kick[0]) * n
  nudgeY = -Math.sign(e.kick[1]) * n
})

const offSpawn = session.bus.on('SPAWN', () => {
  squash.x = squash.v = shear.x = shear.v = tilt.x = tilt.v = 0
  primed = false
})

function stepJelly(dt: number, velX: number): void {
  const j = liveFeel.jelly
  // Inertia, as a change of velocity rather than as a force: the chase moves
  // the piece in steps, and each step's speed change is a kick to the springs.
  // Framerate independent, because the kick is the whole change, not a rate.
  if (!session.quality.reducedMotion.value) shear.v -= kickFor((velX - lastVelX) * j.shearLag)
  lastVelX = velX

  const omega = springOmega()
  stepDebt = Math.min(stepDebt + dt, JELLY_STEP * 16)
  while (stepDebt >= JELLY_STEP) {
    stepDebt -= JELLY_STEP
    stepSpring(squash, 0, omega, j.damping, j.maxSquash)
    stepSpring(shear, 0, omega, j.damping, j.maxPieceShear)
    stepSpring(tilt, 0, omega, j.damping, j.maxTilt)
  }
  for (const sp of [squash, shear, tilt]) if (springAtRest(sp)) sp.x = sp.v = 0
}

const { onBeforeRender } = useLoop()
onBeforeRender(({ delta }) => {
  const p = session.engine.active
  if (!p || session.gameOver.value) {
    mesh.count = 0
    primed = false
    return
  }

  const targetX = worldX(p.x)
  const targetY = worldY(p.y)
  const fromX = renderX
  if (!primed) {
    renderX = targetX
    renderY = targetY
    lastVelX = 0
    primed = true
  } else {
    const k = 1 - Math.exp(-liveFeel.piece.followRate * delta)
    renderX += (targetX - renderX) * k
    renderY += (targetY - renderY) * k
  }
  nudgeX *= Math.exp(-delta * 14)
  nudgeY *= Math.exp(-delta * 14)

  const dt = Math.max(delta, 1e-4)
  const velX = Math.abs(renderX - fromX) > TELEPORT ? 0 : (renderX - fromX) / dt

  const grounded = collides(session.board, cellsOf(p.type, p.rot), p.x, p.y - 1)
  const landed = grounded && Math.abs(renderY - targetY) < CONTACT_EPSILON
  if (landed && !touching && !session.quality.reducedMotion.value) {
    squash.v += kickFor(liveFeel.piece.squashOnLand * 0.45)
  }
  // clears when the piece is nudged off its ledge during lock delay, so landing
  // again on a lower row wobbles again - which is what actually happened
  touching = landed

  stepJelly(delta, velX)

  const colors = accessible ? PALETTE_ACCESSIBLE : PALETTE
  _c.set(colors[p.type])
  const cells = cellsOf(p.type, p.rot)
  let base = Infinity
  let top = -Infinity
  for (const cell of cells) {
    base = Math.min(base, cell[1])
    top = Math.max(top, cell[1])
  }
  const lean = shear.x / (top - base + 1)
  for (let i = 0; i < 4; i++) {
    const cell = cells[i]!
    // The piece bends as one body: each cube squashes and leans on its own
    // base, and sits on the squashed, leaning top of the cubes under it.
    const level = cell[1] - base
    const sink = squash.x * BLOCK_HALF * 2 * level
    const sway = lean * level
    _v.set(renderX + cell[0] + nudgeX + sway, renderY + cell[1] + nudgeY - sink, 0)
    mesh.setMatrixAt(i, _m.compose(_v, _q, _s))
    colorArray[i * 3] = _c.r
    colorArray[i * 3 + 1] = _c.g
    colorArray[i * 3 + 2] = _c.b
    jellyArray[i * 3] = squash.x
    jellyArray[i * 3 + 1] = lean
    jellyArray[i * 3 + 2] = tilt.x
  }
  mesh.count = 4
  mesh.instanceMatrix.needsUpdate = true
  colorAttr.needsUpdate = true
  jellyAttr.needsUpdate = true
})
onBeforeUnmount(() => {
  offRotate()
  offSpawn()
  material.dispose()
  mesh.dispose()
})
</script>
