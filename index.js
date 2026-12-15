process.env.NTBA_FIX_319 = '1'; // silences node-telegram-bot-api deprecation warnings
process.env.NTBA_FIX_350 = '1';

const TelegramBot = require('node-telegram-bot-api');

// ---------- CONFIG ----------
const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('BOT_TOKEN is missing. Set it before starting the bot.');
  process.exit(1);
}

const RAID_DURATION_MS = 2 * 60 * 60 * 1000; // raids auto-close after 2 hours
const COUNTER_UPDATE_MS = 3000;              // throttle for live counter edits

const bot = new TelegramBot(token, { polling: true });
console.log('FOX INU RAID BOT RUNNING...');

bot.on('polling_error', (e) => console.error('polling_error:', e.message));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

// ---------- STATE (in memory, one raid per group) ----------
const raids = new Map();         // chatId -> { messageId, tweetId, username, link, raiders:Set, expiryTimer, counterTimer }
const startingRaid = new Set();  // chatIds currently starting a raid (prevents double /raid)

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
  if (msg.sender_chat && msg.sender_chat.id === chatId) return true; // anonymous admin
  if (!msg.from) return false;
  try {
    const member = await bot.getChatMember(chatId, msg.from.id);
    return member.status === 'creator' || member.status === 'administrator';
  } catch (e) {
    return false;
  }
}

function buildKeyboard(raid) {
  const count = raid.raiders.size;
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
      [{ text: `✅ I Raided${count ? ` • ${count}` : ''}`, callback_data: 'raid_done' }]
    ]
  };
}

// Live raider counter on the raid message (throttled to avoid Telegram rate limits)
function scheduleCounterUpdate(chatId) {
  const raid = raids.get(chatId);
  if (!raid || raid.counterTimer) return;
  raid.counterTimer = setTimeout(async () => {
    raid.counterTimer = null;
    if (raids.get(chatId) !== raid) return;
    try {
      await bot.editMessageReplyMarkup(buildKeyboard(raid), { chat_id: chatId, message_id: raid.messageId });
    } catch (e) { /* "message is not modified" etc. is harmless */ }
  }, COUNTER_UPDATE_MS);
}

async function closeRaid(chatId, headline) {
  const raid = raids.get(chatId);
  if (!raid) return false;
  raids.delete(chatId);
  clearTimeout(raid.expiryTimer);
  clearTimeout(raid.counterTimer);

  try { await bot.unpinChatMessage(chatId, { message_id: raid.messageId }); } catch (e) {}
  try {
    // Remove the buttons from the old raid message
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: raid.messageId });
  } catch (e) {}
  try {
    await bot.sendMessage(chatId, `${headline}\n🦊 ${raid.raiders.size} raiders joined.\n\n🌕 TO THE MOON!`);
  } catch (e) {}
  return true;
}

// ---------- /raid ----------
bot.onText(/^\/raid(?:@\w+)?(?:\s+(\S+))?\s*$/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isGroup(msg)) return bot.sendMessage(chatId, 'Use /raid inside your group.');
  if (startingRaid.has(chatId)) return;
  startingRaid.add(chatId);

  try {
    if (!(await isAdmin(msg))) return bot.sendMessage(chatId, 'Only admins can start a raid.');

    const parsed = match[1] ? parseTweetLink(match[1].trim()) : null;
    if (!parsed) return bot.sendMessage(chatId, 'Usage: /raid https://x.com/username/status/123...');

    if (raids.has(chatId)) {
      return bot.sendMessage(chatId, 'A raid is already running. Use /endraid to close it first.');
    }

    try { await bot.deleteMessage(chatId, msg.message_id); } catch (e) {}

    const { username, tweetId, link } = parsed;
    const raid = { messageId: null, tweetId, username, link, raiders: new Set(), expiryTimer: null, counterTimer: null };

    const text =
`🚨 <b>NEW RAID - FOX INU TO THE MOON</b> 🚨

Tweet by @${esc(username)}
${esc(link)}

🎯 <b>TARGET:</b> 100 Likes | 50 RTs | 50 Comments

🦊 <b>RAID NOW - TAP ALL 4:</b>
1. Like ❤️
2. Retweet 🔁
3. Comment 💬
4. Follow 👤

Then tap ✅ I Raided so we can see how many of us showed up!

🌕 <b>RUNWAY IS CLEAR - TO THE MOON!</b>`;

    const sent = await bot.sendMessage(chatId, text, {
      parse_mode: 'HTML',
      reply_markup: buildKeyboard(raid)
    });

    raid.messageId = sent.message_id;
    raids.set(chatId, raid);
    raid.expiryTimer = setTimeout(() => {
      closeRaid(chatId, '⏰ Raid time is up!').catch((e) => console.error('expiry close failed:', e.message));
    }, RAID_DURATION_MS);

    try {
      await bot.pinChatMessage(chatId, sent.message_id);
    } catch (e) {
      console.error('Pin failed (give the bot "Pin messages" admin right):', e.message);
    }
  } catch (e) {
    console.error('/raid failed:', e.message);
    try { await bot.sendMessage(chatId, '⚠️ Could not start the raid. Make sure the bot is an admin in this group.'); } catch (_) {}
  } finally {
    startingRaid.delete(chatId);
  }
});

// ---------- BUTTON ----------
bot.on('callback_query', async (q) => {
  try {
    if (!q.message || q.data !== 'raid_done') return bot.answerCallbackQuery(q.id);
    const chatId = q.message.chat.id;
    const raid = raids.get(chatId);

    if (!raid || raid.messageId !== q.message.message_id) {
      return bot.answerCallbackQuery(q.id, { text: 'This raid is over. Wait for the next one.', show_alert: true });
    }
    if (raid.raiders.has(q.from.id)) {
      return bot.answerCallbackQuery(q.id, { text: 'You already checked in. Thanks! 🦊' });
    }
    raid.raiders.add(q.from.id);
    scheduleCounterUpdate(chatId);
    return bot.answerCallbackQuery(q.id, { text: 'Thanks for raiding! 🦊🚀' });
  } catch (e) {
    console.error('callback_query error:', e.message);
    try { await bot.answerCallbackQuery(q.id); } catch (_) {}
  }
});

// ---------- COMMANDS ----------
bot.onText(/^\/endraid(?:@\w+)?\s*$/, async (msg) => {
  if (!isGroup(msg)) return;
  if (!(await isAdmin(msg))) return;
  const closed = await closeRaid(msg.chat.id, '✅ Raid closed!');
  if (!closed) bot.sendMessage(msg.chat.id, 'No active raid.');
});

bot.onText(/^\/start(?:@\w+)?(?:\s.*)?$/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    '🦊 FOX INU RAID BOT - TO THE MOON\n\n' +
    'Admins:\n' +
    '/raid <x link> - start a raid\n' +
    '/endraid - close the raid\n\n' +
    'Members: tap Like, Retweet, Comment and Follow, then ✅ I Raided.\n\n' +
    'Make me an admin with Delete + Pin permissions so raids work properly.'
  );
});
