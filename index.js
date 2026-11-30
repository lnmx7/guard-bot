require('./env'); // يقرأ .env
/*
 * Guard Bot | بوت الإدارة والحماية
 * discord.js v14
 * الأوامر: /ban /kick /timeout /untimeout /clear /warn /warnings /clearwarns
 *          /lock /unlock /slowmode /setlog /protect /automod /help
 */
const fs = require('fs');

/* حفظ مؤجّل وآمن: يجمّع الكتابات (مرة كل 3 ثواني كحد أقصى) بدل إعادة كتابة الملف كاملاً مع كل حدث، ويحفظ فوراً عند الإغلاق */
const saveLater = (() => {
  const timers = new Map(), pend = new Map();
  const flush = f => { const g = pend.get(f); if (!g) return; pend.delete(f); try { fs.writeFileSync(f + '.tmp', JSON.stringify(g())); fs.renameSync(f + '.tmp', f); } catch (e) { console.error('save failed:', e.message); } };
  process.on('exit', () => { for (const f of [...pend.keys()]) flush(f); });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
  return (f, get, ms = 3000) => { pend.set(f, get); if (!timers.has(f)) timers.set(f, setTimeout(() => { timers.delete(f); flush(f); }, ms).unref()); };
})();

const path = require('path');
const {
  Client, GatewayIntentBits, Events, ChannelType, PermissionFlagsBits: P, MessageFlags,
  EmbedBuilder, SlashCommandBuilder, Options
} = require('discord.js');

/* تقليل استهلاك الذاكرة: ما نخزّن إلا اللي يحتاجه البوت فعلاً */
const LEAN = {
  makeCache: Options.cacheWithLimits({ MessageManager: 0, GuildEmojiManager: 0, GuildStickerManager: 0, StageInstanceManager: 0, GuildScheduledEventManager: 0, GuildInviteManager: 0, GuildBanManager: 0, PresenceManager: 0, ReactionManager: 0, ReactionUserManager: 0 }),
  sweepers: { users: { interval: 3600, filter: () => u => u.id !== u.client.user?.id } },
};


/* ───────────── الإعدادات ───────────── */
const PLACEHOLDER = 'ضع توكن البوت هنا';
let config = {};
try {
  config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
} catch (e) {
  console.log('⚠️ تعذّرت قراءة config.json، سيتم استخدام القيم الافتراضية:', e.message);
}
const num = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : d; };
const TOKEN = process.env.DISCORD_TOKEN || config.token;
const AUTOMOD = config.automod !== false;                      // الحماية التلقائية (تحتاج Message Content Intent)
let SPAM_MSGS = num(config.spamMessages, 5, 2, 30);
let SPAM_SECS = num(config.spamSeconds, 5, 1, 60);
let SPAM_TIMEOUT_MIN = num(config.spamTimeoutMinutes, 5, 1, 1440);
let WARN_LIMIT = num(config.warnLimit, 3, 1, 20);
let WARN_TIMEOUT_MIN = num(config.warnTimeoutMinutes, 60, 1, 40320);

/* تعديلات /automod تُحفظ في automod.json وتتفوق على config.json عند التشغيل */
const AM_FILE = path.join(__dirname, 'automod.json');
try {
  const o = JSON.parse(fs.readFileSync(AM_FILE, 'utf8'));
  SPAM_MSGS = num(o.spamMessages, SPAM_MSGS, 2, 30); SPAM_SECS = num(o.spamSeconds, SPAM_SECS, 1, 60);
  SPAM_TIMEOUT_MIN = num(o.spamTimeoutMinutes, SPAM_TIMEOUT_MIN, 1, 1440);
  WARN_LIMIT = num(o.warnLimit, WARN_LIMIT, 1, 20); WARN_TIMEOUT_MIN = num(o.warnTimeoutMinutes, WARN_TIMEOUT_MIN, 1, 40320);
} catch { /* ما فيه تعديلات محفوظة */ }
function saveAutomod() {
  const data = { spamMessages: SPAM_MSGS, spamSeconds: SPAM_SECS, spamTimeoutMinutes: SPAM_TIMEOUT_MIN, warnLimit: WARN_LIMIT, warnTimeoutMinutes: WARN_TIMEOUT_MIN };
  try { fs.writeFileSync(AM_FILE + '.tmp', JSON.stringify(data, null, 2)); fs.renameSync(AM_FILE + '.tmp', AM_FILE); } catch (e) { console.error('تعذّر حفظ automod.json:', e.message); }
}

if (!TOKEN || TOKEN === PLACEHOLDER) {
  console.log('❌ ضع توكن البوت في config.json (الحقل token) أو في متغير البيئة DISCORD_TOKEN');
  process.exit(1);
}

/* ───────────── التخزين (data.json) ───────────── */
const DATA_FILE = path.join(__dirname, 'data.json');
let data = { guilds: {}, warns: {} };
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  data.guilds = raw.guilds || {};
  data.warns = raw.warns || {};
} catch { /* أول تشغيل */ }

function save() { saveLater(DATA_FILE, () => data); }
const settings = gid => (data.guilds[gid] = data.guilds[gid] || { logId: null, links: false, spam: false, mentions: 0 });

/* ───────────── العميل ───────────── */
const intents = [GatewayIntentBits.Guilds];
if (AUTOMOD) intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
const client = new Client({ ...LEAN, intents });

const EPH = MessageFlags.Ephemeral;
const COLORS = { ok: 0x2ecc71, bad: 0xe74c3c, warn: 0xf1c40f, info: 0x5865f2 };
const NO_REASON = 'لم يتم تحديد سبب';
const errEmbed = t => new EmbedBuilder().setColor(COLORS.bad).setDescription('❌ ' + t);
const okEmbed = t => new EmbedBuilder().setColor(COLORS.ok).setDescription(t);

/* ───────────── تعريف الأوامر ───────────── */
const reasonOpt = o => o.setName('reason').setDescription('السبب').setMaxLength(400);
const userOpt = o => o.setName('user').setDescription('العضو').setRequired(true);
const chanOpt = o => o.setName('channel').setDescription('الروم (الافتراضي الروم الحالي)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

const commands = [
  new SlashCommandBuilder().setName('ban').setDescription('حظر عضو من السيرفر')
    .addUserOption(userOpt).addStringOption(reasonOpt)
    .addIntegerOption(o => o.setName('delete_days').setDescription('حذف رسائله لآخر كم يوم (0-7)').setMinValue(0).setMaxValue(7))
    .setDefaultMemberPermissions(P.BanMembers).setDMPermission(false),
  new SlashCommandBuilder().setName('kick').setDescription('طرد عضو من السيرفر')
    .addUserOption(userOpt).addStringOption(reasonOpt)
    .setDefaultMemberPermissions(P.KickMembers).setDMPermission(false),
  new SlashCommandBuilder().setName('timeout').setDescription('إسكات عضو (تايم أوت) لمدة محددة')
    .addUserOption(userOpt)
    .addIntegerOption(o => o.setName('minutes').setDescription('المدة بالدقائق (حتى 40320 = 28 يوم)').setRequired(true).setMinValue(1).setMaxValue(40320))
    .addStringOption(reasonOpt)
    .setDefaultMemberPermissions(P.ModerateMembers).setDMPermission(false),
  new SlashCommandBuilder().setName('untimeout').setDescription('إلغاء الإسكات عن عضو')
    .addUserOption(userOpt)
    .setDefaultMemberPermissions(P.ModerateMembers).setDMPermission(false),
  new SlashCommandBuilder().setName('clear').setDescription('حذف عدد من الرسائل')
    .addIntegerOption(o => o.setName('amount').setDescription('عدد الرسائل (1-100)').setRequired(true).setMinValue(1).setMaxValue(100))
    .addUserOption(o => o.setName('user').setDescription('حذف رسائل عضو معين فقط'))
    .setDefaultMemberPermissions(P.ManageMessages).setDMPermission(false),
  new SlashCommandBuilder().setName('warn').setDescription('إعطاء تحذير لعضو')
    .addUserOption(userOpt).addStringOption(reasonOpt)
    .setDefaultMemberPermissions(P.ModerateMembers).setDMPermission(false),
  new SlashCommandBuilder().setName('warnings').setDescription('عرض تحذيرات عضو')
    .addUserOption(userOpt)
    .setDefaultMemberPermissions(P.ModerateMembers).setDMPermission(false),
  new SlashCommandBuilder().setName('clearwarns').setDescription('مسح كل تحذيرات عضو')
    .addUserOption(userOpt)
    .setDefaultMemberPermissions(P.ModerateMembers).setDMPermission(false),
  new SlashCommandBuilder().setName('lock').setDescription('قفل الروم (منع الكتابة عن الجميع)')
    .addChannelOption(chanOpt)
    .setDefaultMemberPermissions(P.ManageChannels).setDMPermission(false),
  new SlashCommandBuilder().setName('unlock').setDescription('فتح الروم المقفل')
    .addChannelOption(chanOpt)
    .setDefaultMemberPermissions(P.ManageChannels).setDMPermission(false),
  new SlashCommandBuilder().setName('slowmode').setDescription('تحديد الوضع البطيء للروم (0 لإلغائه)')
    .addIntegerOption(o => o.setName('seconds').setDescription('الثواني (0-21600)').setRequired(true).setMinValue(0).setMaxValue(21600))
    .addChannelOption(chanOpt)
    .setDefaultMemberPermissions(P.ManageChannels).setDMPermission(false),
  new SlashCommandBuilder().setName('setlog').setDescription('تحديد روم سجلات الإدارة')
    .addChannelOption(o => o.setName('channel').setDescription('روم السجلات').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    .setDefaultMemberPermissions(P.Administrator).setDMPermission(false),
  new SlashCommandBuilder().setName('protect').setDescription('إعدادات الحماية التلقائية (بدون خيارات = عرض الحالة)')
    .addBooleanOption(o => o.setName('links').setDescription('منع الروابط ودعوات ديسكورد'))
    .addBooleanOption(o => o.setName('spam').setDescription('منع السبام (رسائل متتابعة سريعة)'))
    .addIntegerOption(o => o.setName('mentions').setDescription('أقصى عدد منشنات بالرسالة (0 لإيقافه)').setMinValue(0).setMaxValue(20))
    .setDefaultMemberPermissions(P.Administrator).setDMPermission(false),
  new SlashCommandBuilder().setName('automod').setDescription('تعديل حدود الحماية والتحذيرات (بدون خيارات = عرض القيم الحالية)')
    .addIntegerOption(o => o.setName('spam_messages').setDescription('عدد الرسائل المعتبرة سبام (2-30)').setMinValue(2).setMaxValue(30))
    .addIntegerOption(o => o.setName('spam_seconds').setDescription('خلال كم ثانية (1-60)').setMinValue(1).setMaxValue(60))
    .addIntegerOption(o => o.setName('spam_timeout').setDescription('مدة إسكات السبام بالدقائق (1-1440)').setMinValue(1).setMaxValue(1440))
    .addIntegerOption(o => o.setName('warn_limit').setDescription('عدد التحذيرات قبل الإسكات التلقائي (1-20)').setMinValue(1).setMaxValue(20))
    .addIntegerOption(o => o.setName('warn_timeout').setDescription('مدة إسكات التحذيرات بالدقائق (1-40320)').setMinValue(1).setMaxValue(40320))
    .setDefaultMemberPermissions(P.Administrator).setDMPermission(false),
  new SlashCommandBuilder().setName('help').setDescription('قائمة أوامر البوت').setDMPermission(false)
].map(c => c.toJSON());

// الصلاحية المطلوبة لكل أمر (فحص إضافي حتى لو غيّر السيرفر صلاحيات الأوامر)
const NEED = {
  automod: P.Administrator, ban: P.BanMembers, kick: P.KickMembers, timeout: P.ModerateMembers, untimeout: P.ModerateMembers,
  warn: P.ModerateMembers, warnings: P.ModerateMembers, clearwarns: P.ModerateMembers,
  clear: P.ManageMessages, lock: P.ManageChannels, unlock: P.ManageChannels, slowmode: P.ManageChannels,
  setlog: P.Administrator, protect: P.Administrator
};

/* ───────────── دوال مساعدة ───────────── */
async function sendLog(guild, embed) {
  const s = data.guilds[guild.id];
  if (!s || !s.logId) return;
  const ch = await guild.channels.fetch(s.logId).catch(() => null);
  if (ch && typeof ch.send === 'function') {
    await ch.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(e => console.error('⚠️ فشل إرسال السجل:', e.message));
  }
}
const logEmbed = (title, color, fields) => new EmbedBuilder().setColor(color).setTitle(title).addFields(fields).setTimestamp();

async function dmUser(user, guild, title, reason) {
  await user.send({
    embeds: [new EmbedBuilder().setColor(COLORS.warn).setTitle(title)
      .setDescription(`**السيرفر:** ${guild.name}\n**السبب:** ${reason}`)]
  }).catch(() => { /* الخاص مقفل */ });
}

// يرجع نص الخطأ إن كان ما ينفع تنفذ الأمر على العضو، أو null إذا كل شي تمام
function guard(i, user, member, flag) {
  if (user.id === i.user.id) return 'ما تقدر تنفذ هذا الأمر على نفسك.';
  if (user.id === client.user.id) return 'ما تقدر تنفذ هذا الأمر على البوت.';
  if (user.id === i.guild.ownerId) return 'ما تقدر تنفذ هذا الأمر على مالك السيرفر.';
  if (!member) return flag === 'bannable' ? null : 'العضو مو موجود بالسيرفر.';
  if (member.id === i.guild.ownerId) return 'ما تقدر تنفذ هذا الأمر على مالك السيرفر.';
  if (i.user.id !== i.guild.ownerId && member.roles.highest.position >= i.member.roles.highest.position) {
    return 'رتبة العضو أعلى من رتبتك أو تساويها.';
  }
  if (!member[flag]) return 'رتبة البوت أقل من رتبة العضو أو ما عنده صلاحية كافية.';
  return null;
}

function targetChannel(i) {
  const ch = i.options.getChannel('channel') || i.channel;
  if (!ch || (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement)) return null;
  return ch;
}

/* ───────────── أوامر الإدارة ───────────── */
async function cmdBan(i) {
  const user = i.options.getUser('user', true);
  const member = i.options.getMember('user');
  const reason = i.options.getString('reason') || NO_REASON;
  const days = i.options.getInteger('delete_days') || 0;
  const bad = guard(i, user, member, 'bannable');
  if (bad) return i.reply({ embeds: [errEmbed(bad)], flags: EPH });

  await i.deferReply();
  await dmUser(user, i.guild, '🔨 تم حظرك', reason);
  try {
    await i.guild.members.ban(user.id, { reason: `${i.user.username}: ${reason}`, deleteMessageSeconds: days * 86400 });
  } catch (e) {
    return i.editReply({ embeds: [errEmbed('فشل الحظر: ' + e.message)] });
  }
  await i.editReply({ embeds: [okEmbed(`🔨 تم حظر ${user.toString()}\n**السبب:** ${reason}`)] });
  await sendLog(i.guild, logEmbed('🔨 حظر', COLORS.bad, [
    { name: 'العضو', value: `${user.toString()} (${user.id})`, inline: true },
    { name: 'بواسطة', value: i.user.toString(), inline: true }, { name: 'السبب', value: reason }]));
}

async function cmdKick(i) {
  const user = i.options.getUser('user', true);
  const member = i.options.getMember('user');
  const reason = i.options.getString('reason') || NO_REASON;
  const bad = guard(i, user, member, 'kickable');
  if (bad) return i.reply({ embeds: [errEmbed(bad)], flags: EPH });

  await i.deferReply();
  await dmUser(user, i.guild, '👢 تم طردك', reason);
  try {
    await member.kick(`${i.user.username}: ${reason}`);
  } catch (e) {
    return i.editReply({ embeds: [errEmbed('فشل الطرد: ' + e.message)] });
  }
  await i.editReply({ embeds: [okEmbed(`👢 تم طرد ${user.toString()}\n**السبب:** ${reason}`)] });
  await sendLog(i.guild, logEmbed('👢 طرد', COLORS.warn, [
    { name: 'العضو', value: `${user.toString()} (${user.id})`, inline: true },
    { name: 'بواسطة', value: i.user.toString(), inline: true }, { name: 'السبب', value: reason }]));
}

async function cmdTimeout(i) {
  const user = i.options.getUser('user', true);
  const member = i.options.getMember('user');
  const minutes = i.options.getInteger('minutes', true);
  const reason = i.options.getString('reason') || NO_REASON;
  const bad = guard(i, user, member, 'moderatable');
  if (bad) return i.reply({ embeds: [errEmbed(bad)], flags: EPH });

  await i.deferReply();
  try {
    await member.timeout(minutes * 60 * 1000, `${i.user.username}: ${reason}`);
  } catch (e) {
    return i.editReply({ embeds: [errEmbed('فشل الإسكات: ' + e.message)] });
  }
  await dmUser(user, i.guild, `🔇 تم إسكاتك لمدة ${minutes} دقيقة`, reason);
  await i.editReply({ embeds: [okEmbed(`🔇 تم إسكات ${user.toString()} لمدة **${minutes}** دقيقة\n**السبب:** ${reason}`)] });
  await sendLog(i.guild, logEmbed('🔇 إسكات', COLORS.warn, [
    { name: 'العضو', value: `${user.toString()} (${user.id})`, inline: true },
    { name: 'المدة', value: `${minutes} دقيقة`, inline: true },
    { name: 'بواسطة', value: i.user.toString(), inline: true }, { name: 'السبب', value: reason }]));
}

async function cmdUntimeout(i) {
  const user = i.options.getUser('user', true);
  const member = i.options.getMember('user');
  const bad = guard(i, user, member, 'moderatable');
  if (bad) return i.reply({ embeds: [errEmbed(bad)], flags: EPH });

  await i.deferReply();
  try {
    await member.timeout(null, `${i.user.username}: إلغاء الإسكات`);
  } catch (e) {
    return i.editReply({ embeds: [errEmbed('فشل إلغاء الإسكات: ' + e.message)] });
  }
  await i.editReply({ embeds: [okEmbed(`🔊 تم إلغاء الإسكات عن ${user.toString()}`)] });
  await sendLog(i.guild, logEmbed('🔊 إلغاء إسكات', COLORS.ok, [
    { name: 'العضو', value: `${user.toString()} (${user.id})`, inline: true },
    { name: 'بواسطة', value: i.user.toString(), inline: true }]));
}

async function cmdClear(i) {
  const amount = i.options.getInteger('amount', true);
  const target = i.options.getUser('user');
  const ch = i.channel;
  if (!ch || typeof ch.bulkDelete !== 'function') return i.reply({ embeds: [errEmbed('ما أقدر أمسح رسائل في هذا الروم.')], flags: EPH });

  await i.deferReply({ flags: EPH });
  let deleted;
  try {
    if (target) {
      const msgs = await ch.messages.fetch({ limit: 100 });
      const list = [...msgs.filter(m => m.author.id === target.id).values()].slice(0, amount);
      deleted = list.length ? await ch.bulkDelete(list, true) : new Map();
    } else {
      deleted = await ch.bulkDelete(amount, true);
    }
  } catch (e) {
    return i.editReply({ embeds: [errEmbed('فشل مسح الرسائل: ' + e.message)] });
  }
  const note = deleted.size < amount ? '\nℹ️ الرسائل الأقدم من 14 يوم ما يمكن مسحها.' : '';
  await i.editReply({ embeds: [okEmbed(`🧹 تم حذف **${deleted.size}** رسالة.${note}`)] });
  await sendLog(i.guild, logEmbed('🧹 مسح رسائل', COLORS.info, [
    { name: 'الروم', value: ch.toString(), inline: true }, { name: 'العدد', value: String(deleted.size), inline: true },
    { name: 'بواسطة', value: i.user.toString(), inline: true }]));
}

async function cmdWarn(i) {
  const user = i.options.getUser('user', true);
  const member = i.options.getMember('user');
  const reason = i.options.getString('reason') || NO_REASON;
  if (user.bot) return i.reply({ embeds: [errEmbed('ما تقدر تحذّر بوت.')], flags: EPH });
  const bad = guard(i, user, member, 'moderatable');
  if (bad) return i.reply({ embeds: [errEmbed(bad)], flags: EPH });

  await i.deferReply();
  const g = (data.warns[i.guild.id] = data.warns[i.guild.id] || {});
  const list = (g[user.id] = g[user.id] || []);
  list.push({ reason, mod: i.user.id, at: Date.now() });
  const count = list.length;
  save();
  await dmUser(user, i.guild, `⚠️ تم تحذيرك (${count}/${WARN_LIMIT})`, reason);

  let extra = '';
  if (count >= WARN_LIMIT) {
    try {
      await member.timeout(WARN_TIMEOUT_MIN * 60 * 1000, `وصل ${WARN_LIMIT} تحذيرات`);
      g[user.id] = [];
      save();
      extra = `\n🔇 وصل الحد الأقصى للتحذيرات، تم إسكاته **${WARN_TIMEOUT_MIN}** دقيقة وتصفير تحذيراته.`;
    } catch (e) {
      extra = '\n⚠️ وصل الحد الأقصى للتحذيرات لكن ما قدرت أسكته: ' + e.message;
    }
  }
  await i.editReply({ embeds: [new EmbedBuilder().setColor(COLORS.warn)
    .setDescription(`⚠️ تم تحذير ${user.toString()} (**${Math.min(count, WARN_LIMIT)}/${WARN_LIMIT}**)\n**السبب:** ${reason}${extra}`)] });
  await sendLog(i.guild, logEmbed('⚠️ تحذير', COLORS.warn, [
    { name: 'العضو', value: `${user.toString()} (${user.id})`, inline: true },
    { name: 'بواسطة', value: i.user.toString(), inline: true }, { name: 'السبب', value: reason }]));
}

async function cmdWarnings(i) {
  const user = i.options.getUser('user', true);
  const list = (data.warns[i.guild.id] && data.warns[i.guild.id][user.id]) || [];
  if (!list.length) return i.reply({ embeds: [okEmbed(`✅ ${user.toString()} ما عنده أي تحذيرات.`)], flags: EPH });
  const lines = list.slice(-10).map((w, n) => `**${list.length - Math.min(10, list.length) + n + 1}.** ${w.reason} — <@${w.mod}> <t:${Math.floor(w.at / 1000)}:R>`);
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.warn).setTitle(`تحذيرات ${user.username} (${list.length})`).setDescription(lines.join('\n').slice(0, 4000))], flags: EPH, allowedMentions: { parse: [] } });
}

async function cmdClearWarns(i) {
  const user = i.options.getUser('user', true);
  if (data.warns[i.guild.id]) delete data.warns[i.guild.id][user.id];
  save();
  await i.reply({ embeds: [okEmbed(`🧽 تم مسح تحذيرات ${user.toString()}`)], allowedMentions: { parse: [] } });
  await sendLog(i.guild, logEmbed('🧽 مسح تحذيرات', COLORS.info, [
    { name: 'العضو', value: `${user.toString()} (${user.id})`, inline: true }, { name: 'بواسطة', value: i.user.toString(), inline: true }]));
}

async function cmdLock(i, lock) {
  const ch = targetChannel(i);
  if (!ch) return i.reply({ embeds: [errEmbed('اختر روم كتابي.')], flags: EPH });
  await i.deferReply();
  try {
    await ch.permissionOverwrites.edit(i.guild.roles.everyone, { SendMessages: lock ? false : null }, { reason: `${i.user.username}: ${lock ? 'lock' : 'unlock'}` });
  } catch (e) {
    return i.editReply({ embeds: [errEmbed('فشل تعديل صلاحيات الروم: ' + e.message)] });
  }
  await i.editReply({ embeds: [okEmbed(lock ? `🔒 تم قفل ${ch.toString()}` : `🔓 تم فتح ${ch.toString()}`)] });
  await sendLog(i.guild, logEmbed(lock ? '🔒 قفل روم' : '🔓 فتح روم', COLORS.info, [
    { name: 'الروم', value: ch.toString(), inline: true }, { name: 'بواسطة', value: i.user.toString(), inline: true }]));
}

async function cmdSlowmode(i) {
  const seconds = i.options.getInteger('seconds', true);
  const ch = targetChannel(i);
  if (!ch) return i.reply({ embeds: [errEmbed('اختر روم كتابي.')], flags: EPH });
  await i.deferReply();
  try {
    await ch.setRateLimitPerUser(seconds, `${i.user.username}: slowmode`);
  } catch (e) {
    return i.editReply({ embeds: [errEmbed('فشل تعديل الوضع البطيء: ' + e.message)] });
  }
  await i.editReply({ embeds: [okEmbed(seconds ? `🐢 الوضع البطيء في ${ch.toString()}: **${seconds}** ثانية` : `⚡ تم إلغاء الوضع البطيء في ${ch.toString()}`)] });
}

async function cmdSetLog(i) {
  const ch = i.options.getChannel('channel', true);
  const me = i.guild.members.me;
  if (me && ch.permissionsFor && !ch.permissionsFor(me).has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) {
    return i.reply({ embeds: [errEmbed('البوت ما يقدر يرسل في هذا الروم. أعطه View Channel و Send Messages و Embed Links.')], flags: EPH });
  }
  settings(i.guild.id).logId = ch.id;
  save();
  return i.reply({ embeds: [okEmbed(`📋 تم تحديد روم السجلات: ${ch.toString()}`)], flags: EPH });
}

async function cmdProtect(i) {
  const s = settings(i.guild.id);
  const links = i.options.getBoolean('links');
  const spam = i.options.getBoolean('spam');
  const mentions = i.options.getInteger('mentions');
  if (links !== null) s.links = links;
  if (spam !== null) s.spam = spam;
  if (mentions !== null) s.mentions = mentions;
  save();
  const on = v => (v ? '✅ مفعّل' : '❌ معطّل');
  const lines = [
    `🔗 منع الروابط: ${on(s.links)}`,
    `💬 منع السبام: ${on(s.spam)} (${SPAM_MSGS} رسائل خلال ${SPAM_SECS} ثواني ← إسكات ${SPAM_TIMEOUT_MIN} دقيقة)`,
    `📢 حد المنشنات: ${s.mentions ? '**' + s.mentions + '** منشن كحد أقصى' : '❌ معطّل'}`
  ];
  if (!AUTOMOD) lines.push('', '⚠️ الحماية التلقائية متوقفة من config.json (`"automod": false`).');
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.info).setTitle('🛡️ إعدادات الحماية').setDescription(lines.join('\n'))], flags: EPH });
}

async function cmdAutomod(i) {
  const o = i.options, v = n => o.getInteger(n);
  const map = [['spam_messages', x => (SPAM_MSGS = x)], ['spam_seconds', x => (SPAM_SECS = x)], ['spam_timeout', x => (SPAM_TIMEOUT_MIN = x)], ['warn_limit', x => (WARN_LIMIT = x)], ['warn_timeout', x => (WARN_TIMEOUT_MIN = x)]];
  let changed = false;
  for (const [n, set] of map) { const x = v(n); if (x !== null && x !== undefined) { set(x); changed = true; } }
  if (changed) saveAutomod();
  const lines = [
    `💬 السبام: **${SPAM_MSGS}** رسائل خلال **${SPAM_SECS}** ثواني ← إسكات **${SPAM_TIMEOUT_MIN}** دقيقة`,
    `⚠️ التحذيرات: عند **${WARN_LIMIT}** تحذيرات ← إسكات **${WARN_TIMEOUT_MIN}** دقيقة وتصفير التحذيرات`,
  ];
  if (!AUTOMOD) lines.push('', '⚠️ الحماية التلقائية متوقفة من config.json (`"automod": false`).');
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.info).setTitle(changed ? '✅ تم حفظ الحدود' : '⚙️ حدود الحماية').setDescription(lines.join('\n'))], flags: EPH });
}

async function cmdHelp(i) {
  const e = new EmbedBuilder().setColor(COLORS.info).setTitle('🛡️ أوامر البوت')
    .addFields(
      { name: 'الإدارة', value: '`/ban` `/kick` `/timeout` `/untimeout` `/clear`' },
      { name: 'التحذيرات', value: '`/warn` `/warnings` `/clearwarns`' },
      { name: 'الرومات', value: '`/lock` `/unlock` `/slowmode`' },
      { name: 'الإعدادات (للمسؤول)', value: '`/setlog` `/protect` `/automod`' }
    );
  return i.reply({ embeds: [e], flags: EPH });
}

/* ───────────── الموزّع ───────────── */
client.on(Events.InteractionCreate, async i => {
  try {
    if (!i.isChatInputCommand() || !i.guild) return;
    const need = NEED[i.commandName];
    if (need && !(i.memberPermissions && i.memberPermissions.has(need))) {
      return await i.reply({ embeds: [errEmbed('ما عندك صلاحية لاستخدام هذا الأمر.')], flags: EPH });
    }
    switch (i.commandName) {
      case 'ban': return await cmdBan(i);
      case 'kick': return await cmdKick(i);
      case 'timeout': return await cmdTimeout(i);
      case 'untimeout': return await cmdUntimeout(i);
      case 'clear': return await cmdClear(i);
      case 'warn': return await cmdWarn(i);
      case 'warnings': return await cmdWarnings(i);
      case 'clearwarns': return await cmdClearWarns(i);
      case 'lock': return await cmdLock(i, true);
      case 'unlock': return await cmdLock(i, false);
      case 'slowmode': return await cmdSlowmode(i);
      case 'setlog': return await cmdSetLog(i);
      case 'protect': return await cmdProtect(i);
      case 'automod': return await cmdAutomod(i);
      case 'help': return await cmdHelp(i);
    }
  } catch (e) {
    console.error('❌ خطأ في التفاعل:', e);
    const payload = { embeds: [errEmbed('صار خطأ غير متوقع، حاول مرة ثانية.')], flags: EPH };
    try {
      if (i.deferred || i.replied) await i.followUp(payload);
      else await i.reply(payload);
    } catch { /* انتهى التفاعل */ }
  }
});

/* ───────────── الحماية التلقائية ───────────── */
const LINK_RE = /(?:https?:\/\/|www\.)\S+|discord(?:\.gg|(?:app)?\.com\/invite)\/\S+/i;
const spamMap = new Map(); // "guild:user" -> [{ t, id, ch }]

async function notice(channel, text) {
  const m = await channel.send({ content: text, allowedMentions: { parse: ['users'] } }).catch(() => null);
  if (m) setTimeout(() => m.delete().catch(() => {}), 5000);
}

client.on(Events.MessageCreate, async msg => {
  try {
    if (!AUTOMOD || !msg.guild || !msg.member || msg.author.bot) return;
    const s = data.guilds[msg.guild.id];
    if (!s || !(s.links || s.spam || s.mentions)) return;
    if (msg.member.permissions.has(P.ManageMessages)) return; // الإدارة مستثناة

    const mention = msg.author.toString();

    if (s.links && LINK_RE.test(msg.content || '')) {
      await msg.delete().catch(() => {});
      await notice(msg.channel, `🔗 ${mention} ممنوع إرسال الروابط هنا.`);
      await sendLog(msg.guild, logEmbed('🔗 رابط محذوف', COLORS.warn, [
        { name: 'العضو', value: `${mention} (${msg.author.id})`, inline: true }, { name: 'الروم', value: msg.channel.toString(), inline: true },
        { name: 'الرسالة', value: String(msg.content).slice(0, 900) }]));
      return;
    }

    if (s.mentions && (msg.mentions.users.size + msg.mentions.roles.size) > s.mentions) {
      await msg.delete().catch(() => {});
      await notice(msg.channel, `📢 ${mention} ممنوع المنشن الجماعي (الحد ${s.mentions}).`);
      await sendLog(msg.guild, logEmbed('📢 منشن جماعي محذوف', COLORS.warn, [
        { name: 'العضو', value: `${mention} (${msg.author.id})`, inline: true }, { name: 'الروم', value: msg.channel.toString(), inline: true }]));
      return;
    }

    if (s.spam) {
      const key = msg.guild.id + ':' + msg.author.id;
      const now = Date.now();
      const arr = (spamMap.get(key) || []).filter(x => now - x.t < SPAM_SECS * 1000);
      arr.push({ t: now, id: msg.id, ch: msg.channel.id });
      spamMap.set(key, arr);
      if (arr.length >= SPAM_MSGS) {
        spamMap.delete(key);
        const ids = arr.filter(x => x.ch === msg.channel.id).map(x => x.id);
        if (typeof msg.channel.bulkDelete === 'function') await msg.channel.bulkDelete(ids, true).catch(() => {});
        let result = 'تم حذف الرسائل';
        if (msg.member.moderatable) {
          try { await msg.member.timeout(SPAM_TIMEOUT_MIN * 60 * 1000, 'AutoMod: Spam'); result += ` + إسكات ${SPAM_TIMEOUT_MIN} دقيقة`; }
          catch (e) { console.error('⚠️ فشل إسكات السبام:', e.message); }
        }
        await notice(msg.channel, `💬 ${mention} ممنوع السبام!`);
        await sendLog(msg.guild, logEmbed('💬 سبام', COLORS.bad, [
          { name: 'العضو', value: `${mention} (${msg.author.id})`, inline: true }, { name: 'الروم', value: msg.channel.toString(), inline: true },
          { name: 'الإجراء', value: result }]));
      }
    }
  } catch (e) {
    console.error('⚠️ خطأ في الحماية التلقائية:', e.message);
  }
});

setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of spamMap) if (!arr.length || now - arr[arr.length - 1].t > SPAM_SECS * 1000) spamMap.delete(k);
}, 10 * 60 * 1000).unref();

/* ───────────── التشغيل ───────────── */
client.once(Events.ClientReady, async () => {
  console.log(`✅ تم تسجيل الدخول باسم: ${client.user.tag}`);
  try {
    await client.application.commands.set(commands);
    console.log(`✅ تم تسجيل ${commands.length} أمر سلاش`);
  } catch (e) {
    console.error('❌ فشل تسجيل الأوامر:', e.message);
  }
});

client.on(Events.Error, e => console.error('❌ Client error:', e.message));
process.on('unhandledRejection', e => console.error('❌ Unhandled rejection:', e));

client.login(TOKEN).catch(e => {
  if (/disallowed intents/i.test(e.message)) {
    console.log('❌ فعّل "Message Content Intent" من Discord Developer Portal ← Bot ← Privileged Gateway Intents،');
    console.log('   أو اجعل "automod": false في config.json لتعطيل الحماية التلقائية.');
  } else if (/invalid token|TokenInvalid/i.test(e.message)) {
    console.log('❌ التوكن غير صحيح، تأكد منه في config.json');
  } else {
    console.error('❌ فشل تسجيل الدخول:', e.message);
  }
  process.exit(1);
});
