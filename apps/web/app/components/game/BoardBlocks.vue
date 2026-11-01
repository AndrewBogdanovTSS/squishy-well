<template>
  <primitive :object="mesh" />
</template>

<script setup lang="ts">
import * as THREE from 'three/webgpu'
import { instancedBufferAttribute } from 'three/tsl'
import { COLS, VISIBLE_ROWS, codeToType, idx } from '@tetris/core'
import { PALETTE, PALETTE_ACCESSIBLE } from '~/config/palette'
import { liveFeel } from '~/config/feel'
import { asFloat, asVec3 } from '~/lib/tsl'
import { blockGeometry, blockMaterial, clamp01, easeOutCubic, worldX, worldY } from '~/lib/three'
import { AT_REST, BLOCK_HALF, JELLY_STEP, kickFor, springOmega } from '~/lib/jelly'

const { accessible = false } = defineProps<{ accessible?: boolean }>()
const session = inject(GameSessionKey)!

const MAX = COLS * VISIBLE_ROWS

/**
 * A single InstancedMesh for the whole stack. The win here is not instancing
 * (200 cubes would survive anything) but that matrices are rebuilt only when
 * something is actually moving - a settled stack with no wobble left in it
 * costs nothing per frame.
 */
const geometry = blockGeometry()
const colorArray = new Float32Array(MAX * 3)
const colorAttr = new THREE.InstancedBufferAttribute(colorArray, 3)
colorAttr.setUsage(THREE.DynamicDrawUsage)

// Seeded off the board cell, not the instance slot: slots are reassigned every
// time the stack changes, so seeding from those would reshuffle every block's
// insides on each lock.
const seedArray = new Float32Array(MAX)
const seedAttr = new THREE.InstancedBufferAttribute(seedArray, 1)
seedAttr.setUsage(THREE.DynamicDrawUsage)

// squash, shear, tilt per instance - the shape lib/jelly.ts draws
const jellyArray = new Float32Array(MAX * 3)
const jellyAttr = new THREE.InstancedBufferAttribute(jellyArray, 3)
jellyAttr.setUsage(THREE.DynamicDrawUsage)

const colorNode = asVec3(instancedBufferAttribute(colorAttr))
const material = blockMaterial(
  colorNode,
  0.24,
  asFloat(instancedBufferAttribute(seedAttr)),
  asVec3(instancedBufferAttribute(jellyAttr)),
)

const mesh = new THREE.InstancedMesh(geometry, material, MAX)
mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
mesh.castShadow = true
mesh.receiveShadow = true
mesh.frustumCulled = false
mesh.count = 0

// module-scope scratch: `new Matrix4()` inside a render loop is the classic
// source of GC sawtooth in three.js projects
const _m = new THREE.Matrix4()
const _v = new THREE.Vector3()
const _q = new THREE.Quaternion()
const _s = new THREE.Vector3(1, 1, 1)
const _c = new THREE.Color()

const instanceRow = new Int16Array(MAX)
const instanceCol = new Int16Array(MAX)

/**
 * The stack as one body of jelly. Two springs per board cell - squash and
 * shear - indexed by cell rather than by instance slot, for the same reason as
 * the seeds: a wobble belongs to the block, and slots are reshuffled on every
 * lock.
 *
 * Each cell is pulled back to rest by its own spring and towards its four
 * neighbours' shape by the coupling, so a hard drop squashes the cells it hit
 * and the squash travels down into the stack and out across the row. Then the
 * column does what a stack of soft things does: every block sits on the
 * squashed top of the one below it, so compression and sway accumulate upward.
 */
const squash = new Float32Array(MAX)
const squashV = new Float32Array(MAX)
const shear = new Float32Array(MAX)
const shearV = new Float32Array(MAX)
const squashA = new Float32Array(MAX)
const shearA = new Float32Array(MAX)
// per column, how far the blocks below have sunk and swayed
const sinkBelow = new Float32Array(MAX)
const swayBelow = new Float32Array(MAX)
let stepDebt = 0
let awake = false

function palette() {
  return accessible ? PALETTE_ACCESSIBLE : PALETTE
}

function filled(x: number, y: number): boolean {
  return x >= 0 && x < COLS && y >= 0 && y < VISIBLE_ROWS && session.board[idx(x, y)] !== 0
}

function syncBoard(): void {
  const board = session.board
  const colors = palette()
  let n = 0
  for (let y = 0; y < VISIBLE_ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const v = board[idx(x, y)]
      if (!v) {
        // whatever was wobbling here is gone; a block that lands later starts still
        const i = idx(x, y)
        squash[i] = squashV[i] = shear[i] = shearV[i] = 0
        continue
      }
      _c.set(colors[codeToType(v)])
      colorArray[n * 3] = _c.r
      colorArray[n * 3 + 1] = _c.g
      colorArray[n * 3 + 2] = _c.b
      instanceRow[n] = y
      instanceCol[n] = x
      seedArray[n] = (x * 7.31 + y * 3.17) % 9.7
      n++
    }
  }
  mesh.count = n
  colorAttr.needsUpdate = true
  seedAttr.needsUpdate = true
  writeInstances(performance.now())
}

watch(() => session.boardVersion.value, syncBoard, { immediate: true })
watch(() => accessible, syncBoard)

function kickSquash(x: number, y: number, amount: number): void {
  if (!filled(x, y)) return
  const i = idx(x, y)
  squashV[i] = squashV[i]! + kickFor(amount)
  awake = true
}

const offLock = session.bus.on('LOCK', (e) => {
  if (session.quality.reducedMotion.value) return
  // Hard drops only. A soft landing already squashed on the active piece at the
  // moment it touched down; repeating it here would fire a second wobble when
  // the lock delay finally expires, which is the delay this was meant to fix.
  // A hard drop locks in the same call that moves the piece, so the piece never
  // renders grounded and the stack is the only thing that can carry the impact.
  if (!e.hard) return
  const amount = liveFeel.piece.squashOnLand * (0.35 + 0.65 * Math.min(1, e.dropDistance / 16))
  for (const c of e.cells) {
    kickSquash(c.x, c.y, amount)
    // the cell it landed on takes the blow too - that is where the stack gives
    kickSquash(c.x, c.y - 1, amount * 0.5)
  }
})

const offClear = session.bus.on('LINE_CLEAR', (e) => {
  if (session.quality.reducedMotion.value) return
  // the whole stack sloshes, alternating direction so a combo rocks it back
  // and forth instead of shoving it ever further one way
  const dir = e.combo % 2 === 0 ? 1 : -1
  const kick = kickFor((liveFeel.jelly.clearSlosh * Math.min(4, e.lines)) / 4) * dir
  for (let i = 0; i < MAX; i++) if (session.board[i]) shearV[i] = shearV[i]! + kick
  awake = true
})

/**
 * The rows are gone and everything above has dropped: carry each block's
 * wobble down with it, then give the rows that fell a plop on landing.
 */
const offRemoved = session.bus.on('ROWS_REMOVED', (e) => {
  const removed = new Set(e.rows)
  const lowest = Math.min(...e.rows)
  let to = 0
  for (let y = 0; y < VISIBLE_ROWS; y++) {
    if (removed.has(y)) continue
    for (let x = 0; x < COLS; x++) {
      const from = idx(x, y)
      const dst = idx(x, to)
      squash[dst] = squash[from]!
      squashV[dst] = squashV[from]!
      shear[dst] = shear[from]!
      shearV[dst] = shearV[from]!
    }
    to++
  }
  for (let i = idx(0, to); i < MAX; i++) squash[i] = squashV[i] = shear[i] = shearV[i] = 0

  if (session.quality.reducedMotion.value) return
  const plop = liveFeel.jelly.collapsePlop * Math.min(1, e.rows.length / 2)
  for (let y = lowest; y < VISIBLE_ROWS; y++) for (let x = 0; x < COLS; x++) kickSquash(x, y, plop)
})

const offReset = session.bus.on('RESET', () => {
  squash.fill(0)
  squashV.fill(0)
  shear.fill(0)
  shearV.fill(0)
  awake = false
})

function stepJelly(dt: number): void {
  if (!awake) return
  const j = liveFeel.jelly
  const omega = springOmega()
  const pull = omega * omega * j.coupling
  const zeta2w = 2 * j.damping * omega
  const k = omega * omega

  // never more than a few frames' worth: coming back from a stall should not
  // replay a second of wobble in one go
  stepDebt = Math.min(stepDebt + dt, JELLY_STEP * 16)
  let energy = 0
  while (stepDebt >= JELLY_STEP) {
    stepDebt -= JELLY_STEP
    // forces first for every cell, then integrate - updating in place would
    // let the scan order leak into the wave
    for (let y = 0; y < VISIBLE_ROWS; y++) {
      for (let x = 0; x < COLS; x++) {
        const i = idx(x, y)
        if (!session.board[i]) continue
        let ds = 0
        let dh = 0
        if (filled(x - 1, y)) { ds += squash[i - 1]! - squash[i]!; dh += shear[i - 1]! - shear[i]! }
        if (filled(x + 1, y)) { ds += squash[i + 1]! - squash[i]!; dh += shear[i + 1]! - shear[i]! }
        if (filled(x, y - 1)) { ds += squash[i - COLS]! - squash[i]!; dh += shear[i - COLS]! - shear[i]! }
        if (filled(x, y + 1)) { ds += squash[i + COLS]! - squash[i]!; dh += shear[i + COLS]! - shear[i]! }
        squashA[i] = pull * ds - k * squash[i]! - zeta2w * squashV[i]!
        shearA[i] = pull * dh - k * shear[i]! - zeta2w * shearV[i]!
      }
    }
    energy = 0
    for (let i = 0; i < MAX; i++) {
      if (!session.board[i]) continue
      squashV[i] = squashV[i]! + squashA[i]! * JELLY_STEP
      shearV[i] = shearV[i]! + shearA[i]! * JELLY_STEP
      squash[i] = Math.max(-j.maxSquash, Math.min(j.maxSquash, squash[i]! + squashV[i]! * JELLY_STEP))
      shear[i] = Math.max(-j.maxShear, Math.min(j.maxShear, shear[i]! + shearV[i]! * JELLY_STEP))
      energy = Math.max(energy, Math.abs(squash[i]!), Math.abs(shear[i]!), Math.abs(squashV[i]!) * 0.1)
    }
  }
  if (energy < AT_REST) {
    squash.fill(0)
    squashV.fill(0)
    shear.fill(0)
    shearV.fill(0)
    awake = false
  }
}

/**
 * Every instance's matrix and shape, from three things layered in order: its
 * cell, the collapse after a clear, and the jelly. One writer, so the layers
 * can never fight over the same matrix.
 *
 * The collapse is driven by the engine's CLEARING pause - both durations come
 * from the same constant, so the animation can never disagree with the
 * simulation.
 */
function writeInstances(now: number): void {
  for (let x = 0; x < COLS; x++) {
    let sink = 0
    let sway = 0
    for (let y = 0; y < VISIBLE_ROWS; y++) {
      const i = idx(x, y)
      sinkBelow[i] = sink
      swayBelow[i] = sway
      if (session.board[i]) {
        sink += squash[i]! * BLOCK_HALF * 2
        sway += shear[i]!
      } else {
        // a gap breaks the chain: a block over a hole hangs off its row, not its column
        sink = 0
        sway = 0
      }
    }
  }

  const anim = session.clearAnim.value
  const t = anim && !anim.removed ? (now - anim.startedAt) / anim.durationMs : -1
  const start = liveFeel.clear.shatterEnd
  const collapse = t >= start ? easeOutCubic(clamp01((t - start) / (1 - start))) : 0

  for (let n = 0; n < mesh.count; n++) {
    const row = instanceRow[n]!
    const col = instanceCol[n]!
    const i = idx(col, row)
    let y = worldY(row) - sinkBelow[i]!
    let scale = 1
    if (anim && collapse > 0) {
      if (anim.rows.includes(row)) {
        // cleared blocks shrink away as the debris takes over
        scale = Math.max(0.001, 1 - collapse)
      } else {
        let below = 0
        for (const r of anim.rows) if (r < row) below++
        y -= below * collapse
      }
    }
    _v.set(worldX(col) + swayBelow[i]!, y, 0)
    _s.setScalar(scale)
    mesh.setMatrixAt(n, _m.compose(_v, _q, _s))
    jellyArray[n * 3] = squash[i]!
    jellyArray[n * 3 + 1] = shear[i]!
    jellyArray[n * 3 + 2] = 0
  }
  mesh.instanceMatrix.needsUpdate = true
  jellyAttr.needsUpdate = true
}

/** whether the last frame wrote a moving pose, so the first still one gets written too */
let wasMoving = false

const { onBeforeRender } = useLoop()
onBeforeRender(({ delta }) => {
  const now = performance.now()
  stepJelly(delta)
  const anim = session.clearAnim.value
  const moving = awake || (anim !== null && !anim.removed)
  if (moving || wasMoving) writeInstances(now)
  wasMoving = moving
})

onBeforeUnmount(() => {
  offLock()
  offClear()
  offRemoved()
  offReset()
  material.dispose()
  mesh.dispose()
})
</script>
