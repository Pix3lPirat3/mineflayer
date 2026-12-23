const { Vec3 } = require('vec3')

module.exports = inject

// Parity wrappers that give Bedrock the mineflayer-java entry-point names, built on the primitives the other bedrock
// plugins already provide (openContainer/openStation, useOn, moveInventoryItem, the trade window). Kept thin so behaviour
// stays consistent with the tested underlying methods.
function inject (bot) {
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))
  const QUICK_BAR_START = 36
  const bedrockOf = (javaSlot) => javaSlot >= QUICK_BAR_START ? javaSlot - QUICK_BAR_START : javaSlot

  const waitWindow = async (ms = 3000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) { if (bot.currentWindow) return bot.currentWindow; await wait(80) }
    return bot.currentWindow || null
  }

  // Open a container/station block and resolve with the window (mineflayer's openBlock/openChest/openContainer contract).
  bot.openBlock = async (block) => { if (typeof bot.openContainer !== 'function') throw new Error('openBlock needs the containers plugin'); bot.openContainer(block); return waitWindow() }
  if (!bot.openChest) bot.openChest = bot.openBlock
  const openStationBlock = async (block) => { if (typeof bot.openStation === 'function') return bot.openStation(block); bot.openContainer(block); return waitWindow() }
  bot.openFurnace = openStationBlock
  bot.openDispenser = openStationBlock
  // Anvil: return the open window with the Java-shaped window methods (mineflayer-java attaches anvil.combine/anvil.rename
  // to the window). Delegate to the verified bot.anvilCombine/bot.anvilRename with a null block (the anvil is already open,
  // so they skip re-opening). Without these a Java-written bot doing `const a = await bot.openAnvil(b); a.rename(i,'x')`
  // throws "a.rename is not a function".
  bot.openAnvil = async (block) => {
    const w = await openStationBlock(block)
    if (w && typeof bot.anvilRename === 'function' && !w.rename) {
      w.rename = (item, name) => bot.anvilRename(null, item, name)
      w.combine = (itemOne, itemTwo, name) => bot.anvilCombine(null, itemOne, itemTwo, name || '')
    }
    return w
  }
  // Enchant table: return the window with the Java-shaped accessors. The computed enchantments[]/xpseed/'ready' layer is
  // filled by the stations plugin from player_enchant_options; here we add the item accessors + a convenience enchant()
  // that delegates to the verified bot.enchant (which drives the full item_stack_request choreography).
  bot.openEnchantmentTable = async (block) => {
    const w = await openStationBlock(block)
    if (w && !w.targetItem) {
      w.targetItem = () => (w.slots || [])[0] || null
      w.lapisItem = () => (w.slots || [])[1] || null
      if (w.enchantments === undefined) w.enchantments = []
      // enchant(item, choice) or enchant(choice): item defaults to the current target slot / first inventory item.
      w.enchant = (a, b) => {
        const choice = typeof a === 'number' ? a : (b ?? 0)
        const item = (typeof a === 'number' || a == null) ? (w.targetItem() || bot.inventory.items()[0]) : a
        return bot.enchant(null, item, choice)
      }
      // Java-parity granular window methods: place the target/lapis, then read w.enchantments (populated from the server's
      // player_enchant_options), then either commit via w.enchant(choice) or pull the item back with takeTargetItem. These
      // place/take into the enchant slots directly (enchanting_input 14, enchanting_lapis 15).
      const placeInto = async (item, containerId, slot, count) => {
        if (!bot._stack) throw new Error('enchant window: stack_request plugin not loaded')
        const { stackReq, stackIdFor, bedrockOf, invContainer } = bot._stack
        const src = (typeof item === 'object' && item && item.name) ? item : bot.inventory.items().find(i => i.name === item || i.type === item)
        if (!src) throw new Error('enchant window: item not found in inventory')
        const bed = bedrockOf(src.slot)
        const n = count ?? 1
        const { response, status } = await stackReq([{ type_id: 'place', legacy_type_id: 1, count: n, source: { slot_type: { container_id: invContainer(bed) }, slot: bed, stack_id: src.stackId ?? 0 }, destination: { slot_type: { container_id: containerId }, slot, stack_id: 0 } }])
        if (status !== 'ok') throw new Error(`enchant window: place rejected (status ${status})`)
        if (src.count > n) { src.count -= n; bot.inventory.updateSlot(src.slot, src) } else bot.inventory.updateSlot(src.slot, null)
        return stackIdFor(response, containerId, slot) // the authoritative stack id the server gave the placed item
      }
      w.putTargetItem = async (item) => {
        const src = (typeof item === 'object' && item && item.name) ? item : bot.inventory.items().find(i => i.name === item || i.type === item)
        w._targetItem = src ? { type: src.type, metadata: src.metadata ?? 0 } : null
        w._targetStackId = await placeInto(item, 'enchanting_input', 14, 1)
        return true
      }
      w.putLapis = async (item = 'lapis_lazuli', count = 1) => { w._lapisStackId = await placeInto(item, 'enchanting_lapis', 15, count); return true }
      w.takeTargetItem = async () => {
        if (!bot._stack) throw new Error('enchant window: stack_request plugin not loaded')
        const { stackReq, invContainer, firstFreeBedrockSlot, playerSlot } = bot._stack
        const dest = firstFreeBedrockSlot()
        if (dest == null) throw new Error('enchant window: no free inventory slot for the target item')
        const { status } = await stackReq([{ type_id: 'take', legacy_type_id: 0, count: 1, source: { slot_type: { container_id: 'enchanting_input' }, slot: 14, stack_id: w._targetStackId ?? 0 }, destination: { slot_type: { container_id: invContainer(dest) }, slot: dest, stack_id: 0 } }])
        if (status === 'ok') {
          w._targetStackId = undefined
          if (w._targetItem) { const back = new (require('prismarine-item')(bot.registry))(w._targetItem.type, 1, w._targetItem.metadata); bot.inventory.updateSlot(playerSlot(dest), back); w._targetItem = null }
        }
        return status === 'ok'
      }
    }
    return w
  }

  // Open an entity that has an inventory (chest/hopper minecart, ...) - Bedrock interacts with it like useOn.
  bot.openEntity = async (entity) => { if (typeof bot.useOn !== 'function') throw new Error('openEntity needs the interact plugin'); bot.useOn(entity); return waitWindow() }
  // Open a villager/wandering-trader and resolve with the parsed trade window.
  bot.openVillager = async (entity) => {
    const ready = new Promise((resolve) => { const to = setTimeout(() => resolve(bot.tradeWindow || null), 6000); bot.once('tradeListReady', (_t, w) => { clearTimeout(to); resolve(w) }) })
    bot.useOn(entity)
    return ready
  }
  // Interact with an entity (alias for useOn); the *At variant ignores the click position on Bedrock (server-validated).
  if (!bot.activateEntity) bot.activateEntity = (entity) => bot.useOn(entity)
  if (!bot.activateEntityAt) bot.activateEntityAt = (entity, _position) => bot.useOn(entity)

  // Java's slot outside the window: what is moved there, or clicked there on the cursor, is thrown on the ground.
  const OUTSIDE = -999
  // Throw `count` of the stack in a slot of a window. A container's window lists the bot's own slots after its own, from
  // inventoryStart on: a stack there is the bag's, so it is dropped from the bag.
  const throwOut = (window, slot, count) => {
    const start = window && window !== bot.inventory ? window.inventoryStart : null
    const item = start != null && slot >= start ? bot.inventory.slots[slot - start + 9] : (window || bot.inventory).slots[slot]
    if (!item) throw new Error(`nothing to throw in slot ${slot}`)
    return bot.tossStack(item, count)
  }

  // Move an item between two Java window slots. Player-inventory slots (>= 9) map onto the tested moveInventoryItem;
  // moving in/out of the open container's slots uses depositItem/withdrawItem. Java hotbar 36..44 -> Bedrock 0..8.
  bot.moveSlotItem = async (sourceSlot, destSlot) => {
    if (destSlot === OUTSIDE) return throwOut(bot.currentWindow, sourceSlot)
    const invStart = bot.currentWindow ? (bot.currentWindow.inventoryStart ?? (bot.currentWindow.slots ? bot.currentWindow.slots.length : 9)) : 9
    const srcInInv = sourceSlot >= invStart || !bot.currentWindow
    const dstInInv = destSlot >= invStart || !bot.currentWindow
    if (srcInInv && dstInInv) { bot.moveInventoryItem(bedrockOf(sourceSlot - (bot.currentWindow ? invStart - 9 : 0)), bedrockOf(destSlot - (bot.currentWindow ? invStart - 9 : 0))); await wait(150); return }
    if (srcInInv && !dstInInv && typeof bot.depositItem === 'function') { bot.depositItem(bedrockOf(sourceSlot - (invStart - 9)), destSlot); await wait(150); return }
    if (!srcInInv && dstInInv && typeof bot.withdrawItem === 'function') { bot.withdrawItem(sourceSlot, bedrockOf(destSlot - (invStart - 9))); await wait(150); return }
    // container -> container: rearrange within the open container. Bedrock addresses both by container_id 'container' + the
    // 0-based slot (same as deposit/withdraw), so one item_stack_request 'place' moves the item across container slots.
    if (!srcInInv && !dstInInv && bot._stack) {
      const it = (bot.currentWindow.slots || [])[sourceSlot]
      await bot._stack.stackReq([{ type_id: 'place', legacy_type_id: 1, count: it ? it.count : 1, source: { slot_type: { container_id: 'container' }, slot: sourceSlot, stack_id: it ? (it.stackId ?? 0) : 0 }, destination: { slot_type: { container_id: 'container' }, slot: destSlot, stack_id: 0 } }])
      await wait(150); return
    }
    throw new Error('moveSlotItem: unsupported slot combination on Bedrock')
  }
  // Put the item at a window slot away into the player inventory (used by the Java station plugins after taking output).
  bot.putAway = async (slot) => {
    if (!bot.currentWindow) return
    const invStart = bot.currentWindow.inventoryStart ?? (bot.currentWindow.slots ? bot.currentWindow.slots.length : 9)
    if (slot < invStart && typeof bot.withdraw === 'function') {
      const it = (bot.currentWindow.slots || [])[slot]
      if (it) { try { await bot.withdraw(it.type, null, it.count) } catch {} }
    }
  }

  // Whether an item use (right-click hold) is currently active - mineflayer-java exposes usingHeldItem.
  Object.defineProperty(bot, 'usingHeldItem', { configurable: true, get () { return !!bot._usingItem } })

  // Deposit items of a type from the player inventory into the open container (mineflayer-java's putSelectedItemRange is
  // the low-level range mover; on Bedrock item moves are the tested bot.deposit, so delegate to it).
  bot.putSelectedItemRange = async (start, end, window, itemType) => {
    if (!bot.currentWindow || typeof bot.deposit !== 'function') return
    const item = bot.inventory.items().find(i => i.type === itemType || i.name === itemType)
    if (item) { try { await bot.deposit(item.type, null, item.count) } catch {} }
  }

  // clickWindow / simpleClick: mineflayer's Java click model over a window. Bedrock has no click packet - moves are
  // item_stack_request. We translate the common clicks: a left/right click on a slot with an empty cursor picks the item
  // up (tracked as bot.inventory.selectedItem), a click on another slot with a held cursor moves it there. This covers
  // the ecosystem's pick-up/place usage; complex shift/drag distributions fall back to moveSlotItem.
  bot.clickWindow = async (slot, mouseButton = 0, mode = 0) => {
    // mode 1 = shift-click (quick-move): send the slot's item to the other area (container <-> inventory), the common
    // "shift-click to deposit/withdraw the stack" that ecosystem code relies on.
    if (mode === 1) {
      const invStart = bot.currentWindow ? (bot.currentWindow.inventoryStart ?? (bot.currentWindow.slots ? bot.currentWindow.slots.length : 9)) : 9
      const it = ((bot.currentWindow && bot.currentWindow.slots) || bot.inventory.slots)[slot]
      if (!it) return
      if (slot < invStart && bot.currentWindow && typeof bot.withdraw === 'function') { try { await bot.withdraw(it.type, null, it.count) } catch {} return }
      if (typeof bot.deposit === 'function' && bot.currentWindow) { try { await bot.deposit(it.type, null, it.count) } catch {} }
      return
    }
    // mode 2 = number-key / hotbar swap: swap the item at `slot` with hotbar slot `mouseButton` (0-8). Java's window uses
    // this for the "press 1-9 to swap" action. Player-inventory only on bedrock (moveInventoryItem swaps when both slots
    // hold items, or moves when the target is empty); the Java hotbar key is already a bedrock 0-8 hotbar slot.
    if (mode === 2) {
      if (typeof bot.moveInventoryItem !== 'function') return
      const bedrockSlot = (slot >= QUICK_BAR_START) ? slot - QUICK_BAR_START : slot
      bot.moveInventoryItem(bedrockSlot, mouseButton & 7); await wait(200)
      return
    }
    // mode 4 = drop key (Q): mouseButton 0 drops one, 1 drops the whole stack. Bedrock uses toss/tossStack.
    if (mode === 4) {
      const it = ((bot.currentWindow && bot.currentWindow.slots) || bot.inventory.slots)[slot]
      if (!it) return
      if (mouseButton === 1 && typeof bot.tossStack === 'function') { try { await bot.tossStack(it) } catch {} } else if (typeof bot.toss === 'function') { try { await bot.toss(it.type, it.metadata ?? null, 1) } catch {} }
      return
    }
    // mode 0 = the two-click cursor model: first click picks the slot up, the next click places it.
    if (bot._cursorSlot == null) { bot._cursorSlot = slot; bot._cursorFrom = slot; return }
    const from = bot._cursorFrom
    bot._cursorSlot = null; bot._cursorFrom = null
    if (from !== slot) return bot.moveSlotItem(from, slot)
  }
  bot.simpleClick = { leftMouse: (slot) => bot.clickWindow(slot, 0, 0), rightMouse: (slot) => bot.clickWindow(slot, 1, 0) }

  // Set a command block's command (Bedrock command_block_update). Position is a Vec3/block position. Java-parity guards:
  // must be in creative, and the target must actually be a command block; trackOutput defaults to false like Java (the
  // bedrock version previously defaulted it true and skipped both guards).
  bot.setCommandBlock = (pos, command, options = {}) => {
    if (bot.game && bot.game.gameMode !== 'creative') throw new Error('setCommandBlock: the bot must be in creative mode')
    const bp = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }
    if (typeof bot.blockAt === 'function') {
      const block = bot.blockAt(new Vec3(bp.x, bp.y, bp.z))
      if (block && block.name && !/command_block/.test(block.name)) throw new Error('setCommandBlock: target block is not a command block (' + block.name + ')')
    }
    const send = (n, p) => { if (typeof bot._client.queue === 'function') bot._client.queue(n, p); else bot._client.write(n, p) }
    // The schema field names/types are exact: mode is a mapped string (impulse/repeat/chain), needs_redstone/conditional
    // are bools. The old code sent mode as an int + redstone_mode/is_conditional, which failed to serialize entirely.
    const MODES = ['impulse', 'repeat', 'chain']
    send('command_block_update', {
      is_block: true,
      position: bp,
      mode: typeof options.mode === 'string' ? options.mode : (MODES[options.mode ?? 0] || 'impulse'),
      needs_redstone: !options.alwaysActive, // Java alwaysActive => does not need redstone
      conditional: !!options.conditional,
      command: command || '',
      last_output: '',
      name: options.name || '',
      filtered_name: '', // 1.26.x adds this string field; omitting it fails serialization
      should_track_output: options.trackOutput ?? false,
      tick_delay: options.tickDelay ?? 0,
      execute_on_first_tick: options.executeOnFirstTick ?? true
    })
  }

  // Server transfer (Bedrock 'transfer' packet asks the client to move to another server). Renamed from bot.transfer to
  // avoid colliding with mineflayer-java's bot.transfer (an ITEM mover) - calling the Java contract here used to risk
  // bouncing the bot to another server. bot.transferServer is the Bedrock-only intent, spelled unambiguously.
  bot.transferServer = (options = {}) => {
    const send = (n, p) => { if (typeof bot._client.queue === 'function') bot._client.queue(n, p); else bot._client.write(n, p) }
    if (!options.host) throw new Error('transferServer: host required')
    send('transfer', { server_address: options.host, server_port: options.port ?? 19132 })
  }

  // Java-parity bot.transfer(options): move items between window slot ranges (index.d.ts TransferOptions). Moves matching
  // items from [sourceStart,sourceEnd) into free/stackable slots in [destStart,destEnd), up to `count` items. A full-stack
  // move uses bot.moveSlotItem; a PARTIAL move (need < the source stack) uses a count-limited item_stack_request 'place'
  // so the exact count is honoured (Java splits stacks the same way). A destStart of -999 throws the items on the ground.
  bot.transfer = async (options = {}) => {
    const win = options.window || bot.currentWindow || bot.inventory
    const slots = (win && win.slots) || []
    const itemType = typeof options.itemType === 'string'
      ? (bot.registry.itemsByName[options.itemType] && bot.registry.itemsByName[options.itemType].id)
      : options.itemType
    const meta = options.metadata
    let need = options.count == null ? Infinity : options.count
    const sStart = options.sourceStart ?? 0
    const sEnd = options.sourceEnd ?? slots.length
    const dStart = options.destStart ?? 0
    const dEnd = options.destEnd ?? slots.length
    const findDest = () => {
      for (let d = dStart; d < dEnd; d++) if (!slots[d]) return d // prefer empty
      for (let d = dStart; d < dEnd; d++) { const it = slots[d]; if (it && it.type === itemType && it.count < (it.stackSize ?? 64)) return d }
      return null
    }
    // Move exactly `count` items from one player-inventory slot to another. Bedrock rejects a partial stack split unless
    // the inventory SCREEN is open (a raw closed-inventory split returns status 50), so open it around the move. The
    // count-limited move is bot.moveInventoryItem (authoritative stack ids + local relocation). Container moves stay whole.
    const movePartial = async (srcSlot, dstSlot, count) => {
      if (bot.currentWindow || typeof bot.moveInventoryItem !== 'function') return bot.moveSlotItem(srcSlot, dstSlot)
      const closeInv = (bot._stack && bot._stack.withInventoryOpen) ? await bot._stack.withInventoryOpen() : (() => {})
      bot.moveInventoryItem(bedrockOf(srcSlot), bedrockOf(dstSlot), count)
      await wait(400)
      try { closeInv() } catch {}
      await wait(150)
    }
    let moved = 0
    for (let s = sStart; s < sEnd && need > 0; s++) {
      const it = slots[s]
      if (!it || it.type !== itemType) continue
      if (meta != null && it.metadata !== meta) continue
      const dest = dStart === OUTSIDE ? OUTSIDE : findDest()
      if (dest == null) break
      const take = Math.min(need, it.count)
      if (dest === OUTSIDE) await throwOut(win, s, take)
      else if (take >= it.count) await bot.moveSlotItem(s, dest)
      else await movePartial(s, dest, take)
      moved += take
      need -= take
    }
    return moved
  }

  // bot.elytraFly is implemented in the client_input plugin (it needs the player_auth_input flag stream); not stubbed here.

  // Genuinely Bedrock-different surfaces, stubbed so ecosystem code that reads them does not crash on a Bedrock bot
  // (see the parity gap map). Explosion damage is server-authoritative on Bedrock (knockback arrives as set_entity_motion),
  // so the Java client-side damage calc does not apply; teams and the tablist header/footer have no Bedrock equivalent
  // (scoreboard covers the rest, and bot.teamMap is kept as {} by scoreboard.js).
  if (!bot.getExplosionDamages) bot.getExplosionDamages = () => null
  bot.teams = bot.teams || {}
  // Seed the tablist header/footer as ChatMessage objects (not bare strings) so ecosystem code that calls
  // header.toString()/toAnsi()/toMotd() works. Bedrock has no header/footer packet, so they stay empty.
  if (!bot.tablist) {
    const ChatMessage = require('prismarine-chat')(bot.registry)
    bot.tablist = { header: new ChatMessage(''), footer: new ChatMessage('') }
  }
}
