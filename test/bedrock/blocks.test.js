/* eslint-env mocha */
// Offline test for the Bedrock blocks plugin's world-support guard. With a registry that has remapped its block tables
// by state hash (the blockHashes path), a hashed start_game must enable the world; without the remap the guard must
// refuse it with a reason rather than silently returning wrong blocks. Uses the captured 1.26.45 start_game fixture.
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const registryLoader = require('prismarine-registry')
const injectBlocks = require('../../lib/bedrock_plugins/blocks')

const version = '1.26.45'
const fixtureDir = path.join(__dirname, '..', '..', '..', 'prismarine-chunk-bedrock126', 'test', 'bedrock', 'fixtures', version)
const reviver = (k, v) => typeof v === 'string' && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v

function makeBot (registry) {
  const bot = new EventEmitter()
  bot.registry = registry
  bot.version = version
  bot._warn = () => {}
  bot._client = new EventEmitter()
  injectBlocks(bot)
  return bot
}

describe('bedrock ' + version + ' blocks world-support guard', function () {
  let startGame
  before(function () {
    const f = path.join(fixtureDir, 'start_game.json')
    if (!fs.existsSync(f)) return this.skip()
    startGame = JSON.parse(fs.readFileSync(f, 'utf8'), reviver)
    const probe = registryLoader('bedrock_' + version)
    if (!probe.handleStartGame) this.skip()
  })

  it('enables the world when the registry has remapped block tables by hash', function () {
    const registry = registryLoader('bedrock_' + version)
    registry.handleStartGame(startGame)
    // sanity: the remap keyed blocksByStateId by hash
    if (registry.blocksByStateId[registry.blocksByName.stone.defaultState]?.name !== 'stone') this.skip()
    const bot = makeBot(registry)
    bot._client.emit('start_game', startGame)
    assert.strictEqual(bot._bedrockWorldSupport.supported, true)
    assert.strictEqual(bot._bedrockWorldSupport.reason, null)
    assert.strictEqual(typeof bot.blockAt, 'function')
  })

  it('refuses the world (with a reason) when the registry has not remapped by hash', function () {
    const registry = registryLoader('bedrock_' + version) // no handleStartGame -> index-ordered tables
    const bot = makeBot(registry)
    bot._client.emit('start_game', startGame)
    assert.strictEqual(bot._bedrockWorldSupport.supported, false)
    assert.ok(bot._bedrockWorldSupport.reason, 'a reason should be given')
  })

  // findBlock/findBlocks correctness is verified live against BDS (string, array and predicate matchers all locate
  // real blocks); here we only guard that inject wires them and that they are safe on an empty (unloaded) world.
  it('wires findBlock/findBlocks and returns nothing safely on an empty world', function () {
    const registry = registryLoader('bedrock_' + version)
    registry.handleStartGame(startGame)
    const bot = makeBot(registry)
    const { Vec3 } = require('vec3')
    bot.entity = { position: new Vec3(0, 64, 0) }
    assert.strictEqual(typeof bot.findBlock, 'function')
    assert.strictEqual(typeof bot.findBlocks, 'function')
    assert.strictEqual(typeof bot.canSeeBlock, 'function')
    assert.deepStrictEqual(bot.findBlocks({ matching: 'stone', maxDistance: 4 }), [])
    assert.strictEqual(bot.findBlock({ matching: 'stone', maxDistance: 4 }), null)
    assert.doesNotThrow(() => bot.findBlocks({ matching: (b) => b && b.name === 'stone', maxDistance: 4 }))
  })
})

describe('bedrock ' + version + ' findBlocks', function () {
  // The search goes by the palettes of the chunk's sections. It has to find just what looking at every block round
  // the point does, and look at far fewer.
  it('finds what looking at every block would, by asking only of sections that can hold it', function () {
    const { Vec3 } = require('vec3')
    const registry = registryLoader('bedrock_' + version)
    if (!registry.blockStates) this.skip()
    const Chunk = require('prismarine-chunk')(registry)
    const Block = require('prismarine-block')(registry)
    const bot = makeBot(registry)
    bot.entity = { position: new Vec3(3.5, 5.2, -7.5) }
    const put = (column, x, y, z, name, l = 0) => column.setBlock({ l, x, y, z }, Block.fromStateId(registry.blocksByName[name].defaultState, 0))
    let seed = 7
    const random = n => { seed = (seed * 16807) % 2147483647; return seed % n }
    for (let cx = -2; cx <= 1; cx++) {
      for (let cz = -2; cz <= 1; cz++) {
        const column = new Chunk({ minCY: -4, maxCY: 20 })
        for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) put(column, x, -20, z, 'stone')
        for (let i = 0; i < 40; i++) put(column, random(16), random(60) - 30, random(16), ['stone', 'gold_ore', 'reeds'][random(3)])
        put(column, 5, 9, 5, 'oak_fence')
        put(column, 5, 9, 5, 'water', 1)
        bot.world.setColumn(cx, cz, column)
      }
    }
    const every = (match, maxDistance) => {
      const point = bot.entity.position.floored(); const out = []
      for (let x = -maxDistance; x <= maxDistance; x++) {
        for (let y = -maxDistance; y <= maxDistance; y++) {
          for (let z = -maxDistance; z <= maxDistance; z++) {
            const at = point.offset(x, y, z)
            const block = at.distanceTo(point) <= maxDistance ? bot.world.getBlock(at) : null
            if (block && match(block)) out.push(at.distanceTo(point))
          }
        }
      }
      return out.sort((a, b) => a - b)
    }
    const point = bot.entity.position.floored()
    const named = name => block => block.name === name
    const wet = block => block.getProperties().waterlogged === true
    let made = 0
    const getBlock = bot.world.getBlock
    for (const [match, maxDistance, count] of [
      [named('gold_ore'), 24, 10000], [named('gold_ore'), 24, 3], [named('reeds'), 24, 1], [named('stone'), 12, 50],
      [named('air'), 6, 10000], [named('diamond_ore'), 24, 5], [wet, 24, 10000]
    ]) {
      const expected = every(match, maxDistance).slice(0, count)
      made = 0
      bot.world.getBlock = function () { made++; return getBlock.apply(this, arguments) }
      const found = bot.findBlocks({ matching: match, maxDistance, count })
      bot.world.getBlock = getBlock
      assert.deepStrictEqual(found.map(at => at.distanceTo(point)), expected, `${match} within ${maxDistance}, at most ${count}`)
      assert.ok(found.every(at => match(bot.world.getBlock(at))))
      // One block for each found, besides the few with water in them and those of the sections past the last kept.
      if (count === 10000) assert.ok(made <= expected.length * 1.5 + 16, `${made} blocks made for ${expected.length} found`)
    }
    assert.deepStrictEqual(bot.findBlocks({ matching: 'gold_ore', maxDistance: 24, count: 4 }).map(at => at.distanceTo(point)), every(named('gold_ore'), 24).slice(0, 4), 'by name')
  })
})
