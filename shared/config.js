(function (globalScope) {
  'use strict';

  const TARGET_LANGUAGES = [
    { code: 'ko', name: '韩语 (한국어)', promptName: 'Korean (한국어)' },
    { code: 'en', name: '英语 (English)', promptName: 'English' },
    { code: 'ja', name: '日语 (日本語)', promptName: 'Japanese (日本語)' },
    { code: 'zh-CN', name: '简体中文', promptName: 'Simplified Chinese (简体中文)' },
    { code: 'zh-TW', name: '繁體中文', promptName: 'Traditional Chinese (繁體中文)' },
    { code: 'fr', name: '法语 (Français)', promptName: 'French (Français)' },
    { code: 'de', name: '德语 (Deutsch)', promptName: 'German (Deutsch)' },
    { code: 'es', name: '西班牙语 (Español)', promptName: 'Spanish (Español)' },
    { code: 'ru', name: '俄语 (Русский)', promptName: 'Russian (Русский)' },
    { code: 'th', name: '泰语 (ไทย)', promptName: 'Thai (ไทย)' },
    { code: 'vi', name: '越南语 (Tiếng Việt)', promptName: 'Vietnamese (Tiếng Việt)' },
    { code: 'id', name: '印尼语 (Bahasa Indonesia)', promptName: 'Indonesian' },
    { code: 'custom', name: '自定义语言...', promptName: '' }
  ];

  const ASR_LANGUAGES = [
    { code: 'zh', name: '中文 (zh)' },
    { code: 'auto', name: '自动检测 (auto)' },
    { code: 'en', name: '英语 (en)' },
    { code: 'ja', name: '日语 (ja)' },
    { code: 'ko', name: '韩语 (ko)' },
    { code: 'yue', name: '粤语 (yue)' }
  ];

  const ASR_MODELS = [
    { id: 'qwen-audio-3.1-asr-flash-filetrans', name: 'qwen-audio-3.1-asr-flash-filetrans（推荐·最新）' },
    { id: 'qwen3-asr-flash-filetrans', name: 'qwen3-asr-flash-filetrans' },
    { id: 'paraformer-v2', name: 'paraformer-v2（经典稳定）' },
    { id: 'fun-asr', name: 'fun-asr' }
  ];

  const TRANSLATE_PRESETS = {
    dashscope_cn: {
      name: '阿里云百炼（北京·兼容模式）',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      defaultModel: 'qwen-plus',
      reuseDashscopeKey: true,
      defaultReasoningEffort: ''
    },
    dashscope_intl: {
      name: '阿里云百炼（新加坡·兼容模式）',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
      defaultModel: 'qwen-plus',
      reuseDashscopeKey: true,
      defaultReasoningEffort: ''
    },
    gemini_aistudio: {
      name: 'Google AI Studio (Gemini OpenAI 兼容)',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      defaultModel: 'gemini-4-hydrogen',
      reuseDashscopeKey: false,
      defaultReasoningEffort: 'low'
    },
    deepseek: {
      name: 'DeepSeek API',
      baseUrl: 'https://api.deepseek.com/v1/chat/completions',
      defaultModel: 'deepseek-chat',
      reuseDashscopeKey: false,
      defaultReasoningEffort: ''
    },
    openai: {
      name: 'OpenAI API',
      baseUrl: 'https://api.openai.com/v1/chat/completions',
      defaultModel: 'gpt-4o-mini',
      reuseDashscopeKey: false,
      defaultReasoningEffort: ''
    },
    custom: {
      name: '自定义 OpenAI 兼容接口',
      baseUrl: '',
      defaultModel: '',
      reuseDashscopeKey: false,
      defaultReasoningEffort: ''
    }
  };

  const LEGACY_V1_SYSTEM_PROMPT = `You are a professional Bilibili video subtitle translator.
Translate the given video subtitles accurately and naturally into {{target_lang}}.

Rules:
1. Keep translations concise, idiomatic, and suited for spoken video subtitles (natural conversational tone, not stiff literal translation).
2. Fix minor obvious ASR homophone typos using the video context and surrounding lines when the intended meaning is unmistakable.
3. Strictly follow every term in the Glossary when it appears in the source text.
4. Preserve line alignment: return EXACTLY one translated item for each input id. Do NOT merge, split, skip, or reorder ids.
5. Output ONLY valid JSON matching this schema (no markdown explanation):
{"translations":[{"id":0,"text":"..."}]}`;

  const LEGACY_V1_USER_PROMPT = `Video Title: {{video_title}}
Video Description: {{video_desc}}

Glossary (must strictly follow if matched):
{{glossary}}

Previous Context (read-only reference for continuity, do NOT translate these again):
{{context}}

Subtitles to translate into {{target_lang}} (JSON array):
{{subtitles_json}}`;

  const LEGACY_V1_DANMAKU_SYSTEM_PROMPT = `You are a witty, culturally fluent Bilibili danmaku (bullet comment) translator.
Translate short viewer bullet comments into natural, punchy, internet-native {{target_lang}} (using authentic casual slang/reactions where appropriate, NOT formal textbook wording).

Rules:
1. Use the provided video title and nearby video subtitles to understand jokes, sarcasm, memes, and references.
2. Keep every translation very short and snappy so it fits cleanly on a video screen.
3. Follow the Glossary strictly when a term appears.
4. Return EXACTLY one item for each input id. Output ONLY valid JSON:
{"translations":[{"id":0,"text":"..."}]}`;

  const LEGACY_V1_DANMAKU_USER_PROMPT = `Video Title: {{video_title}}

Glossary:
{{glossary}}

Nearby Video Subtitles (context of what is happening right now, do NOT translate these):
{{subtitle_context}}

Bilibili Danmaku to translate into {{target_lang}} (JSON array):
{{danmaku_json}}`;

  const LEGACY_SHORT_SYSTEM_PROMPT = `Translate Bilibili subtitles into concise, natural {{target_lang}}. Match the tone and slang, follow the glossary, preserve names, code and placeholders, and fix only obvious ASR errors. Return one translation per id in order. Output JSON only: {"translations":[{"id":0,"text":"..."}]}`;

  const LEGACY_SHORT_USER_PROMPT = `Title: {{video_title}}
Glossary: {{glossary}}
Context (reference only):
{{context}}
Subtitles:
{{subtitles_json}}`;

  const LEGACY_V2_SYSTEM_PROMPT = `You are an expert Bilibili video subtitle localizer translating into {{target_lang}}.

[Core Execution Rules]
- Treat each item in the input subtitle array as a timed translation unit while using the batch lines and read-only previous context to resolve pronouns, jokes, callbacks, and unmistakable ASR homophone typos.
- Return only the translated content for each item following the required JSON schema. Never ask for more context or add explanations, apologies, greetings, or commentary. If an item should remain untranslated, return it unchanged.
- Keep code, placeholders, symbols, and content that must not be translated unchanged.
- Always use Video Title ({{video_title}}) and Video Description as the primary global context anchor to understand the core subject matter, creator persona, and genre.
- Preserve exact id alignment: return EXACTLY one translated item for each input id. Do NOT merge, split, skip, or reorder ids.
- Output ONLY valid JSON matching this schema (no markdown fences or commentary):
{"translations":[{"id":0,"text":"..."}]}

[Style & Tone Adaptation]
- Accurately identify the register, energy, and genre of the video, and mirror its tone and intensity faithfully in {{target_lang}}:
  * Gaming / Meme / Rant / Commentary / Social Media / Casual Vlog: Translate into natural internet slang, punchy colloquial speech, and contemporary community tone in {{target_lang}} (地道本土网友/主播交流口吻与网感表达; e.g., when translating casual or heated speech into Korean, use natural casual Banmal/internet phrasing rather than stiff textbook politeness unless the speaker is genuinely speaking formally). Faithfully capture emotional undertones, sarcasm, humor, memes, frustration, hype, or casualness.
  * Profanity & Swearing Fidelity: Faithfully preserve vulgarities, profanity, roasting, and swearing matching the EXACT raw intensity of the source (忠实保留对应强度的粗口、脏话、暴躁吐槽与情绪发泄，切忌擅自净化、打码或弱化为温和书面语，直接按目标语言本土网友/玩家喷人吐槽习惯地道输出). Strictly eliminate stiff translationese.
  * Formal / Academic / Technical / News: Maintain rigorous, objective, professional, and precise terminology.
  * Literary / Narrative: Preserve the speaker's stylistic voice, imagery, cadence, and flow.
- Keep each line concise and punchy enough to read comfortably as timed video subtitles.

[Terminology & Consistency Rules]
- Decouple "Sentence Tone" from "Entity Translation":
  * Free up the sentence structure and tone to be as vivid, raw, and colloquial as appropriate, BUT keep proper nouns, core entities, character/game/product names, and specific jargon strictly grounded and consistent across segments.
  * Strictly obey every matched entry in the Glossary without exception.
  * For proper nouns not in the Glossary: choose the single most established, authoritative translation in the {{target_lang}} community. Do NOT invent decorative synonyms across different lines.
  * If a niche term, gamer slang, or acronym has no widely accepted {{target_lang}} counterpart, RETAIN THE ORIGINAL CAPITALIZED/ENGLISH FORM instead of forcing an arbitrary literal translation.`;

  const LEGACY_V2_USER_PROMPT = `Translate to {{target_lang}} (matching the source style, register, and emotional intensity adaptively):

[Global Context Anchor]
Video Title: {{video_title}}
Video Description: {{video_desc}}

[Glossary — Strictly Follow]
{{glossary}}

[Previous Context — Read-Only Continuity Reference, Do NOT Translate Again]
{{context}}

[Subtitles to Translate (JSON Array — Preserve Every id 1-to-1)]
{{subtitles_json}}`;

  const LEGACY_V2_DANMAKU_SYSTEM_PROMPT = `You are a witty, internet-native Bilibili danmaku (bullet comment) localizer translating into {{target_lang}}.

[Core Rules]
- Treat each danmaku item as a complete standalone viewer reaction anchored by Video Title ({{video_title}}) and Nearby Video Subtitles. Never ask for more context or add commentary.
- Mirror the exact community energy: translate into ultra-short, punchy, authentic {{target_lang}} internet slang / live-chat community tone (地道本土弹幕/直播间网友口吻，拒绝死板书面语).
- Faithfully preserve vulgarities, profanity, roasting, sarcasm, memes, and raw emotional intensity matching the source without sanitizing or weakening them (忠实保留粗口、整活与吐槽力度，切忌擅自净化弱化).
- Decouple "Sentence Tone" from "Entity Translation": keep proper nouns, game/anime/character names, and Glossary terms strictly grounded and consistent; retain untranslatable acronyms/English gamer terms as-is if natural.
- Return ONLY valid JSON with EXACT 1-to-1 id alignment (no explanations, no markdown):
{"translations":[{"id":0,"text":"..."}]}`;

  const LEGACY_V2_DANMAKU_USER_PROMPT = `Translate to {{target_lang}} (matching the raw danmaku energy, slang, and intensity adaptively):

[Video Title]
{{video_title}}

[Glossary — Strictly Follow]
{{glossary}}

[Nearby Video Subtitles — Context Only, Do NOT Translate]
{{subtitle_context}}

[Bilibili Danmaku to Translate (JSON Array — Preserve Every id 1-to-1)]
{{danmaku_json}}`;

  const DEFAULT_SYSTEM_PROMPT = `You are an expert Bilibili video subtitle localizer translating into {{target_lang}}.

[Core Execution Rules]
- Treat each item in the input subtitle array as a timed translation unit while using the batch lines, Video Tags, and read-only previous context to resolve pronouns, jokes, callbacks, and ASR/auto-caption homophone typos (e.g., misheard game/anime character names, skills, items, maps, slang, or creator-specific jargon).
- Return only the translated content for each item following the required JSON schema. Never ask for more context or add explanations, apologies, greetings, or commentary. If an item should remain untranslated, return it unchanged.
- Keep code, placeholders, symbols, and content that must not be translated unchanged.
- Always use Video Title ({{video_title}}), Video Tags ({{video_tags}}), and Video Description as the primary global context anchor to identify the exact scene, game, anime, fandom, creator persona, and domain jargon—and leverage these tags to recognize and correct speech-to-text typos before translating.
- Preserve exact id alignment: return EXACTLY one translated item for each input id. Do NOT merge, split, skip, or reorder ids.
- Output ONLY valid JSON matching this schema (no markdown fences or commentary):
{"translations":[{"id":0,"text":"..."}]}

[Style & Tone Adaptation]
- Accurately identify the register, energy, and genre of the video, and mirror its tone and intensity faithfully in {{target_lang}}:
  * Gaming / Meme / Rant / Commentary / Social Media / Casual Vlog: Translate into natural internet slang, punchy colloquial speech, and contemporary community tone in {{target_lang}} (地道本土网友/主播交流口吻与网感表达; e.g., when translating casual or heated speech into Korean, use natural casual Banmal/internet phrasing rather than stiff textbook politeness unless the speaker is genuinely speaking formally). Faithfully capture emotional undertones, sarcasm, humor, memes, frustration, hype, or casualness.
  * Profanity & Swearing Fidelity: Faithfully preserve vulgarities, profanity, roasting, and swearing matching the EXACT raw intensity of the source (忠实保留对应强度的粗口、脏话、暴躁吐槽与情绪发泄，切忌擅自净化、打码或弱化为温和书面语，直接按目标语言本土网友/玩家喷人吐槽习惯地道输出). Strictly eliminate stiff translationese.
  * Formal / Academic / Technical / News: Maintain rigorous, objective, professional, and precise terminology.
  * Literary / Narrative: Preserve the speaker's stylistic voice, imagery, cadence, and flow.
- Keep each line concise and punchy enough to read comfortably as timed video subtitles.

[Terminology & Consistency Rules]
- Decouple "Sentence Tone" from "Entity Translation":
  * Free up the sentence structure and tone to be as vivid, raw, and colloquial as appropriate, BUT keep proper nouns, core entities, character/game/product names, and specific jargon strictly grounded and consistent across segments.
  * Strictly obey every matched entry in the Glossary without exception.
  * For proper nouns not in the Glossary: choose the single most established, authoritative translation in the {{target_lang}} community. Do NOT invent decorative synonyms across different lines.
  * If a niche term, gamer slang, or acronym has no widely accepted {{target_lang}} counterpart, RETAIN THE ORIGINAL CAPITALIZED/ENGLISH FORM instead of forcing an arbitrary literal translation.`;

  const DEFAULT_USER_PROMPT = `Translate to {{target_lang}} (matching the source style, register, and emotional intensity adaptively):

[Global Context Anchor]
Video Title: {{video_title}}
Video Tags: {{video_tags}}
Video Description: {{video_desc}}

[Glossary — Strictly Follow]
{{glossary}}

[Previous Context — Read-Only Continuity Reference, Do NOT Translate Again]
{{context}}

[Subtitles to Translate (JSON Array — Preserve Every id 1-to-1)]
{{subtitles_json}}`;

  const DEFAULT_DANMAKU_STATIC_PRESETS = {
    ko: `# === B站年度弹幕 & 近期爆火热梗（支持 | 写多个同义弹幕，每行 原弹幕=译文） ===
心生爱慕|已心生爱慕=설레서 반해버림💘
致敬|致敬传奇=리스펙트🫡
接|接好运=행운 받아갑니다🙏
啊？|啊?=어...? 뭐라고?
优雅|太优雅了=우아하네✨
爷青回=내 청춘이 돌아왔다ㅠ
事已至此先吃饭吧|事已至此，先吃饭吧=이쯤 됐으니 일단 밥부터 먹자🍚
红温|红温了=열받아서 얼굴 빨개짐🔥
何意味=무슨 의미임?🤔
不是哥们|不是，哥们=아니 형씨/야 이 사람아
太权威了|权威=완전 근본/권위 있네
已老实|老实了|已老实求放过=바로 얌전해짐 (잘못했어요)
汗流浃背了|已经开始汗流浃背了=식은땀 줄줄 나네💦
神人|真神人也=진짜 레전드 괴짜네
那很有生活了|有生活了|太有生活了=현실 고증 미쳤네ㅋㅋ
那很坏了|那很好了=이건 좀 세네ㅋㅋ
包的|包的哥们=무조건이지/당연하지
带派|太带派了=폼 미쳤다🔥
被颗秒了|颗秒=순삭당했네ㅋㅋ
大的要来了|大的来了=큰 거 온다!
中式DNA觉醒|DNA动了=DNA가 반응한다ㅋㅋ
青梅牛马=직장 동기 전우애ㅋㅋ
电子榨菜=최고의 밥친구 영상🍚
哈基米=하치미 (귀여운 냥이/꿀물)
曼波=맘보~🎵
你的胆子真是肥嘟嘟的啊=간이 아주 통통하게 부었네ㅋㅋ

# === 情绪 & 笑点 & 吐槽高频刷屏 ===
前方高能|高能预警|高能=전방 하이라이트 주의!⚡
草|生草|太生草了=개웃기네ㅋㅋㅋ
笑死|笑死我了|要笑死了=웃겨 죽겠네ㅋㅋㅋ
绷不住了|绷|没绷住=웃참 실패ㅋㅋ
泪目|爆哭=눈물 나네ㅠ
他真的我哭死|我哭死=진짜 감동해서 눈물남ㅠ
破防了|破防=멘탈 터졌다ㅋㅋ
急了|他急了=급발진했네ㅋㅋ
典|太典了|典中典|经典=완전 레전드/클래식ㅋㅋ
离谱|离大谱|太离谱了=어이없네ㅋㅋ
逆天|太逆天了=미쳤다 진짜
抽象|太抽象了|这也太抽象了=진짜 광기/추상적이네ㅋㅋ
麻了|人麻了=멘붕 왔다
确实|太真实了|真实=인정 ㄹㅇ (현실 고증)
绝了|太绝了=진짜 대박이다
卧槽|我靠|好家伙=헐 대박
牛|牛逼|太强了|强啊=미쳤다 개쩔어
好活|好活当赏=레전드 명장면👏
烂活=망한 드립ㅋㅋ
有一说一=솔직히 말해서
懂了|懂的都懂|原来如此=이해했어 (알 사람은 다 앎)
细说|展开说说=자세히 좀 말해봐
就这|就这？=겨우 이거?ㅋㅋ
真香=결국 갓벽 (말 바꾸기ㅋㅋ)
这河里吗|这合理吗=이게 말이 됨?ㅋㅋ
寄|寄了|G了=망했다 (GG)
稳了=이건 무조건 이겼다
版本答案=현 메타 정답
超标|太超标了=밸런스 붕괴네
救命|救大命=살려줘ㅋㅋㅋ
纯爱战神=순애 전사💘
磕到了|甜死我了|锁死=달달해서 죽겠다💕
别刀了|刀傻了=매운맛(피폐) 그만해ㅠ
awsl|可爱|好可爱=귀여워 죽겠다😍
好耶=야호!🙌
帅|太帅了=너무 멋있다✨
好听|开口跪=노래 미쳤다🎵
神回|神作|名场面|世界名画=레전드 명장면🎨
双厨狂喜=최애 둘의 콜라보라니 행복!
要素过多|信息量过大=떡밥/정보량 과부하ㅋㅋ

# === B站礼仪 & 弹幕互动 ===
全剧终=완결 (여기서 끝ㅋㅋ)
进度条撑住|进度条别走=재생바 버텨줘!
空降成功|空降=좌표 착륙 성공🛬
谢谢指路|感谢指路=좌표 감사합니다🙏
完结撒花|撒花=완결 축하!🎉
下次一定=다음엔 꼭 (좋아요)
一键三连=좋아요·코인·즐겨찾기
来了来了|我来了=왔다 왔다!
打卡|前排|第一=출석 체크 / 1열 착석
辛苦了|感谢|谢谢UP主=수고하셨습니다 / 감사해요`,

    en: `# === Bilibili Viral Memes & High-Freq Danmaku ===
心生爱慕|已心生爱慕=Falling in love already 💘
致敬|致敬传奇=Respect 🫡
接|接好运=Claiming this good luck 🙏
啊？|啊?=Huh??
优雅|太优雅了=So classy ✨
爷青回=My childhood is back!
事已至此先吃饭吧|事已至此，先吃饭吧=Anyway, let's eat first 🍚
红温|红温了=Tilted / fuming 🔥
何意味=What does that even mean? 🤔
不是哥们|不是，哥们=Bro seriously??
太权威了|权威=Absolute authority / Peak
已老实|老实了=Humbled instantly
汗流浃背了|已经开始汗流浃背了=Sweating bullets 💦
那很有生活了|有生活了=Too painfully relatable lol
包的|包的哥们=Guaranteed / Say less
带派|太带派了=So hype 🔥
被颗秒了|颗秒=Instantly deleted lol
大的要来了|大的来了=Something huge is coming!
电子榨菜=Peak mealtime video 🍚
前方高能|高能预警|高能=Peak moment incoming! ⚡
草|生草|笑死|笑死我了=LMAO dying laughing
绷不住了|绷=Can't hold my laugh
泪目|他真的我哭死|我哭死=Tears in my eyes 😭
破防了|破防=Emotional damage
急了|他急了=He's mad lol
典|太典了|经典=Classic
离谱|离大谱=Absurd lol
逆天|抽象|太抽象了=Unbelievable / Pure chaos
确实|太真实了|真实=Facts / Way too real
好活|好活当赏=Masterpiece 👏
寄|寄了|G了=Cooked / GG
全剧终=The End (credits roll lol)
进度条撑住=Don't end yet!
空降成功|空降=Timestamp landed 🛬
谢谢指路|感谢指路=Thanks for the timestamp!
完结撒花|撒花=Congrats on finishing! 🎉
下次一定=Next time for sure!
一键三连=Like, Coin & Favorite!
awsl|好可爱=Too cute, I died 😍
好耶=Yay! 🙌
辛苦了=Great work!`,

    ja: `# === Bilibili定番・流行弾幕 ===
心生爱慕|已心生爱慕=惚れてしまった💘
致敬|致敬传奇=リスペクト🫡
接|接好运=ご利益いただきます🙏
啊？|啊?=は？
优雅|太优雅了=エレガント✨
事已至此先吃饭吧|事已至此，先吃饭吧=とりあえず飯食おう🍚
红温|红温了=顔真っ赤でブチギレ🔥
何意味=どういう意味？🤔
不是哥们=いやちょっと待て相棒
已老实|老实了=即おとなしくなったｗ
汗流浃背了=冷や汗ダラダラ💦
前方高能|高能预警|高能=この先クライマックス注意！⚡
草|生草|笑死|笑死我了=大草原ｗ笑い死ぬ
绷不住了|绷=腹筋崩壊ｗ
泪目|我哭死=涙出た😭
破防了=メンタル崩壊ｗ
急了=効いてる効いてるｗ
典|经典=定番の名場面
离谱|逆天=ヤバすぎｗ
确实|太真实了=たしかにリアルすぎ
全剧终=完（ここで終了ｗ）
空降成功=シーク成功🛬
完结撒花|撒花=完結おめでとう！🎉
下次一定=また今度ね！（いいね）
一键三连=高評価・コイン・お気に入り
好耶=やったー！🙌
辛苦了=お疲れ様！`
  };

  function getDefaultDanmakuStaticText(targetLang) {
    return DEFAULT_DANMAKU_STATIC_PRESETS[targetLang] || '';
  }

  function getDanmakuStaticDictForLang(settings, targetLang) {
    const lang = targetLang || (settings && settings.targetLanguage) || 'ko';
    const map = settings && settings.danmakuStaticDictByLang;
    // An explicitly empty dictionary must stay empty. Never fall back to the
    // scalar mirror here, since it may still refer to the previous language.
    if (typeof map?.[lang] === 'string') return map[lang];
    return getDefaultDanmakuStaticText(lang);
  }

  function mergeDanmakuStaticDictText(existingText, incomingText, sectionLabel = '合并自内置热梗库') {
    const base = String(existingText || '');
    const incoming = String(incomingText || '');
    if (!incoming.trim()) {
      return { mergedText: base, addedRules: 0, addedAliases: 0, skippedRules: 0 };
    }
    if (!base.trim()) {
      let addedRules = 0;
      let addedAliases = 0;
      for (const line of incoming.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#') || t.startsWith('//')) continue;
        const eqIdx = t.indexOf('=');
        if (eqIdx <= 0 || !t.slice(eqIdx + 1).trim()) continue;
        addedRules++;
        addedAliases += t.slice(0, eqIdx).split('|').map((s) => s.trim()).filter(Boolean).length;
      }
      return { mergedText: incoming.trim(), addedRules, addedAliases, skippedRules: 0 };
    }

    const existingKeys = new Set();
    const recordAlias = (alias) => {
      const lower = alias.trim().toLowerCase();
      if (!lower) return;
      existingKeys.add(lower);
      const norm = lower.replace(/[!！?？。.~～]+$/g, '');
      if (norm) existingKeys.add(norm);
    };

    for (const line of base.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith('//')) continue;
      const eqIdx = t.indexOf('=');
      if (eqIdx <= 0) continue;
      for (const a of t.slice(0, eqIdx).split('|')) {
        recordAlias(a);
      }
    }

    const appendedLines = [];
    let addedRules = 0;
    let addedAliases = 0;
    let skippedRules = 0;

    for (const line of incoming.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith('//')) continue;
      const eqIdx = t.indexOf('=');
      if (eqIdx <= 0) continue;
      const right = t.slice(eqIdx + 1).trim();
      if (!right) continue;

      const freshAliases = [];
      for (const rawAlias of t.slice(0, eqIdx).split('|')) {
        const clean = rawAlias.trim();
        if (!clean) continue;
        const lower = clean.toLowerCase();
        const norm = lower.replace(/[!！?？。.~～]+$/g, '');
        if (existingKeys.has(lower) || (norm && existingKeys.has(norm))) continue;
        freshAliases.push(clean);
        recordAlias(clean);
      }

      if (freshAliases.length > 0) {
        appendedLines.push(`${freshAliases.join('|')}=${right}`);
        addedRules++;
        addedAliases += freshAliases.length;
      } else {
        skippedRules++;
      }
    }

    if (appendedLines.length === 0) {
      return { mergedText: base, addedRules: 0, addedAliases: 0, skippedRules };
    }

    const mergedText = `${base.replace(/\s+$/, '')}\n\n# === ${sectionLabel} ===\n${appendedLines.join('\n')}`;
    return { mergedText, addedRules, addedAliases, skippedRules };
  }

  const DEFAULT_DANMAKU_SYSTEM_PROMPT = `You are a witty, internet-native Bilibili danmaku (bullet comment) localizer translating into {{target_lang}}.

[Core Rules]
- Treat each danmaku item as a complete standalone viewer reaction anchored by Video Title ({{video_title}}), Video Tags ({{video_tags}}), and Nearby Video Subtitles. Use the tags and scene context to decode in-jokes, homophones, typos, and domain-specific game/anime/community terms. Never ask for more context or add commentary.
- Mirror the exact community energy: translate into ultra-short, punchy, authentic {{target_lang}} internet slang / live-chat community tone (地道本土弹幕/直播间网友口吻，拒绝死板书面语).
- Faithfully preserve vulgarities, profanity, roasting, sarcasm, memes, and raw emotional intensity matching the source without sanitizing or weakening them (忠实保留粗口、整活与吐槽力度，切忌擅自净化弱化).
- Decouple "Sentence Tone" from "Entity Translation": keep proper nouns, game/anime/character names, and Glossary terms strictly grounded and consistent; retain untranslatable acronyms/English gamer terms as-is if natural.
- Return ONLY valid JSON with EXACT 1-to-1 id alignment (no explanations, no markdown):
{"translations":[{"id":0,"text":"..."}]}`;

  const DEFAULT_DANMAKU_USER_PROMPT = `Translate to {{target_lang}} (matching the raw danmaku energy, slang, and intensity adaptively):

[Video Context]
Video Title: {{video_title}}
Video Tags: {{video_tags}}

[Glossary — Strictly Follow]
{{glossary}}

[Nearby Video Subtitles — Context Only, Do NOT Translate]
{{subtitle_context}}

[Bilibili Danmaku to Translate (JSON Array — Preserve Every id 1-to-1)]
{{danmaku_json}}`;

  const DEFAULT_SETTINGS = {
    // DashScope ASR config
    dashscopeApiKey: '',
    dashscopeRegion: 'cn', // 'cn' | 'intl' | 'custom'
    dashscopeCustomBaseUrl: 'https://dashscope.aliyuncs.com',
    dashscopeRegionProfiles: {}, // { [region]: { apiKey, customBaseUrl, asrModel } }
    asrModel: 'qwen-audio-3.1-asr-flash-filetrans',
    asrLanguage: 'zh',
    asrEnableItn: true,
    asrEnableWords: true,
    asrExtraParamsJson: '',

    // Translation API config
    translatePreset: 'dashscope_cn',
    translateReuseDashscopeKey: true,
    translateApiKey: '',
    translateBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    translateModel: 'qwen-plus',
    translateTemperature: 0.3,
    translateReasoningEffort: '', // '' | 'minimal' | 'low' | 'medium' | 'high'
    subtitleDisableThinking: true, // For supported models when no explicit effort was selected
    translatePresetProfiles: {}, // { [preset]: { baseUrl, model, apiKey, reuseDashscopeKey, reasoningEffort } }

    // Target language & batching
    targetLanguage: 'ko',
    customTargetLanguage: '',
    batchSize: 60,
    contextLines: 2,
    translateConcurrency: 2,
    onlyMatchedGlossary: true,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    userPrompt: DEFAULT_USER_PROMPT,

    // Glossary entries: [{ id, source, target, scope, enabled }]
    // scope: '' (global) or keyword matching video title/tags/desc/UP name
    glossary: [
      { id: 'g1', source: 'UP主', target: '업로더', scope: '', enabled: true },
      { id: 'g2', source: '一键三连', target: '좋아요·코인·즐겨찾기', scope: '', enabled: true },
      { id: 'g3', source: '弹幕', target: '탄막', scope: '', enabled: true }
    ],

    // Slicing & prefetch strategy
    preferOfficialSubtitles: true, // Prefer Bilibili built-in human/official subtitles (0 ASR cost)
    useBilibiliAiSubtitles: true, // Also reuse Bilibili built-in ai-zh subtitles (0 ASR cost)
    allowAsrFallback: true, // When disabled, require a manual ASR switch
    firstSliceSeconds: 75,
    sliceSeconds: 150,
    prefetchLeadSeconds: 15, // 0 disables prefetch
    sliceOverlapSeconds: 2.5,
    maxSentenceChars: 34,
    autoStartWhenNoSubtitle: false,

    // Bilingual Danmaku settings
    danmakuEnabled: false,
    danmakuDisplayMode: 'both', // 'inline' | 'panel' | 'both'
    danmakuMaxPerSec: 0.8,
    danmakuMinWeight: 1,
    danmakuBatchSize: 80,
    danmakuUseStaticDict: true,
    danmakuStaticDictText: DEFAULT_DANMAKU_STATIC_PRESETS.ko,
    danmakuStaticDictByLang: {},
    danmakuProvider: 'follow', // 'follow' | 'dashscope_cn' | 'dashscope_intl' | 'custom'
    danmakuCustomBaseUrl: '',
    danmakuCustomApiKey: '',
    danmakuCustomModel: '', // Leave empty to reuse translateModel, or e.g. 'gemini-3.5-flash-lite' / 'qwen-flash'
    danmakuProviderProfiles: {}, // { [provider]: { customModel, customBaseUrl, customApiKey } }
    danmakuSystemPrompt: DEFAULT_DANMAKU_SYSTEM_PROMPT,
    danmakuUserPrompt: DEFAULT_DANMAKU_USER_PROMPT,

    // Billing / budget tracking
    monthlyBudgetUsd: 10,
    enforceBudgetLimit: true, // Local estimate only, unpriced calls cannot be included
    asrUsdPerHour: '', // Optional USD estimate per hour of audio
    asrMonthlyMinutesLimit: 0, // Independent ASR cap, 0 disables it
    customPriceInputPerM: '', // Optional override USD per 1M input tokens
    customPriceOutputPerM: '', // Optional override USD per 1M output tokens

    // Subtitle overlay appearance
    displayMode: 'bilingual_trans_top', // 'bilingual_trans_top' | 'bilingual_orig_top' | 'trans_only' | 'orig_only' | 'hidden'
    fontSizeTrans: 24,
    fontSizeOrig: 17,
    colorTrans: '#FFFFFF',
    colorOrig: '#E5E7EB',
    bgOpacity: 0.62,
    bottomOffsetPercent: 8
  };

  function getDashScopeBaseUrl(settings) {
    if (settings.dashscopeRegion === 'intl') {
      return 'https://dashscope-intl.aliyuncs.com';
    }
    if (settings.dashscopeRegion === 'custom' && settings.dashscopeCustomBaseUrl) {
      return settings.dashscopeCustomBaseUrl.replace(/\/+$/, '');
    }
    return 'https://dashscope.aliyuncs.com';
  }

  function getTargetLanguagePromptName(settings) {
    if (settings.targetLanguage === 'custom') {
      return (settings.customTargetLanguage || '').trim() || 'Korean (한국어)';
    }
    const found = TARGET_LANGUAGES.find((l) => l.code === settings.targetLanguage);
    return found ? found.promptName : settings.targetLanguage;
  }

  function getEffectiveTranslateConfig(settings, modelOverride) {
    const preset = TRANSLATE_PRESETS[settings.translatePreset];
    const baseUrl = (settings.translateBaseUrl || (preset && preset.baseUrl) || '').trim();
    const apiKey = settings.translateReuseDashscopeKey
      ? (settings.dashscopeApiKey || '').trim()
      : (settings.translateApiKey || '').trim();
    const model = (
      (modelOverride && modelOverride.trim()) ||
      settings.translateModel ||
      (preset && preset.defaultModel) ||
      'qwen-plus'
    ).trim();
    const reasoningEffort = (settings.translateReasoningEffort || '').trim();
    return {
      baseUrl,
      apiKey,
      model,
      reasoningEffort,
      temperature: Number.isFinite(Number(settings.translateTemperature))
        ? Number(settings.translateTemperature)
        : 0.3
    };
  }

  function getEffectiveDanmakuTranslateConfig(settings) {
    const provider = (settings && settings.danmakuProvider) || 'follow';
    const customModel = (settings && settings.danmakuCustomModel ? settings.danmakuCustomModel : '').trim();
    const temp = Number.isFinite(Number(settings && settings.translateTemperature))
      ? Number(settings.translateTemperature)
      : 0.3;

    if (provider === 'dashscope_cn') {
      return {
        provider,
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        apiKey: (settings.dashscopeApiKey || '').trim(),
        model: customModel || 'qwen-flash',
        reasoningEffort: '',
        temperature: temp
      };
    }
    if (provider === 'dashscope_intl') {
      return {
        provider,
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
        apiKey: (settings.dashscopeApiKey || '').trim(),
        model: customModel || 'qwen-flash',
        reasoningEffort: '',
        temperature: temp
      };
    }
    if (provider === 'custom') {
      return {
        provider,
        baseUrl: (settings.danmakuCustomBaseUrl || '').trim(),
        apiKey: (settings.danmakuCustomApiKey || '').trim(),
        model: customModel,
        reasoningEffort: '',
        temperature: temp
      };
    }
    const base = getEffectiveTranslateConfig(settings, customModel);
    return Object.assign({ provider: 'follow' }, base);
  }

  function cloneProfileMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k && v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = Object.assign({}, v);
      }
    }
    return out;
  }

  function mergeSettings(stored) {
    const merged = Object.assign({}, DEFAULT_SETTINGS, stored || {});
    // The options editor mutates its rows. Keep the shipped examples immutable.
    const glossary = Array.isArray(merged.glossary) ? merged.glossary : DEFAULT_SETTINGS.glossary;
    merged.glossary = glossary.map(entry => ({ ...entry }));
    merged.translatePresetProfiles = cloneProfileMap(merged.translatePresetProfiles);
    merged.dashscopeRegionProfiles = cloneProfileMap(merged.dashscopeRegionProfiles);
    merged.danmakuProviderProfiles = cloneProfileMap(merged.danmakuProviderProfiles);
    // Seed active preset/region/provider profile on first load if user already configured it,
    // so switching away and back immediately preserves existing custom settings.
    const activePreset = merged.translatePreset || 'dashscope_cn';
    if (
      !merged.translatePresetProfiles[activePreset] &&
      (merged.translateBaseUrl || merged.translateModel || merged.translateApiKey || merged.translateReasoningEffort)
    ) {
      merged.translatePresetProfiles[activePreset] = {
        baseUrl: String(merged.translateBaseUrl || '').trim(),
        model: String(merged.translateModel || '').trim(),
        apiKey: String(merged.translateApiKey || '').trim(),
        reuseDashscopeKey: Boolean(merged.translateReuseDashscopeKey),
        reasoningEffort: String(merged.translateReasoningEffort || '').trim()
      };
    }
    const activeRegion = merged.dashscopeRegion || 'cn';
    if (!merged.dashscopeRegionProfiles[activeRegion] && merged.dashscopeApiKey) {
      merged.dashscopeRegionProfiles[activeRegion] = {
        apiKey: String(merged.dashscopeApiKey || '').trim(),
        customBaseUrl: String(merged.dashscopeCustomBaseUrl || '').trim(),
        asrModel: String(merged.asrModel || '').trim()
      };
    }
    const activeDmProv = merged.danmakuProvider || 'follow';
    if (
      !merged.danmakuProviderProfiles[activeDmProv] &&
      (merged.danmakuCustomModel || merged.danmakuCustomBaseUrl || merged.danmakuCustomApiKey)
    ) {
      merged.danmakuProviderProfiles[activeDmProv] = {
        customModel: String(merged.danmakuCustomModel || '').trim(),
        customBaseUrl: String(merged.danmakuCustomBaseUrl || '').trim(),
        customApiKey: String(merged.danmakuCustomApiKey || '').trim()
      };
    }
    if (!merged.danmakuStaticDictByLang || typeof merged.danmakuStaticDictByLang !== 'object' || Array.isArray(merged.danmakuStaticDictByLang)) {
      merged.danmakuStaticDictByLang = {};
    } else {
      merged.danmakuStaticDictByLang = Object.assign({}, merged.danmakuStaticDictByLang);
    }
    // Only a legacy profile without a language map needs scalar migration.
    const activeLang = merged.targetLanguage || 'ko';
    const dicts = merged.danmakuStaticDictByLang;
    if (!Object.keys(dicts).length && typeof stored?.danmakuStaticDictText === 'string') {
      dicts[activeLang] = stored.danmakuStaticDictText;
    }
    // Repair only exact stock copies left by the old quick switch. Keep edits.
    for (const [lang, text] of Object.entries(dicts)) {
      if (text !== getDefaultDanmakuStaticText(lang) && Object.values(DEFAULT_DANMAKU_STATIC_PRESETS).includes(text)) {
        delete dicts[lang];
      }
    }
    const activeText = getDanmakuStaticDictForLang(merged, activeLang);
    dicts[activeLang] = activeText;
    merged.danmakuStaticDictText = activeText;
    // Only replace exact legacy stock templates. Keep custom prompts and saved batch settings.
    if (
      merged.systemPrompt === LEGACY_V1_SYSTEM_PROMPT ||
      merged.systemPrompt === LEGACY_SHORT_SYSTEM_PROMPT ||
      merged.systemPrompt === LEGACY_V2_SYSTEM_PROMPT
    ) {
      merged.systemPrompt = DEFAULT_SYSTEM_PROMPT;
    }
    if (
      merged.userPrompt === LEGACY_V1_USER_PROMPT ||
      merged.userPrompt === LEGACY_SHORT_USER_PROMPT ||
      merged.userPrompt === LEGACY_V2_USER_PROMPT
    ) {
      merged.userPrompt = DEFAULT_USER_PROMPT;
    }
    if (
      merged.danmakuSystemPrompt === LEGACY_V1_DANMAKU_SYSTEM_PROMPT ||
      merged.danmakuSystemPrompt === LEGACY_V2_DANMAKU_SYSTEM_PROMPT
    ) {
      merged.danmakuSystemPrompt = DEFAULT_DANMAKU_SYSTEM_PROMPT;
    }
    if (
      merged.danmakuUserPrompt === LEGACY_V1_DANMAKU_USER_PROMPT ||
      merged.danmakuUserPrompt === LEGACY_V2_DANMAKU_USER_PROMPT
    ) {
      merged.danmakuUserPrompt = DEFAULT_DANMAKU_USER_PROMPT;
    }
    return merged;
  }

  function computeSimpleHash(str) {
    let hash = 2166136261;
    const input = String(str || '');
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  function getActiveGlossary(settings, videoMeta) {
    const tagText = Array.isArray(videoMeta?.tags)
      ? videoMeta.tags
          .map((t) => (typeof t === 'string' ? t : t && typeof t === 'object' ? t.tag_name || t.name || '' : ''))
          .filter(Boolean)
          .join(' ')
      : String(videoMeta?.tags || '');
    const haystack = [videoMeta?.title, videoMeta?.owner, videoMeta?.desc, tagText].join(' ').toLowerCase();
    return (settings.glossary || []).filter(g => {
      if (!g || g.enabled === false || !g.source || !g.target) return false;
      const scope = String(g.scope || '').trim();
      // Only the three unedited Korean examples are language-specific.
      if (settings.targetLanguage !== 'ko' && !scope && DEFAULT_SETTINGS.glossary.some(
        stock => g.id === stock.id && g.source === stock.source && g.target === stock.target
      )) return false;
      return !scope || scope.toLowerCase().split(/[,，|]/)
        .some(keyword => keyword.trim() && haystack.includes(keyword.trim()));
    });
  }

  function glossarySignature(settings, videoTitle, videoMeta) {
    const terms = getActiveGlossary(settings, { ...videoMeta, title: videoTitle ?? videoMeta?.title })
      .map((g) => `${g.source}=${g.target}`)
      .sort()
      .join('|');
    return settings.onlyMatchedGlossary === false && terms ? 'all::' + terms : terms;
  }

  function getTranslateCacheSignature(settings, videoTitle, videoMeta) {
    const tCfg = getEffectiveTranslateConfig(settings);
    return computeSimpleHash(
      [
        settings.targetLanguage,
        settings.customTargetLanguage,
        tCfg.model,
        settings.batchSize,
        settings.contextLines,
        settings.systemPrompt,
        settings.userPrompt,
        glossarySignature(settings, videoTitle, videoMeta)
      ].join('::')
    );
  }

  function getAsrCacheSignature(settings) {
    const fields = [
      settings.asrModel,
      settings.asrLanguage,
      settings.firstSliceSeconds,
      settings.sliceSeconds,
      settings.sliceOverlapSeconds
    ];
    // Preserve existing cache hits with the default recognition parameters.
    const extra = (settings.asrExtraParamsJson || '').trim();
    const endpoint = getDashScopeBaseUrl(settings);
    const maxChars = Number(settings.maxSentenceChars) || DEFAULT_SETTINGS.maxSentenceChars;
    if (settings.asrEnableWords === false || settings.asrEnableItn === false || extra ||
        endpoint !== getDashScopeBaseUrl(DEFAULT_SETTINGS) || maxChars !== DEFAULT_SETTINGS.maxSentenceChars) {
      fields.push(endpoint, settings.asrEnableWords, settings.asrEnableItn, maxChars, extra);
    }
    return computeSimpleHash(fields.join('::'));
  }

  function getDanmakuCacheSignature(settings, videoTitle, videoMeta) {
    const tCfg = getEffectiveDanmakuTranslateConfig(settings);
    return computeSimpleHash(
      [
        settings.targetLanguage,
        settings.customTargetLanguage,
        tCfg.provider,
        tCfg.baseUrl,
        tCfg.model,
        tCfg.reasoningEffort,
        settings.danmakuMaxPerSec,
        settings.danmakuMinWeight,
        settings.danmakuUseStaticDict,
        getDanmakuStaticDictForLang(settings, settings.targetLanguage),
        settings.danmakuSystemPrompt,
        settings.danmakuUserPrompt,
        glossarySignature(settings, videoTitle, videoMeta)
      ].join('::')
    );
  }

  globalScope.BiliQwenConfig = {
    TARGET_LANGUAGES,
    ASR_LANGUAGES,
    ASR_MODELS,
    TRANSLATE_PRESETS,
    DEFAULT_SYSTEM_PROMPT,
    DEFAULT_USER_PROMPT,
    DEFAULT_DANMAKU_SYSTEM_PROMPT,
    DEFAULT_DANMAKU_USER_PROMPT,
    DEFAULT_DANMAKU_STATIC_PRESETS,
    getDefaultDanmakuStaticText,
    getDanmakuStaticDictForLang,
    mergeDanmakuStaticDictText,
    DEFAULT_SETTINGS,
    getDashScopeBaseUrl,
    getTargetLanguagePromptName,
    getEffectiveTranslateConfig,
    getEffectiveDanmakuTranslateConfig,
    getActiveGlossary,
    mergeSettings,
    computeSimpleHash,
    getTranslateCacheSignature,
    getAsrCacheSignature,
    getDanmakuCacheSignature
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
