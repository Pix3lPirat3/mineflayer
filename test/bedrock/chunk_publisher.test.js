/* eslint-env mocha */
// Offline test that the Bedrock blocks plugin drops the chunks a network_chunk_publisher_update leaves out. The server
// stops keeping those up to date, so a place the bot left and came back to read as it was left until its chunk came
// again, and every chunk ever visited stayed loaded.
const assert = require('assert')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const registryLoader = require('prismarine-registry')
const injectBlocks = require('../../lib/bedrock_plugins/blocks')
const { chunkInPublisherArea } = injectBlocks
const { bedrockTestedVersions } = require('../../lib/version')

describe('bedrock chunk publisher area', function () {
  it('keeps the chunks within the radius of the centre chunk, the border included', function () {
    const center = { x: 8, y: 64, z: 8 } // chunk 0,0
    for (const [x, z] of [[0, 0], [4, 0], [-4, 0], [0, 4], [0, -4], [4, 4], [-4, -4], [3, -2]]) {
      assert.ok(chunkInPublisherArea(x, z, center, 64), `${x},${z}`)
    }
    for (const [x, z] of [[5, 0], [-5, 0], [0, 5], [0, -5], [5, 5], [100, 100]]) {
      assert.ok(!chunkInPublisherArea(x, z, center, 64), `${x},${z}`)
    }
  })

  it('takes the centre chunk from a block position, negative coordinates included', function () {
    // Block -1 is in chunk -1 and block -17 in chunk -2, as a block's chunk is its coordinate >> 4.
    assert.ok(chunkInPublisherArea(-3, -3, { x: -1, y: 0, z: -1 }, 32))
    assert.ok(!chunkInPublisherArea(2, 2, { x: -1, y: 0, z: -1 }, 32))
    assert.ok(chunkInPublisherArea(-4, 0, { x: -17, y: 0, z: 0 }, 32))
    assert.ok(!chunkInPublisherArea(1, 0, { x: -17, y: 0, z: 0 }, 32))
  })

  it('rounds a radius that is not a whole number of chunks up, keeping the partial chunk', function () {
    assert.ok(chunkInPublisherArea(3, 0, { x: 0, y: 0, z: 0 }, 40))
    assert.ok(!chunkInPublisherArea(4, 0, { x: 0, y: 0, z: 0 }, 40))
  })
})

function makeBot (version) {
  const bot = new EventEmitter()
  bot.registry = registryLoader('bedrock_' + version)
  bot.version = version
  bot.game = { minY: -64, height: 384 }
  bot._warn = () => {}
  bot._client = new EventEmitter()
  bot._client.queue = () => {}
  injectBlocks(bot)
  const startGame = { dimension: 'overworld', block_network_ids_are_hashes: false }
  bot.registry.handleStartGame(startGame)
  bot._client.emit('start_game', startGame)
  assert.ok(bot._bedrockWorldSupport.supported, bot._bedrockWorldSupport.reason)
  return bot
}

async function emptyPayload (registry) {
  const Chunk = require('prismarine-chunk')(registry)
  return new Chunk({ x: 0, z: 0 }).networkEncodeNoCache()
}

const tick = () => new Promise(resolve => setImmediate(resolve))

for (const version of bedrockTestedVersions) {
  describe(`bedrock ${version} chunk publisher update`, function () {
    it('unloads the columns outside the area, firing chunkColumnUnload, and keeps the ones inside', async function () {
      const bot = makeBot(version)
      const payload = await emptyPayload(bot.registry)
      for (const [x, z] of [[0, 0], [1, 0], [20, 20], [21, 20]]) {
        bot._client.emit('level_chunk', { x, z, dimension: 0, cache_enabled: false, sub_chunk_count: 0, payload })
      }
      await tick()
      const runtimeIds = bot.registry.blocksByRuntimeId
      const stone = Number(Object.keys(runtimeIds).find(id => runtimeIds[id].name === 'stone'))
      bot._client.emit('update_block', { position: { x: 1, y: 64, z: 1 }, layer: 0, block_runtime_id: stone })
      assert.strictEqual(bot.blockAt(new Vec3(1, 64, 1)).name, 'stone')

      const unloaded = []
      bot.on('chunkColumnUnload', corner => unloaded.push(`${corner.x / 16},${corner.z / 16}`))
      bot._client.emit('network_chunk_publisher_update', { coordinates: { x: 328, y: 64, z: 328 }, radius: 64, saved_chunks: [] })

      assert.deepStrictEqual(unloaded.sort(), ['0,0', '1,0'])
      assert.strictEqual(bot.blockAt(new Vec3(1, 64, 1)), null)
      assert.ok(bot.blockAt(new Vec3(20 * 16, 64, 20 * 16)))
      assert.ok(bot.blockAt(new Vec3(21 * 16, 64, 20 * 16)))
      // A block update for a dropped chunk has nowhere to land, and does not bring the old column back.
      bot._client.emit('update_block', { position: { x: 1, y: 64, z: 1 }, layer: 0, block_runtime_id: stone })
      assert.strictEqual(bot.blockAt(new Vec3(1, 64, 1)), null)

      // Sent again on the way back, the column holds what the server sends now, not what the bot saw before.
      bot._client.emit('level_chunk', { x: 0, z: 0, dimension: 0, cache_enabled: false, sub_chunk_count: 0, payload })
      await tick()
      assert.strictEqual(bot.blockAt(new Vec3(1, 64, 1)).name, 'air')
    })

    // The subchunk answering a request for chunk 0,0: the section at y 64 to 79, with stone at 1,64,1.
    async function stoneSubchunk (registry) {
      const Chunk = require('prismarine-chunk')(registry)
      const column = new Chunk({ x: 0, z: 0 })
      column.setBlockStateId(new Vec3(1, 64, 1), registry.blocksByName.stone.defaultState)
      const payload = await column.networkEncodeSubChunkNoCache(4)
      return { cache_enabled: false, origin: { x: 0, y: -4, z: 0 }, entries: [{ dx: 0, dy: 8, dz: 0, result: 'success', payload }] }
    }

    for (const [when, before] of [['after the chunk is dropped', true], ['and the chunk is dropped while it is read', false]]) {
      it(`does not bring back a dropped column when one of its subchunks answers ${when}`, async function () {
        const bot = makeBot(version)
        const subchunk = await stoneSubchunk(bot.registry)
        const payload = await emptyPayload(bot.registry)
        bot._client.emit('level_chunk', { x: 0, z: 0, dimension: 0, cache_enabled: false, sub_chunk_count: -1, highest_subchunk_count: 24, payload })
        await tick()
        const leave = () => bot._client.emit('network_chunk_publisher_update', { coordinates: { x: 1000, y: 64, z: 1000 }, radius: 64, saved_chunks: [] })
        if (before) leave()
        bot._client.emit('subchunk', subchunk)
        if (!before) leave() // the subchunk is still being read
        await tick()
        assert.strictEqual(bot.blockAt(new Vec3(1, 64, 1)), null)
      })
    }
  })
}
