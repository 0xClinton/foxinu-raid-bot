const http = require('http');
http.createServer((req, res) => res.end('FOX INU RAID BOT IS RUNNING')).listen(process.env.PORT || 10000);
const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');

// ---------- CONFIG ----------
const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('BOT_TOKEN is missing. Set it before starting the bot.');
  process.exit(1);
}

const POINTS_PER_RAID = 10;
const MIN_CLAIM_DELAY_MS = 15 * 1000;        // reject claims made too fast after raid starts
const RAID_DURATION_MS = 2 * 60 * 60 * 1000; // raids auto-close after 2 hours
const LEADERBOARD_COOLDOWN_MS = 30 * 1000;   // per-chat cooldown for the leaderboard button
const COUNTER_UPDATE_MS = 3000;              // throttle for live counter edits
const DB_FILE = 'db.json';

const bot = new TelegramBot(token, { polling: true });
console.log('FOX INU RAID BOT RUNNING...');

bot.on('polling_error', (e) => console.error('polling_error:', e.message));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

// ---------- DB (per chat, atomic writes, debounced) ----------
// Shape: { chats: { [chatId]: { points: {[userId]: {name, points, raids}}, totalRaids, activeRaid } } }
let db = { chats: {} };
try {
  if (fs.existsSync(DB_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (parsed.chats) {
      db = parsed;
    } else if (parsed.points) {
      // Old single-group format: adopted by the first group that uses the bot.
      db = { chats: {}, legacy: { points: parsed.points, totalRaids: parsed.totalRaids || 0 } };
    }
  }
} catch (e) {
  console.error('Could not read db.json, starting fresh:', e.message);
}

let saveTimer = null;
function writeDbNow() {
  try {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE); // atomic replace, no half-written file on crash
  } catch (e) {
    console.error('DB save failed:', e.message);
  }
}
function saveDb() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; writeDbNow(); }, 500);
}
function flushAndExit() {
  if (saveTimer) clearTimeout(saveTimer);
  writeDbNow();
  process.exit(0);
}
process.on('SIGINT', flushAndExit);
process.on('SIGTERM', flushAndExit);

function chatData(chatId) {
  const k = String(chatId);
  if (!db.chats[k]) db.chats[k] = { points: {}, totalRaids: 0, activeRaid: null };
  if (db.legacy) {
    db.chats[k].points = db.legacy.points || {};
    db.chats[k].totalRaids = db.legacy.totalRaids || 0;
    delete db.legacy;
    saveDb();
  }
  return db.chats[k];
}

// ---------- RUNTIME STATE (timers etc. that are not saved) ----------
const expiryTimers = new Map();   // chatId -> Timeout
const counterTimers = new Map();  // chatId -> Timeout
const lastLeaderboardAt = new Map(); // chatId -> timestamp

// ---------- HELPERS ----------
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function parseTweetLink(input) {
  let u;
  try { u = new URL(input); } catch (e) { return null; }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^(www\.|mobile\.)/, '');
  if (host !== 'x.com' && host !== 'twitter.com') return null;
  const m = u.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/);
  if (!m) return null;
  return { username: m[1], tweetId: m[2], link: `https://x.com/${m[1]}/status/${m[2]}` };
}

function isGroup(msg) {
  return msg.chat.type === 'group' || msg.chat.type === 'supergroup';
}

async function isAdmin(msg) {
  const chatId = msg.chat.id;
  // Admin posting anonymously "as the group"
  if (msg.sender_chat && msg.sender_chat.id === chatId) return true;
  if (!msg.from) return false;
  try {
    const member = await bot.getChatMember(chatId, msg.from.id);
    return member.status === 'creator' || member.status === 'administrator';
  } catch (e) {
    return false;
  }
}

function displayName(user) {
  return user.username || user.first_name || String(user.id);
}

function buildKeyboard(raid, closed = false) {
  const lb = [{ text: '📊 Leaderboard', callback_data: 'show_leaderboard' }];
  if (closed) return { inline_keyboard: [lb] };
  const count = raid.raiders.length;
  const doneText = `✅ DONE - I Raided (+${POINTS_PER_RAID})` + (count ? ` • ${count}` : '');
  const id = raid.tweetId;
  return {
    inline_keyboard: [
      [
        { text: '❤️ Like', url: `https://x.com/intent/like?tweet_id=${id}` },
        { text: '🔁 Retweet', url: `https://x.com/intent/retweet?tweet_id=${id}` }
      ],
      [
        { text: '💬 Comment', url: `https://x.com/intent/post?in_reply_to=${id}` },
        { text: '👤 Follow', url: `https://x.com/intent/follow?screen_name=${raid.username}` }
      ],
      [{ text: doneText, callback_data: 'raid_done' }],
      lb
    ]
  };
}

function leaderboardText(chat) {
  const sorted = Object.values(chat.points).sort((a, b) => b.points - a.points).slice(0, 10);
  let text = '🏆 <b>FOX INU RAID LEADERBOARD</b> 🏆\n\n';
  if (sorted.length === 0) text += 'No raiders yet. Be the first!';
  sorted.forEach((u, i) => {
    const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
    text += `${medal} ${esc(u.name)} - ${u.points} pts (${u.raids} raids)\n`;
  });
  return text;
}

// Live raider counter on the pinned message (throttled to avoid Telegram rate limits)
function scheduleCounterUpdate(chatId) {
  if (counterTimers.has(chatId)) return;
  counterTimers.set(chatId, setTimeout(async () => {
    counterTimers.delete(chatId);
    const raid = chatData(chatId).activeRaid;
    if (!raid) return;
    try {
      await bot.editMessageReplyMarkup(buildKeyboard(raid), { chat_id: chatId, message_id: raid.messageId });
    } catch (e) { /* "message is not modified" etc. is harmless */ }
  }, COUNTER_UPDATE_MS));
}

function scheduleExpiry(chatId) {
  const raid = chatData(chatId).activeRaid;
  if (!raid) return;
  if (expiryTimers.has(chatId)) clearTimeout(expiryTimers.get(chatId));
  const delay = Math.max(0, raid.expiresAt - Date.now());
  expiryTimers.set(chatId, setTimeout(() => {
    closeRaid(chatId, '⏰ Raid time is up!').catch((e) => console.error('expiry close failed:', e.message));
  }, delay));
}

async function closeRaid(chatId, headline) {
  const chat = chatData(chatId);
  const raid = chat.activeRaid;
  if (!raid) return false;

  if (expiryTimers.has(chatId)) { clearTimeout(expiryTimers.get(chatId)); expiryTimers.delete(chatId); }
  if (counterTimers.has(chatId)) { clearTimeout(counterTimers.get(chatId)); counterTimers.delete(chatId); }
  chat.activeRaid = null;
  saveDb();

  try { await bot.unpinChatMessage(chatId, { message_id: raid.messageId }); } catch (e) {}
  try {
    await bot.editMessageReplyMarkup(buildKeyboard(raid, true), { chat_id: chatId, message_id: raid.messageId });
  } catch (e) {}
  try {
    await bot.sendMessage(
      chatId,
      `${headline}\n${raid.raiders.length} raiders claimed +${POINTS_PER_RAID} pts.\n\n🌕 TO THE MOON!`
    );
  } catch (e) {}
  return true;
}

// Resume timers for raids that were active when the bot last stopped
for (const chatId of Object.keys(db.chats)) {
  if (db.chats[chatId].activeRaid) scheduleExpiry(chatId);
}

// ---------- /raid ----------
bot.onText(/^\/raid(?:@\w+)?(?:\s+(\S+))?\s*$/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isGroup(msg)) return bot.sendMessage(chatId, 'Use /raid inside your group.');
  if (!(await isAdmin(msg))) return bot.sendMessage(chatId, 'Only admins can start a raid.');

  const parsed = match[1] ? parseTweetLink(match[1].trim()) : null;
  if (!parsed) return bot.sendMessage(chatId, 'Usage: /raid https://x.com/username/status/123...');

  const chat = chatData(chatId);
  if (chat.activeRaid) {
    return bot.sendMessage(chatId, 'A raid is already running. Use /endraid to close it first.');
  }

  try { await bot.deleteMessage(chatId, msg.message_id); } catch (e) {}

  const { username, tweetId, link } = parsed;
  const raid = {
    messageId: null,
    link, tweetId, username,
    raiders: [],
    startedAt: Date.now(),
    expiresAt: Date.now() + RAID_DURATION_MS
  };

  const text =
`🚨 <b>NEW RAID - FOX INU TO THE MOON</b> 🚨

Tweet by @${esc(username)}
${esc(link)}

🎯 <b>TARGET:</b> 100 Likes | 50 RTs | 50 Comments

🦊 <b>RAID NOW - CLICK ALL 4:</b>
1. Like ❤️
2. Retweet 🔁
3. Comment 💬
4. Follow 👤

Then click ✅ DONE below to earn +${POINTS_PER_RAID} points!

🌕 <b>RUNWAY IS CLEAR - TO THE MOON!</b>`;

  const sent = await bot.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    disable_web_page_preview: false,
    reply_markup: buildKeyboard(raid)
  });

  raid.messageId = sent.message_id;
  chat.activeRaid = raid;
  chat.totalRaids = (chat.totalRaids || 0) + 1;
  saveDb();
  scheduleExpiry(chatId);

  try { await bot.pinChatMessage(chatId, sent.message_id); } catch (e) {}
});

// ---------- BUTTONS ----------
bot.on('callback_query', async (q) => {
  try {
    if (!q.message) return bot.answerCallbackQuery(q.id);
    const chatId = q.message.chat.id;
    const chat = chatData(chatId);

    if (q.data === 'raid_done') {
      const raid = chat.activeRaid;
      if (!raid || raid.messageId !== q.message.message_id) {
        return bot.answerCallbackQuery(q.id, { text: 'This raid is over. Wait for the next one.', show_alert: true });
      }
      const userId = q.from.id;
      if (raid.raiders.includes(userId)) {
        return bot.answerCallbackQuery(q.id, { text: 'You already claimed this raid!', show_alert: true });
      }
      const elapsed = Date.now() - raid.startedAt;
      if (elapsed < MIN_CLAIM_DELAY_MS) {
        const wait = Math.ceil((MIN_CLAIM_DELAY_MS - elapsed) / 1000);
        return bot.answerCallbackQuery(q.id, {
          text: `Too fast! Do the raid actions first, then claim (wait ${wait}s).`,
          show_alert: true
        });
      }

      raid.raiders.push(userId);
      const key = String(userId);
      if (!chat.points[key]) chat.points[key] = { name: displayName(q.from), points: 0, raids: 0 };
      chat.points[key].points += POINTS_PER_RAID;
      chat.points[key].raids += 1;
      chat.points[key].name = displayName(q.from);
      saveDb();

      scheduleCounterUpdate(chatId);
      return bot.answerCallbackQuery(q.id, {
        text: `+${POINTS_PER_RAID} points! Total: ${chat.points[key].points} pts`,
        show_alert: true
      });
    }

    if (q.data === 'show_leaderboard') {
      const now = Date.now();
      if (now - (lastLeaderboardAt.get(chatId) || 0) < LEADERBOARD_COOLDOWN_MS) {
        return bot.answerCallbackQuery(q.id, { text: 'Leaderboard was just posted, scroll up!' });
      }
      lastLeaderboardAt.set(chatId, now);
      await bot.answerCallbackQuery(q.id);
      return bot.sendMessage(chatId, leaderboardText(chat), { parse_mode: 'HTML' });
    }

    return bot.answerCallbackQuery(q.id);
  } catch (e) {
    console.error('callback_query error:', e.message);
    try { await bot.answerCallbackQuery(q.id); } catch (_) {}
  }
});

// ---------- COMMANDS ----------
bot.onText(/^\/leaderboard(?:@\w+)?\s*$/, (msg) => {
  if (!isGroup(msg)) return bot.sendMessage(msg.chat.id, 'Use /leaderboard inside your group.');
  bot.sendMessage(msg.chat.id, leaderboardText(chatData(msg.chat.id)), { parse_mode: 'HTML' });
});

bot.onText(/^\/mypoints(?:@\w+)?\s*$/, (msg) => {
  if (!isGroup(msg) || !msg.from) return bot.sendMessage(msg.chat.id, 'Use /mypoints inside your group.');
  const u = chatData(msg.chat.id).points[String(msg.from.id)];
  if (!u) return bot.sendMessage(msg.chat.id, 'You have 0 pts. Raid to earn!');
  bot.sendMessage(msg.chat.id, `🦊 @${esc(u.name)}\nPoints: ${u.points}\nRaids: ${u.raids}`, { parse_mode: 'HTML' });
});

bot.onText(/^\/stats(?:@\w+)?\s*$/, (msg) => {
  if (!isGroup(msg)) return;
  const chat = chatData(msg.chat.id);
  const raiders = Object.keys(chat.points).length;
  const total = Object.values(chat.points).reduce((s, u) => s + u.points, 0);
  bot.sendMessage(
    msg.chat.id,
    `📈 Raids run: ${chat.totalRaids}\n🦊 Raiders: ${raiders}\n💰 Points given: ${total}`
  );
});

bot.onText(/^\/endraid(?:@\w+)?\s*$/, async (msg) => {
  if (!isGroup(msg)) return;
  if (!(await isAdmin(msg))) return;
  const closed = await closeRaid(msg.chat.id, '✅ Raid closed!');
  if (!closed) bot.sendMessage(msg.chat.id, 'No active raid.');
});

// /addpoints <amount>  (reply to the user's message)  — amount can be negative
bot.onText(/^\/addpoints(?:@\w+)?\s+(-?\d+)\s*$/, async (msg, match) => {
  if (!isGroup(msg)) return;
  if (!(await isAdmin(msg))) return;
  const target = msg.reply_to_message && msg.reply_to_message.from;
  if (!target || target.is_bot) {
    return bot.sendMessage(msg.chat.id, 'Reply to a member\'s message: /addpoints 50');
  }
  const amount = parseInt(match[1], 10);
  const chat = chatData(msg.chat.id);
  const key = String(target.id);
  if (!chat.points[key]) chat.points[key] = { name: displayName(target), points: 0, raids: 0 };
  chat.points[key].points = Math.max(0, chat.points[key].points + amount);
  chat.points[key].name = displayName(target);
  saveDb();
  bot.sendMessage(
    msg.chat.id,
    `✅ ${esc(chat.points[key].name)} now has ${chat.points[key].points} pts.`,
    { parse_mode: 'HTML' }
  );
});

// /resetpoints confirm
bot.onText(/^\/resetpoints(?:@\w+)?(?:\s+(\S+))?\s*$/, async (msg, match) => {
  if (!isGroup(msg)) return;
  if (!(await isAdmin(msg))) return;
  if (match[1] !== 'confirm') {
    return bot.sendMessage(msg.chat.id, '⚠️ This wipes ALL points in this group. Send /resetpoints confirm to proceed.');
  }
  const chat = chatData(msg.chat.id);
  chat.points = {};
  saveDb();
  bot.sendMessage(msg.chat.id, '🧹 All points have been reset.');
});

bot.onText(/^\/start(?:@\w+)?\s*$/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    '🦊 FOX INU RAID BOT - TO THE MOON\n\n' +
    'Admins:\n' +
    '/raid <x link> - start a raid\n' +
    '/endraid - close the raid\n' +
    '/addpoints <n> - reply to a member to add/remove points\n' +
    '/resetpoints confirm - wipe points\n\n' +
    'Members: tap the buttons, then ✅ DONE\n' +
    'Check: /leaderboard | /mypoints | /stats'
  );
});
