const http = require('http');
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('MythicPBC is running');
}).listen(process.env.PORT || 3000, '0.0.0.0');

const mineflayer = require('mineflayer');
const config = require('./config.json');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const STEP_INTERVAL = 1500;
const JUMP_DURATION = 500;

let bot;
let reconnectAttempts = 0;
let reconnectTimer;
let behaviorTimer;
let movementTimer;
let jumpTimer;
let nextShortRestAt;
let nextLongRestAt;
let restEndsAt = 0;
let restType;

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function stopActions(currentBot) {
  clearTimeout(movementTimer);
  clearTimeout(jumpTimer);
  movementTimer = undefined;
  jumpTimer = undefined;

  try {
    currentBot.clearControlStates();
  } catch (err) {
    // The connection may already be ending.
  }
}

function startMovement(currentBot) {
  let movementPhase = 0;
  currentBot.setControlState('sneak', true);

  function movementCycle() {
    if (restEndsAt > Date.now() || bot !== currentBot || !currentBot.entity) return;

    switch (movementPhase) {
      case 0:
        currentBot.setControlState('forward', true);
        currentBot.setControlState('back', false);
        currentBot.setControlState('jump', false);
        break;
      case 1:
        currentBot.setControlState('forward', false);
        currentBot.setControlState('back', true);
        currentBot.setControlState('jump', false);
        break;
      case 2:
        currentBot.setControlState('forward', false);
        currentBot.setControlState('back', false);
        currentBot.setControlState('jump', true);
        jumpTimer = setTimeout(() => {
          if (restEndsAt <= Date.now() && bot === currentBot && currentBot.entity) {
            currentBot.setControlState('jump', false);
          }
        }, JUMP_DURATION);
        break;
      case 3:
        currentBot.setControlState('forward', false);
        currentBot.setControlState('back', false);
        currentBot.setControlState('jump', false);
        break;
    }

    movementPhase = (movementPhase + 1) % 4;
    movementTimer = setTimeout(movementCycle, STEP_INTERVAL);
  }

  movementTimer = setTimeout(movementCycle, STEP_INTERVAL);
}

function scheduleBehavior(currentBot, startOnResume = true) {
  clearTimeout(behaviorTimer);
  if (bot !== currentBot || !currentBot.entity) return;

  const now = Date.now();
  if (restEndsAt > now) {
    stopActions(currentBot);
    behaviorTimer = setTimeout(() => scheduleBehavior(currentBot), restEndsAt - now);
    return;
  }

  if (restType) {
    restType = undefined;
    restEndsAt = 0;
    console.log('▶️ Break finished; resuming activity.');
    if (startOnResume) startMovement(currentBot);
  }

  if (now >= nextLongRestAt) {
    beginRest(currentBot, 'long');
    return;
  }

  if (now >= nextShortRestAt) {
    beginRest(currentBot, 'short');
    return;
  }

  behaviorTimer = setTimeout(
    () => scheduleBehavior(currentBot),
    Math.max(1, Math.min(nextShortRestAt, nextLongRestAt) - now)
  );
}

function beginRest(currentBot, type) {
  const isLong = type === 'long';
  const durationMinutes = isLong ? randomBetween(5, 8) : randomBetween(2, 3);
  restType = type;
  restEndsAt = Date.now() + durationMinutes * MINUTE;
  nextShortRestAt = restEndsAt + randomBetween(30, 60) * MINUTE;
  if (isLong) nextLongRestAt = restEndsAt + 3 * HOUR;

  stopActions(currentBot);
  console.log(`☕ ${isLong ? 'Long' : 'Short'} break for ${durationMinutes} minutes.`);
  scheduleBehavior(currentBot);
}

function createBot() {
  const currentBot = mineflayer.createBot({
    host: config.serverHost,
    port: config.serverPort,
    username: config.botUsername,
    auth: 'offline',
    version: config.botVersion || false, // pinned in config.json, e.g. "1.21.4"
    viewDistance: config.botChunk
  });
  bot = currentBot;

  let readyTimer;
  let stableTimer;
  let ended = false;

  currentBot.once('inject_allowed', () => {
    const sendsClientTickEndPacket = currentBot.supportFeature('sendsClientTickEndPacket');
    console.log(`[protocol] Mineflayer ${currentBot.version} (protocol ${currentBot.protocolVersion}), tick_end ${sendsClientTickEndPacket ? 'enabled' : 'not required'}.`);

    const writePacket = currentBot._client.write.bind(currentBot._client);
    let supplementedPackets = 0;
    let teleportConfirms = 0;
    currentBot._client.write = (name, packet) => {
      const result = writePacket(name, packet);
      if (sendsClientTickEndPacket && currentBot._client.state === 'play' && ['position', 'position_look', 'look', 'flying'].includes(name)) {
        writePacket('tick_end', {});
        supplementedPackets += 1;
        if (supplementedPackets <= 3) {
          console.log(`[protocol] ${name} followed by tick_end (#${supplementedPackets}).`);
        }
      }
      if (name === 'teleport_confirm' && teleportConfirms < 3) {
        teleportConfirms += 1;
        console.log(`[protocol] teleport_confirm #${teleportConfirms}: ${JSON.stringify(packet)}.`);
      }
      return result;
    };

    let receivedPositions = 0;
    currentBot._client.on('position', (packet) => {
      if (receivedPositions >= 3) return;
      receivedPositions += 1;
      console.log(`[protocol] server position #${receivedPositions}: ${JSON.stringify({ teleportId: packet.teleportId, x: packet.x, y: packet.y, z: packet.z, yaw: packet.yaw, pitch: packet.pitch })}.`);
    });
  });

  function clearSessionTimers() {
    clearTimeout(readyTimer);
    clearTimeout(stableTimer);
    clearTimeout(behaviorTimer);
    clearTimeout(movementTimer);
    clearTimeout(jumpTimer);
  }

  currentBot.on('spawn', () => {
    clearTimeout(readyTimer);
    clearTimeout(stableTimer);
    stopActions(currentBot);
    stableTimer = setTimeout(() => {
      if (!ended && bot === currentBot) reconnectAttempts = 0;
    }, 60000);
    readyTimer = setTimeout(() => {
      if (ended || bot !== currentBot || !currentBot.entity) return;
      console.log(`✅ ${config.botUsername} is Ready!`);
    }, 3000);

    const now = Date.now();
    if (nextShortRestAt === undefined) nextShortRestAt = now + randomBetween(30, 60) * MINUTE;
    if (nextLongRestAt === undefined) nextLongRestAt = now + 3 * HOUR;
    scheduleBehavior(currentBot, false);
    if (restEndsAt <= now) startMovement(currentBot);
  });

  // AuthMe: answer the server's /register and /login prompts
  const botPassword = process.env.BOT_PASSWORD || config.botPassword;
  let lastAuthAt = 0;
  currentBot.on('messagestr', (message) => {
    if (!botPassword || ended || bot !== currentBot) return;
    const text = message.toLowerCase();
    if (Date.now() - lastAuthAt < 3000) return; // don't spam the prompt

    if (text.includes('/register')) {
      lastAuthAt = Date.now();
      console.log('🔐 Registering...');
      currentBot.chat(`/register ${botPassword} ${botPassword}`);
    } else if (text.includes('/login')) {
      lastAuthAt = Date.now();
      console.log('🔐 Logging in...');
      currentBot.chat(`/login ${botPassword}`);
    }
  });

  currentBot.on('error', (err) => {
    console.error('⚠️ Error:', err);
  });

  currentBot.on('end', () => {
    if (ended) return;
    ended = true;
    clearSessionTimers();
    if (bot === currentBot) bot = undefined;
    console.log('⛔️ Bot Disconnected!');
    if (reconnectTimer) return;

    const delay = Math.min(5000 * 2 ** reconnectAttempts, 60000);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      createBot();
    }, delay);
  });
}

createBot();
