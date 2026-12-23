/* eslint-env mocha */
// A Bedrock server takes a placement only when the held item sent with the click matches its own record of the
// stack. A bot that digs its dirt pillar down and pillars up again picks the dirt up as it clicks: the server's
// stack has grown, the bot's update hasn't come yet, and the click places nothing. So a refusal while the held
// stack changes, or just after, is clicked again once the stack has settled and the bot's body is clear of the
// cell; one with the stack as it was still throws, after one click. No server and no protocol are needed: the
// stand-in bot answers a click as the server does, the clicked block's update and then the placed one's.
const assert = require('assert')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const injectPlaceBlock = require('../../lib/plugins/place_block')
const injectPlaceAgain = require('../../lib/bedrock_plugins/place_again')

const AIR = { type: 0, name: 'air' }
const DIRT = { type: 1, name: 'dirt' }
const FLOOR = new Vec3(0, 69, 0)
const CELL = new Vec3(0, 70, 0)

// `accept(click)` says whether the server places the block for that click; `onClick(click, n)` runs as each goes out.
function placingBot ({ accept, onClick = () => {}, again = true }) {
  const bot = new EventEmitter()
  bot.setMaxListeners(0)
  bot.heldItem = { type: 1, name: 'dirt', count: 6 }
  // Standing on its pillar's next block up, clear of the cell it places into.
  bot.entity = { position: new Vec3(0.5, 72, 0.5), velocity: new Vec3(0, 0, 0), width: 0.6, height: 1.8 }
  const world = new Map([[FLOOR.toString(), { type: 2, name: 'stone' }]])
  bot.blockAt = position => ({ ...(world.get(position.toString()) ?? AIR), position })
  const clicks = []
  bot._genericPlace = async (reference, face) => {
    const click = { held: bot.heldItem.count, y: bot.entity.position.y }
    clicks.push(click)
    onClick(click, clicks.length)
    const dest = reference.position.plus(face)
    setTimeout(() => {
      const before = bot.blockAt(dest)
      bot.emit(`blockUpdate:${reference.position}`, bot.blockAt(reference.position), bot.blockAt(reference.position))
      if (accept(click)) world.set(dest.toString(), DIRT)
      bot.emit(`blockUpdate:${dest}`, before, bot.blockAt(dest))
    }, 20)
  }
  injectPlaceBlock(bot)
  if (again) injectPlaceAgain(bot)
  return { bot, clicks, placed: () => world.get(CELL.toString())?.name === 'dirt' }
}

const place = bot => bot.placeBlock(bot.blockAt(FLOOR), new Vec3(0, 1, 0))
const pickUp = (s, count, ms) => setTimeout(() => { s.bot.heldItem = { ...s.bot.heldItem, count } }, ms)

describe('bedrock placement clicked again as the held stack changes', function () {
  this.timeout(10000)

  // The server already holds 8: two pickups of the dug dirt reach the bot 10 ms and 120 ms after its first click.
  const growing = again => {
    const s = placingBot({
      again,
      accept: click => click.held === 8,
      onClick: (click, n) => { if (n === 1) { pickUp(s, 7, 10); pickUp(s, 8, 120) } }
    })
    return s
  }

  it('without it, a click sent as the stack grows is refused and that is the end', async function () {
    const s = growing(false)
    await assert.rejects(place(s.bot), /Server refused to place dirt at \(0, 70, 0\): the block is still air/)
    assert.strictEqual(s.clicks.length, 1)
  })

  it('a click refused as the held stack grows is clicked again once the stack has settled', async function () {
    const s = growing(true)
    await place(s.bot)
    assert.ok(s.placed(), 'the block stands')
    assert.deepStrictEqual(s.clicks.map(click => click.held), [6, 8], 'clicked again with the stack as it settled, not as it was changing')
  })

  it('a click refused with the held stack as it was still throws, after one click', async function () {
    const s = placingBot({ accept: () => false })
    await assert.rejects(place(s.bot), /Server refused to place dirt at \(0, 70, 0\): the block is still air/)
    assert.strictEqual(s.clicks.length, 1)
  })

  it('a stack that keeps changing is clicked again at most twice', async function () {
    // Every click's answer comes with one more item picked up, and the server never takes one.
    const s = placingBot({ accept: () => false, onClick: () => pickUp(s, s.bot.heldItem.count + 1, 10) })
    await assert.rejects(place(s.bot), /Server refused to place/)
    assert.strictEqual(s.clicks.length, 3)
  })

  it('a pickup that reaches the bot just after the refusal still has the click go again', async function () {
    const s = placingBot({ accept: click => click.held === 7, onClick: (click, n) => { if (n === 1) pickUp(s, 7, 200) } })
    await place(s.bot)
    assert.ok(s.placed())
    assert.deepStrictEqual(s.clicks.map(click => click.held), [6, 7])
  })

  it('the click goes again only once the body is clear of the cell', async function () {
    // Jumping to place under itself: by the time the stack settles the bot is falling back into the cell, and a
    // click then is refused for the body in the way. It waits for the next jump to lift it clear.
    const s = placingBot({
      accept: click => click.held === 7 && click.y >= 71.3,
      onClick: (click, n) => {
        if (n !== 1) return
        setTimeout(() => {
          s.bot.heldItem = { ...s.bot.heldItem, count: 7 }
          s.bot.entity.position = new Vec3(0.5, 71.2, 0.5)
          s.bot.entity.velocity = new Vec3(0, -0.15, 0)
        }, 10)
        setTimeout(() => { s.bot.entity.position = new Vec3(0.5, 71.42, 0.5); s.bot.entity.velocity = new Vec3(0, 0.33, 0) }, 700)
      }
    })
    await place(s.bot)
    assert.ok(s.placed())
    assert.deepStrictEqual(s.clicks.map(click => [click.held, click.y]), [[6, 72], [7, 71.42]])
  })

  it('an answer that never comes is not clicked again', async function () {
    const s = placingBot({ accept: () => false })
    s.bot._genericPlace = async () => { s.clicks.push({}); pickUp(s, 7, 10) }
    await assert.rejects(place(s.bot), /Server did not answer the placement/)
    assert.strictEqual(s.clicks.length, 1)
  })
})

// The click itself, from the plugin that sends it. A look down takes a player's half a second here, and the bot jumps
// for as long as jump is held: 12 ticks a jump, its feet a block up from the third to the eighth.
describe('bedrock placement under a jumping bot', function () {
  const injectInteract = require('../../lib/bedrock_plugins/interact')
  const JUMP = [0, 0.42, 0.753, 1.001, 1.166, 1.249, 1.252, 1.177, 1.024, 0.797, 0.495, 0.121]

  function jumpingBot ({ jump = true, item = 'dirt', lookMs = 500 } = {}) {
    const clicks = []
    let tick = 0
    const keys = { jump }
    const bot = {
      quickBarSlot: 0,
      registry: { blocksByName: { dirt: { boundingBox: 'block' }, torch: { boundingBox: 'empty' } } },
      heldItem: { type: 1, name: item, count: 6 },
      getControlState: key => keys[key] === true,
      entities: {},
      entity: { id: 1, position: new Vec3(0.5, 70, 0.5), velocity: new Vec3(0, 0, 0), width: 0.6, height: 1.8, eyeHeight: 1.62, onGround: true },
      _client: { entityId: 1n, queue: name => { if (name === 'inventory_transaction') clicks.push(bot.entity.position.y) } },
      lookAt: () => new Promise(resolve => setTimeout(resolve, lookMs))
    }
    const timer = setInterval(() => {
      const at = keys.jump ? tick++ % JUMP.length : 0
      const y = 70 + JUMP[at]
      bot.entity.velocity.y = y - bot.entity.position.y
      bot.entity.position.y = y
      bot.entity.onGround = at === 0
    }, 50)
    injectInteract(bot)
    return { bot, clicks, end: () => clearInterval(timer) }
  }

  for (const lookMs of [0, 100, 200, 300, 400, 500]) {
    it(`clicks with the body clear of the cell after a look of ${lookMs} ms`, async () => {
      const s = jumpingBot({ lookMs })
      await s.bot._genericPlace({ position: FLOOR, stateId: 1 }, new Vec3(0, 1, 0))
      s.end()
      assert.strictEqual(s.clicks.length, 1)
      assert.ok(s.clicks[0] >= CELL.y + 1, `clicked with the feet at ${s.clicks[0]}`)
    })
  }

  it('clicks at once when it stands in the cell, or holds nothing solid', async () => {
    for (const options of [{ jump: false }, { item: 'torch' }]) {
      const s = jumpingBot({ ...options, lookMs: 0 })
      const began = Date.now()
      await s.bot._genericPlace({ position: FLOOR, stateId: 1 }, new Vec3(0, 1, 0))
      s.end()
      assert.strictEqual(s.clicks.length, 1)
      assert.ok(Date.now() - began < 400, `took ${Date.now() - began} ms`)
    }
  })
})
