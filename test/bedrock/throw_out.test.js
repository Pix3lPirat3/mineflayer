/* eslint-env mocha */
// Offline tests for throwing items out of a window, which Java's bot.transfer and bot.moveSlotItem do with slot -999:
// on Bedrock it is a 'drop' action from wherever the stack is, worn items and an open container's among them.
const assert = require('assert')
const { EventEmitter } = require('events')
const { createSerializer } = require('bedrock-protocol/src/transforms/serializer')
const registryLoader = require('prismarine-registry')
const { bedrockTestedVersions } = require('../../lib/version')

const OUTSIDE = -999

function makeBot (version, { status = 'ok' } = {}) {
  const bot = new EventEmitter()
  bot.registry = registryLoader('bedrock_' + version)
  bot._warn = () => {}
  const events = []
  bot._client = new EventEmitter()
  bot._client.queue = (name, params) => {
    events.push({ name, params })
    if (name !== 'item_stack_request') return
    setImmediate(() => bot._client.emit('item_stack_response', { responses: [{ request_id: params.requests[0].request_id, status, containers: [] }] }))
  }
  bot.entity = { id: 77, setEquipment () {}, position: { x: 0, y: 64, z: 0 } }
  require('../../lib/bedrock_plugins/inventory')(bot)
  require('../../lib/bedrock_plugins/stack_request')(bot)
  require('../../lib/bedrock_plugins/parity')(bot)
  bot.openInventory = () => { events.push({ name: 'open' }); bot.currentWindow = { id: 0 } }
  bot.closeWindow = () => { events.push({ name: 'close' }); bot.currentWindow = null }
  const put = (slot, name, count, stackId) => bot.inventory.updateSlot(slot, { name, type: bot.registry.itemsByName[name].id, count, stackId, stackSize: 64 })
  const drops = () => events.filter(e => e.name === 'item_stack_request').map(e => {
    const { type_id: type, count, source } = e.params.requests[0].actions[0]
    return [type, count, source.slot_type.container_id, source.slot, source.stack_id]
  })
  return { bot, events, put, drops }
}
const out = (bot, slot, name, count) => bot.transfer({ window: bot.inventory, itemType: bot.registry.itemsByName[name].id, count, sourceStart: slot, sourceEnd: slot + 1, destStart: OUTSIDE })

for (const version of bedrockTestedVersions) {
  describe(`bedrock ${version} throwing items out of a window`, function () {
    it('transfer to outside the window drops part of a stack in the bag', async function () {
      const { bot, events, put, drops } = makeBot(version)
      put(14, 'dirt', 20, 9)
      await out(bot, 14, 'dirt', 5)
      assert.deepStrictEqual(drops(), [['drop', 5, 'inventory', 14, 9]])
      assert.deepStrictEqual(events.map(e => e.name), ['open', 'item_stack_request', 'close'])
      assert.strictEqual(bot.inventory.slots[14].count, 15)
      const request = events.find(e => e.name === 'item_stack_request')
      assert.doesNotThrow(() => createSerializer(version).createPacketBuffer(request), 'the request must serialize')
    })

    it('it goes on to the next stack for what the first did not hold', async function () {
      const { bot, put, drops } = makeBot(version)
      put(36, 'dirt', 3, 4)
      put(37, 'dirt', 8, 5)
      await bot.transfer({ window: bot.inventory, itemType: bot.registry.itemsByName.dirt.id, count: 5, sourceStart: 9, sourceEnd: 45, destStart: OUTSIDE })
      assert.deepStrictEqual(drops(), [['drop', 3, 'hotbar', 0, 4], ['drop', 2, 'hotbar', 1, 5]])
      assert.deepStrictEqual([bot.inventory.slots[36], bot.inventory.slots[37].count], [null, 6])
    })

    it('what the bot wears, and holds in the off-hand, is dropped from where it is', async function () {
      const { bot, events, put, drops } = makeBot(version)
      put(5, 'iron_helmet', 1, 2)
      put(8, 'iron_boots', 1, 3)
      put(45, 'shield', 1, 6)
      await out(bot, 5, 'iron_helmet', 1)
      await out(bot, 8, 'iron_boots', 1)
      await out(bot, 45, 'shield', 1)
      assert.deepStrictEqual(drops(), [['drop', 1, 'armor', 0, 2], ['drop', 1, 'armor', 3, 3], ['drop', 1, 'offhand', 1, 6]])
      assert.strictEqual(events.filter(e => e.name === 'open').length, 3, 'the server refuses each without the inventory screen')
      assert.deepStrictEqual([5, 8, 45].map(slot => bot.inventory.slots[slot]), [null, null, null])
    })

    it('a stack in the open container is dropped from it, and one in the bag part of its window from the bag', async function () {
      const { bot, events, put, drops } = makeBot(version)
      const stone = bot.registry.itemsByName.stone.id
      put(9, 'stone', 7, 11)
      const slots = Array(27 + 36).fill(null)
      slots[3] = { name: 'stone', type: stone, count: 10, stackId: 16, slot: 3 }
      slots[27] = bot.inventory.slots[9]
      const window = bot.currentWindow = { id: 5, type: 'container', inventoryStart: 27, slots }
      await bot.transfer({ window, itemType: stone, count: 4, sourceStart: 0, sourceEnd: 27, destStart: OUTSIDE })
      await bot.transfer({ window, itemType: stone, count: 7, sourceStart: 27, sourceEnd: 63, destStart: OUTSIDE })
      assert.deepStrictEqual(drops(), [['drop', 4, 'container', 3, 16], ['drop', 7, 'inventory', 9, 11]])
      assert.strictEqual(events.some(e => e.name === 'open' || e.name === 'close'), false, 'the window that is open stays open')
      assert.strictEqual(bot.inventory.slots[9], null)
    })

    it('moveSlotItem and a click outside the window throw the whole stack', async function () {
      const { bot, put, drops } = makeBot(version)
      put(36, 'dirt', 3, 4)
      put(37, 'dirt', 8, 5)
      await bot.moveSlotItem(36, OUTSIDE)
      await bot.clickWindow(37, 0, 0)
      await bot.clickWindow(OUTSIDE, 0, 0)
      assert.deepStrictEqual(drops(), [['drop', 3, 'hotbar', 0, 4], ['drop', 8, 'hotbar', 1, 5]])
    })

    it('a drop the server refuses is an error, and nothing is taken for dropped', async function () {
      const { bot, put } = makeBot(version, { status: 49 })
      put(36, 'dirt', 3, 4)
      await assert.rejects(out(bot, 36, 'dirt', 3), /dirt.*refused.*49/)
      await assert.rejects(bot.tossStack(bot.inventory.slots[36]), /refused/)
      assert.strictEqual(bot.inventory.slots[36].count, 3)
    })
  })
}
