/**
 * 表情选择器的静态数据（不引入 emoji-mart）：分组 + 每个表情一串中英文关键词，搜索时匹配关键词。
 * 条目写成 `表情 关键词 关键词…`，第一个空格前是表情本身。
 */
export interface EmojiGroup {
  id: 'smileys' | 'gestures' | 'hearts' | 'nature' | 'food' | 'activity' | 'objects' | 'symbols';
  items: string[];
}

export const EMOJI_GROUPS: EmojiGroup[] = [
  {
    id: 'smileys',
    items: [
      '😀 grin smile 开心 笑', '😃 smile happy 高兴', '😄 smile laugh 大笑', '😁 beam grin 露齿笑', '😆 laugh 哈哈', '😅 sweat smile 尴尬 汗',
      '🤣 rofl lol 笑哭', '😂 joy tears 笑哭', '🙂 slight smile 微笑', '🙃 upside down 倒脸', '😉 wink 眨眼', '😊 blush 害羞 微笑',
      '😇 angel halo 天使', '🥰 love hearts 喜欢', '😍 heart eyes 爱慕', '🤩 star struck 星星眼', '😘 kiss 飞吻', '😋 yum 好吃',
      '😛 tongue 吐舌', '😜 wink tongue 调皮', '🤪 zany 疯狂', '🤗 hug 拥抱', '🤔 think 思考 想', '🤨 raised eyebrow 怀疑',
      '😐 neutral 无语', '😑 expressionless 面无表情', '😶 silent 沉默', '🙄 roll eyes 白眼', '😏 smirk 得意', '😒 unamused 不爽',
      '😬 grimace 咧嘴', '😌 relieved 放松', '😔 pensive 失落', '😴 sleep 睡觉', '🤤 drool 流口水', '😷 mask 口罩 生病',
      '🤒 fever 发烧', '🤕 hurt 受伤', '🤢 nauseated 恶心', '🤮 vomit 呕吐', '🥵 hot 热', '🥶 cold 冷',
      '🥴 woozy 晕', '😵 dizzy 晕', '🤯 mind blown 震惊', '🤠 cowboy 牛仔', '🥳 party 庆祝', '😎 cool sunglasses 酷',
      '🤓 nerd 书呆子', '🧐 monocle 端详', '😕 confused 疑惑 困惑', '😟 worried 担心', '🙁 frown 皱眉', '😮 surprised 惊讶',
      '😲 astonished 惊讶', '😳 flushed 脸红', '🥺 pleading 恳求', '😢 cry 哭', '😭 sob 大哭', '😱 scream 尖叫',
      '😖 confounded 难受', '😞 disappointed 失望', '😓 downcast sweat 冷汗', '😩 weary 疲惫', '😫 tired 累', '🥱 yawn 哈欠',
      '😤 triumph 不服', '😡 angry 生气', '😠 mad 愤怒', '🤬 cursing 骂', '😈 devil 恶魔', '💀 skull 骷髅',
      '💩 poop 便便', '🤡 clown 小丑', '👻 ghost 幽灵', '👽 alien 外星人', '🤖 robot 机器人', '🙈 see no evil 猴子',
    ],
  },
  {
    id: 'gestures',
    items: [
      '👍 thumbs up like 赞 好', '👎 thumbs down dislike 踩', '👌 ok 好的', '✌️ victory peace 胜利', '🤞 crossed fingers 祈祷', '🤟 love you 爱你',
      '🤘 rock 摇滚', '🤙 call me 打电话', '👈 point left 左', '👉 point right 右', '👆 point up 上', '👇 point down 下',
      '☝️ index up 一', '✋ raised hand 举手', '🖐️ hand 手掌', '🖖 vulcan 瓦肯', '👋 wave 挥手 你好', '👏 clap 鼓掌',
      '🙌 raised hands 欢呼', '👐 open hands 张开双手', '🤲 palms up 双手', '🤝 handshake 握手', '🙏 pray thanks 感谢 拜托', '💪 muscle strong 加油 肌肉',
      '✍️ writing 写', '🤳 selfie 自拍', '👀 eyes look 看 眼睛', '👁️ eye 眼', '🧠 brain 大脑', '🫡 salute 敬礼',
      '🫶 heart hands 比心', '🫰 snap 手指', '🤌 pinched 手势', '🤏 pinch 一点点',
    ],
  },
  {
    id: 'hearts',
    items: [
      '❤️ heart red love 红心 爱', '🧡 orange heart 橙心', '💛 yellow heart 黄心', '💚 green heart 绿心', '💙 blue heart 蓝心', '💜 purple heart 紫心',
      '🖤 black heart 黑心', '🤍 white heart 白心', '🤎 brown heart 棕心', '💔 broken heart 心碎', '❣️ heart exclamation 感叹心', '💕 two hearts 两颗心',
      '💞 revolving hearts 旋转心', '💓 beating heart 心跳', '💗 growing heart 心动', '💖 sparkling heart 闪亮心', '💘 cupid 丘比特', '💝 gift heart 礼物心',
    ],
  },
  {
    id: 'nature',
    items: [
      '🐶 dog 狗', '🐱 cat 猫', '🐭 mouse 老鼠', '🐹 hamster 仓鼠', '🐰 rabbit 兔子', '🦊 fox 狐狸',
      '🐻 bear 熊', '🐼 panda 熊猫', '🐨 koala 考拉', '🐯 tiger 老虎', '🦁 lion 狮子', '🐮 cow 牛',
      '🐷 pig 猪', '🐸 frog 青蛙', '🐵 monkey 猴子', '🐔 chicken 鸡', '🐧 penguin 企鹅', '🐦 bird 鸟',
      '🦄 unicorn 独角兽', '🐝 bee 蜜蜂', '🦋 butterfly 蝴蝶', '🐌 snail 蜗牛', '🐢 turtle 乌龟',
      '🐙 octopus 章鱼', '🐳 whale 鲸', '🐬 dolphin 海豚', '🌵 cactus 仙人掌', '🌲 tree 树', '🌱 seedling 幼苗',
      '🌸 blossom 樱花', '🌹 rose 玫瑰', '🌻 sunflower 向日葵', '🍀 clover 四叶草', '🌈 rainbow 彩虹', '☀️ sun 太阳',
      '⛅ cloud 多云', '🌧️ rain 雨', '⚡ lightning 闪电', '❄️ snow 雪', '🔥 fire 火 热门', '🌊 wave 海浪',
      '🌙 moon 月亮', '⭐ star 星', '🌟 glowing star 闪亮星星', '✨ sparkles 闪光',
    ],
  },
  {
    id: 'food',
    items: [
      '🍎 apple 苹果', '🍊 orange 橙子', '🍋 lemon 柠檬', '🍌 banana 香蕉', '🍉 watermelon 西瓜', '🍇 grapes 葡萄',
      '🍓 strawberry 草莓', '🍑 peach 桃', '🍍 pineapple 菠萝', '🥑 avocado 牛油果', '🍅 tomato 番茄', '🥕 carrot 胡萝卜',
      '🌽 corn 玉米', '🥦 broccoli 西兰花', '🍞 bread 面包', '🧀 cheese 奶酪', '🍳 egg 鸡蛋', '🥓 bacon 培根',
      '🍔 burger 汉堡', '🍟 fries 薯条', '🍕 pizza 披萨', '🌭 hotdog 热狗', '🌮 taco 墨西哥卷', '🍜 noodles 面',
      '🍣 sushi 寿司', '🍚 rice 米饭', '🍦 ice cream 冰淇淋', '🍰 cake 蛋糕', '🍪 cookie 饼干', '🍫 chocolate 巧克力',
      '🍿 popcorn 爆米花', '☕ coffee 咖啡', '🍵 tea 茶', '🍺 beer 啤酒', '🍷 wine 红酒', '🥂 cheers 干杯',
    ],
  },
  {
    id: 'activity',
    items: [
      '⚽ soccer football 足球', '🏀 basketball 篮球', '🏈 american football 橄榄球', '⚾ baseball 棒球', '🎾 tennis 网球', '🏐 volleyball 排球',
      '🏓 ping pong 乒乓球', '🏸 badminton 羽毛球', '🎱 billiards 台球', '🎯 target dart 靶心 目标', '🎳 bowling 保龄球', '⛳ golf 高尔夫',
      '🏆 trophy 奖杯', '🥇 gold medal 金牌', '🥈 silver medal 银牌', '🥉 bronze medal 铜牌', '🎮 game 游戏', '🎲 dice 骰子',
      '🎨 art palette 画板', '🎬 movie 电影', '🎤 microphone 麦克风', '🎧 headphones 耳机', '🎵 music note 音乐', '🎸 guitar 吉他',
      '🎹 piano 钢琴', '🥁 drum 鼓', '🎉 party popper tada 庆祝 撒花', '🎊 confetti 彩球', '🎈 balloon 气球', '🎁 gift 礼物',
      '🚀 rocket 火箭 发布', '✈️ airplane 飞机', '🚗 car 汽车', '🚲 bike 自行车', '🚢 ship 船', '🚧 construction 施工',
    ],
  },
  {
    id: 'objects',
    items: [
      '💡 bulb idea 灯泡 想法', '🔦 flashlight 手电筒', '💻 laptop computer 电脑', '⌨️ keyboard 键盘', '🖥️ desktop 台式机', '📱 phone 手机',
      '☎️ telephone 电话', '📷 camera 相机', '📺 tv 电视', '🔋 battery 电池', '🔌 plug 插头', '💾 floppy save 保存',
      '💿 disc 光盘', '📁 folder 文件夹', '📂 open folder 打开文件夹', '📄 page 文档', '📝 memo note 备忘 笔记', '📋 clipboard 剪贴板',
      '📌 pin 图钉', '📎 paperclip 回形针', '✂️ scissors 剪刀', '🔒 lock 锁', '🔓 unlock 解锁', '🔑 key 钥匙',
      '🔨 hammer 锤子', '🔧 wrench 扳手', '⚙️ gear 齿轮 设置', '🧰 toolbox 工具箱', '🧪 test tube 试管 实验', '🔬 microscope 显微镜',
      '📈 chart up 上升 增长', '📉 chart down 下降', '📊 bar chart 图表', '📅 calendar 日历', '⏰ alarm clock 闹钟', '⏳ hourglass 沙漏',
      '📦 package box 包裹', '📬 mailbox 邮箱', '📧 email 邮件', '📢 loudspeaker 喇叭', '🔔 bell 铃铛', '🔖 bookmark 书签',
      '📚 books 书', '🎓 graduation 毕业', '💰 money bag 钱', '💸 money wings 花钱', '💎 gem 钻石', '🛡️ shield 盾牌',
      '🐛 bug 虫 缺陷', '🧯 extinguisher 灭火器', '🪄 magic wand 魔杖', '🧹 broom 扫帚 清理',
    ],
  },
  {
    id: 'symbols',
    items: [
      '✅ check done 完成 通过', '☑️ check box 勾选', '✔️ check mark 对勾', '❌ cross x 错误 叉', '❎ cross mark 叉', '⭕ circle 圆圈',
      '🚫 prohibited no 禁止', '⛔ no entry 禁行', '⚠️ warning 警告', '❗ exclamation 感叹号', '❓ question 问号', '❕ white exclamation 感叹',
      '❔ white question 问号', '‼️ double exclamation 双感叹号', '⁉️ exclamation question 疑问感叹', '💯 hundred 一百分', '🆗 ok button OK', '🆕 new 新',
      '🆒 cool 酷', '🆙 up 上升', '🔴 red circle 红圆', '🟠 orange circle 橙圆', '🟡 yellow circle 黄圆', '🟢 green circle 绿圆',
      '🔵 blue circle 蓝圆', '🟣 purple circle 紫圆', '⚫ black circle 黑圆', '⚪ white circle 白圆', '🔶 orange diamond 橙菱形', '🔷 blue diamond 蓝菱形',
      '▶️ play 播放', '⏸️ pause 暂停', '⏹️ stop 停止', '🔄 refresh 刷新 循环', '🔁 repeat 重复', '↩️ return 返回',
      '➕ plus 加', '➖ minus 减', '➡️ right arrow 右箭头', '⬅️ left arrow 左箭头', '⬆️ up arrow 上箭头', '⬇️ down arrow 下箭头',
      '♻️ recycle 回收', '🔗 link 链接', '💬 speech bubble 对话 评论', '💭 thought bubble 想法', '🏁 finish flag 终点', '🚩 red flag 红旗',
    ],
  },
];

export interface EmojiEntry {
  emoji: string;
  keywords: string;
}

const parse = (raw: string): EmojiEntry => {
  const i = raw.indexOf(' ');
  return { emoji: raw.slice(0, i), keywords: raw.slice(i + 1).toLowerCase() };
};

export const EMOJI_BY_GROUP = EMOJI_GROUPS.map((g) => ({ id: g.id, entries: g.items.map(parse) }));

/** 搜索：每个词都要出现在关键词里（或就是那个表情）；同一个表情出现在多个分组里只返回一次 */
export function searchEmoji(query: string): EmojiEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const seen = new Set<string>();
  const out: EmojiEntry[] = [];
  for (const g of EMOJI_BY_GROUP) {
    for (const e of g.entries) {
      if (seen.has(e.emoji)) continue;
      if (words.every((w) => e.keywords.includes(w) || e.emoji === w)) {
        seen.add(e.emoji);
        out.push(e);
      }
    }
  }
  return out;
}
