// client.mjs — AI 推荐音乐。
//
// 职责分工：
//   - 这里（渲染进程）：记录听歌历史（playback 事件 + storage）、注册设置与首页
//     标签页、把听歌档案交给 main、拿到 AI 的推荐清单后在 Omni 里搜索匹配，
//     变成可播放的曲目（omni.searchSongs → playback.playSong/enqueue）。
//   - main.cjs（主进程）：调 OpenAI 兼容接口拿推荐，密钥走 Folium 的 secret
//     设置，从不过 IPC。
//
// 用到的宿主接口全部是 Folium 1.7 的公开成员：storage、events、playback
// （playSong/enqueue，权限 playback.control）、omni（免权限）、registries
// （settingsSections/homeTabs/commands）、ui（toast/icon/openHomeTab）、rpc。
// 不读宿主内部状态，不碰 localStorage。

const MINOR_REQUIRED = 7;       // Folium 1.7 起（Folia 0.7.22+）所需成员才齐；Folium 2.x 全兼容
const PLAY_MIN_MS = 30000;      // 一首歌听满这么久才算一次有效播放
const HISTORY_KEY = 'history-v1';
const RESULTS_KEY = 'results-v1';
const HISTORY_CAP = 600;        // 记录的歌数上限（storage 配额 1MB，绰绰有余）
const RECENT_CAP = 80;          // 最近播放环形缓冲
const SEARCH_LIMIT = 15;        // 每条推荐在音源里搜几条候选(热门歌翻唱多,候选太窄会错过指定歌手的版本)
const RESOLVE_POOL = 4;         // 并发搜索数（omni 限额：每模组 120 次/分、并发 8）
const CLEAR_ARM_MS = 4000;      // 「清除历史」两次点击的确认窗口
const RESULTS_CAP = 60;         // 推荐列表在页面上保留的最大行数（电台追加会不断变长）
const RADIO_RUNWAY_MIN = 2;     // 队列里当前歌之后不足这个数就开始补充下一批
const RADIO_COOLDOWN_MS = 60000; // 一批补充颗粒无收时的冷却

const say = {
  needUrl: '先在模组设置里填写 OpenAI 兼容接口地址',
  needKey: '先在模组设置里填写 API 密钥（加密保存在本机）',
  generating: '正在让 AI 挑歌…',
  generated: (n) => `AI 推荐了 ${n} 首歌，正在音源里搜索匹配…`,
  generateFailed: '生成推荐失败',
  noSongs: 'AI 没有给出可用的推荐',
  noSource: '没有可用的在线音源，无法把推荐匹配成可播放的歌；请在 Folia 里配置/登录一个音源',
  cleared: '已清除听歌记录',
  clearConfirm: '再点一次确认清除',
  enqueued: (n) => `已把 ${n} 首推荐加入队列`,
};

const explainOmniError = (error) => {
  const code = error?.code ?? error?.message ?? '';
  const text = String(code);
  if (text.includes('rate-limited')) return '搜索太频繁，稍后再试';
  if (text.includes('unsupported') || text.includes('endpoint-denied')) return '当前音源不支持搜索';
  if (text.includes('account-changed') || text.includes('auth') || text.includes('sign-in')) return '音源需要先登录';
  if (text.includes('aborted')) return '已取消';
  return text.slice(0, 80) || '搜索失败';
};

/* 提示文案：模组面板的注册项用双语对象；页面内容按宿主语言取一份。 */
const T = (zh, en) => ({ 'zh-CN': zh, en });

export default function activate(folium) {
  // 老宿主上什么都不注册，免得装出一个按了没反应的模组。
  const major = Number(folium.host?.folium?.major ?? 1);
  const minor = Number(folium.host?.folium?.minor ?? 0);
  // Folium 1.7+ 与 2.x 都支持：2.x 是 1.x 的超集（本模组用到的成员全部健在），
  // 旧名（api.storage.data 等）我们从没碰过，deprecated 警告一条也不会有。
  if (major < 1 || (major === 1 && minor < MINOR_REQUIRED)) {
    folium.log?.warn?.(`AI 推荐音乐需要 Folium 1.${MINOR_REQUIRED}+ 或 Folium 2.x（当前 ${major}.${minor}），已跳过激活`);
    return () => {};
  }

  const playback = folium.playback;
  const log = folium.log ?? console;
  let disposed = false;
  let currentLang = 'zh-CN';

  // ---------------------------------------------------------------- 通用

  const toast = (message, type = 'info') => {
    try { folium.ui.toast(message, { type }); } catch { /* 导出窗口里没有 toast */ }
  };

  const localeOf = () => {
    try { return String(folium.ui?.locale ?? '') || currentLang; } catch { return currentLang; }
  };

  /** 双语文案按当前语言取（注册项的 label 走宿主的本地化，不走这里）。 */
  const tr = (zh, en) => {
    const lang = localeOf();
    return /en/i.test(lang) ? en : zh;
  };

  const keyOf = (song) => `${String(song?.source ?? '')}\u0000${String(song?.id ?? '')}`;

  const songSnapshot = (song) => ({
    id: String(song?.id ?? ''),
    source: String(song?.source ?? ''),
    title: String(song?.title ?? '').slice(0, 200),
    artist: String(song?.artist ?? '').slice(0, 200),
    album: String(song?.album ?? '').slice(0, 200),
  });

  const splitArtists = (artist) => String(artist ?? '')
    .split(/\s*[/&、,，;；]\s*/)
    .map((name) => name.trim())
    .filter(Boolean);

  /** 歌手熟悉度：从本模组历史 + 「听歌档案」聚合的播放次数。用途：同一首歌
   *  在音源里有多个歌手的版本（原唱/翻唱/女声版）时，匹配得分里加上「你更常
   *  听谁」的偏好，让「就让这大雨全都落下」落到你常听的旺仔小乔而不是原唱。
   *  惰性重建：loadHistory / refreshArchive 后置脏。 */
  let familiarityMap = new Map();
  let familiarityDirty = true;
  let playlistSongsCache = null;

  const markFamiliarityDirty = () => { familiarityDirty = true; };

  const familiarityOf = (artist) => {
    if (familiarityDirty) {
      const map = new Map();
      const bump = (names, plays) => {
        for (const name of names) {
          if (!name) continue;
          map.set(name, (map.get(name) ?? 0) + plays);
        }
      };
      const flags = dataFlags();
      if (flags.own) {
        for (const song of Object.values(history.songs ?? {})) bump(splitArtists(song.a), song.p);
      }
      if (flags.archive && archiveProfile?.status === 'linked') {
        for (const artist of archiveProfile.topArtists ?? []) bump(splitArtists(artist.name), artist.plays ?? 0);
        for (const song of archiveProfile.topSongs ?? []) bump(splitArtists(song.a), song.p ?? 0);
      }
      if (flags.stats && statsProfile?.status === 'linked') {
        for (const artist of statsProfile.topArtists ?? []) bump(splitArtists(artist.name), artist.plays ?? 0);
        for (const song of statsProfile.topSongs ?? []) bump(splitArtists(song.a), song.p ?? 0);
      }
      // 歌单歌手也算「认识」（playlists-only 或开了歌单联动时）：记 2 分（弱于真实播放）。
      if (playlistSongsCache) {
        for (const song of playlistSongsCache) bump(splitArtists(song.artist), 2);
      }
      familiarityMap = map;
      familiarityDirty = false;
    }
    if (!artist) return 0;
    // 候选歌手名的最大熟悉度（候选可能写「旺仔小乔 / 某人」多歌手署名）。
    let best = 0;
    for (const name of splitArtists(artist)) {
      best = Math.max(best, familiarityMap.get(name) ?? 0);
    }
    return best;
  };

  // ---------------------------------------------------------------- 听歌历史

  let history = { v: 1, songs: {}, recent: [] };
  let saveTimer = null;

  const normalizeHistory = (raw) => {
    const songs = {};
    const source = raw?.songs && typeof raw.songs === 'object' && !Array.isArray(raw.songs) ? raw.songs : {};
    for (const [key, entry] of Object.entries(source)) {
      if (!entry || typeof entry !== 'object' || !entry.t) continue;
      songs[key] = {
        t: String(entry.t).slice(0, 200),
        a: String(entry.a ?? ''),
        al: String(entry.al ?? ''),
        s: String(entry.s ?? ''),
        p: Number.isFinite(entry.p) ? Math.max(0, Math.round(entry.p)) : 0,
        q: Number.isFinite(entry.q) ? Math.max(0, Math.round(entry.q)) : 0,
        last: Number.isFinite(entry.last) ? entry.last : 0,
      };
    }
    const recentRaw = Array.isArray(raw?.recent) ? raw.recent : [];
    const recent = [];
    for (const entry of recentRaw) {
      if (!entry || typeof entry !== 'object' || !entry.t) continue;
      recent.push({
        t: String(entry.t).slice(0, 200),
        a: String(entry.a ?? ''),
        al: String(entry.al ?? ''),
        at: Number.isFinite(entry.at) ? entry.at : 0,
      });
      if (recent.length >= RECENT_CAP) break;
    }
    return { v: 1, songs, recent };
  };

  const trimHistory = () => {
    const entries = Object.entries(history.songs);
    if (entries.length <= HISTORY_CAP) return;
    entries.sort(([, x], [, y]) => (y.last - x.last) || (y.p - x.p));
    const kept = entries.slice(0, HISTORY_CAP);
    history.songs = Object.fromEntries(kept);
  };

  const loadHistory = async () => {
    try {
      const raw = await folium.storage.get(HISTORY_KEY);
      if (raw && typeof raw === 'object') history = normalizeHistory(raw);
      markFamiliarityDirty();
    } catch (error) {
      log.warn?.('读取听歌历史失败', error);
    }
  };

  const saveHistoryNow = async () => {
    try { await folium.storage.set(HISTORY_KEY, history); } catch (error) { log.warn?.('听歌历史没写进去', error); }
  };

  const scheduleSave = () => {
    if (saveTimer !== null) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveHistoryNow();
    }, 1500);
  };

  /** 「记录听歌历史」关掉时：不记新的播放与跳过（已有记录仍会进档案）。 */
  const trackingEnabled = () => {
    try { return readSettings().trackHistory; } catch { return true; }
  };

  const recordPlay = (song) => {
    if (!trackingEnabled()) return;
    const key = keyOf(song);
    if (!key.trim()) return;
    const entry = history.songs[key] ?? {
      t: song.title, a: song.artist, al: song.album, s: song.source, p: 0, q: 0, last: 0,
    };
    entry.p += 1;
    entry.last = Date.now();
    history.songs[key] = entry;
    // 最近播放：同一首连播只更新时间戳。
    const head = history.recent[0];
    if (head && head.t === entry.t && head.a === entry.a) {
      head.at = entry.last;
    } else {
      history.recent.unshift({ t: entry.t, a: entry.a, al: entry.al, at: entry.last });
      if (history.recent.length > RECENT_CAP) history.recent.length = RECENT_CAP;
    }
    trimHistory();
    scheduleSave();
    markFamiliarityDirty();
    render();
  };

  const recordSkip = (song) => {
    if (!trackingEnabled()) return;
    const key = keyOf(song);
    if (!key.trim()) return;
    const entry = history.songs[key] ?? {
      t: song.title, a: song.artist, al: song.album, s: song.source, p: 0, q: 0, last: 0,
    };
    entry.q += 1;
    history.songs[key] = entry;
    scheduleSave();
  };

  // ---------------------------------------------------------------- 播放追踪

  /** 当前歌的追踪槽：`counted` 之后这首歌在这台机器上的播放已记过一次。 */
  let current = null;

  const isPlaying = () => {
    try { return playback.getState()?.state === 'playing'; } catch { return false; }
  };

  const finalizeCurrent = () => {
    if (!current) return;
    if (!current.counted) {
      const elapsed = Date.now() - current.since;
      if (elapsed >= PLAY_MIN_MS) recordPlay(current.dto);
      else recordSkip(current.dto);
    }
    current = null;
  };

  const onSongChanged = () => {
    finalizeCurrent();
    const song = (() => { try { return playback.getState()?.song ?? null; } catch { return null; } })();
    if (!song || !song.ref) { current = null; radioTick(); return; }
    const dto = songSnapshot(song);
    current = { key: keyOf(dto), dto, since: Date.now(), counted: false };
    // 成功换到新歌：重置连续失败计数。
    failedStreak = 0;
    // 换歌即检查电台跑道：歌与歌的间隙是补充下一批的最佳时机。
    radioTick();
  };

  const tickPlayback = () => {
    if (!current || current.counted) return;
    if (Date.now() - current.since >= PLAY_MIN_MS && isPlaying()) {
      recordPlay(current.dto);
      current.counted = true;
    }
  };

  // ---------------------------------------------------------------- 不感兴趣

  /* 「不感兴趣」：比跳过更强的负反馈。作用两层——
   *  ① 摘要层：把这些歌手/歌曲作为显式排除项写进提示词，并要求 AI 避开；
   *  ② 结果层：生成后把命中排除项的新行直接标记为排除（AI 不听话时的保险）。
   *  歌手级记忆条目带时间戳，超过 DISLIKE_MAX_AGE_MS 的自动失效，避免几年前的
   *  一次「不喜欢」永久封杀一个歌手。 */

  const DISLIKE_KEY = 'dislike-v1';
  const DISLIKE_ARTIST_CAP = 60;
  const DISLIKE_SONG_CAP = 60;
  const DISLIKE_MAX_AGE_MS = 180 * 24 * 3600 * 1000; // 半年
  const DISLIKE_SAVE_DEBOUNCE_MS = 1200;

  let dislike = { v: 1, artists: {}, songs: {} };
  let dislikeTimer = null;

  const normalizeDislike = (raw) => {
    const now = Date.now();
    const artists = {};
    const songs = {};
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    for (const [name, entry] of Object.entries(src.artists ?? {})) {
      const at = Number(entry?.at) || 0;
      const count = Number(entry?.count) || 1;
      if (typeof name === 'string' && name.trim() && now - at < DISLIKE_MAX_AGE_MS) {
        artists[name.trim().slice(0, 120)] = { at, count };
      }
    }
    for (const [key, entry] of Object.entries(src.songs ?? {})) {
      const at = Number(entry?.at) || 0;
      const count = Number(entry?.count) || 1;
      if (typeof key === 'string' && key.includes('\u0000') && now - at < DISLIKE_MAX_AGE_MS) {
        songs[key.slice(0, 340)] = { at, count };
      }
    }
    const trimTo = (obj, cap) => {
      const entries = Object.entries(obj).sort(([, x], [, y]) => y.at - x.at);
      return Object.fromEntries(entries.slice(0, cap));
    };
    return { v: 1, artists: trimTo(artists, DISLIKE_ARTIST_CAP), songs: trimTo(songs, DISLIKE_SONG_CAP) };
  };

  const loadDislike = async () => {
    try {
      const raw = await folium.storage.get(DISLIKE_KEY);
      dislike = normalizeDislike(raw);
    } catch (error) { log.warn?.('读取不感兴趣记录失败', error); }
  };

  const saveDislikeNow = async () => {
    try { await folium.storage.set(DISLIKE_KEY, dislike); } catch (error) { log.warn?.('不感兴趣记录没写进去', error); }
  };

  const scheduleDislikeSave = () => {
    if (dislikeTimer !== null) return;
    dislikeTimer = setTimeout(() => {
      dislikeTimer = null;
      void saveDislikeNow();
    }, DISLIKE_SAVE_DEBOUNCE_MS);
  };

  /** 记一次「不感兴趣」：歌名+歌手各记一份（同歌手叠加计数）。
   *  `artistOnly=true` 时只记歌手（推荐页整行用）。 */
  const recordDislike = (title, artist, { artistOnly = false } = {}) => {
    const now = Date.now();
    for (const name of splitArtists(artist)) {
      const existing = dislike.artists[name] ?? { at: 0, count: 0 };
      dislike.artists[name] = { at: now, count: existing.count + 1 };
    }
    if (!artistOnly) {
      const key = `${String(title ?? '').slice(0, 200)}\u0000${String(artist ?? '').slice(0, 140)}`;
      if (String(title ?? '').trim()) {
        const existing = dislike.songs[key] ?? { at: 0, count: 0 };
        dislike.songs[key] = { at: now, count: existing.count + 1 };
      }
    }
    dislike.artists = normalizeDislike(dislike).artists;
    dislike.songs = normalizeDislike(dislike).songs;
    scheduleDislikeSave();
  };

  const dislikeArtistNames = () => Object.keys(dislike.artists);

  /** 新行是否命中排除项（AI 不听话时的结果层保险）。 */
  const isDisliked = (title, artist) => {
    const songKey = `${String(title ?? '')}\u0000${String(artist ?? '')}`;
    if (dislike.songs[songKey]) return true;
    return splitArtists(artist).some((name) => dislike.artists[name]);
  };

  /** 最近的排除项（页面上展示「减少推荐」的对象，最多8条）。 */
  const recentDislikes = () => {
    const merged = [
      ...Object.entries(dislike.artists).map(([name, e]) => ({ name, count: e.count, at: e.at, kind: 'artist' })),
      ...Object.entries(dislike.songs).map(([key, e]) => {
        const [t, a] = key.split('\u0000');
        return { name: a ? `${a}《${t}》` : `《${t}》`, count: e.count, at: e.at, kind: 'song' };
      }),
    ].sort((x, y) => y.at - x.at);
    return merged.slice(0, 8);
  };

  const clearDislike = async () => {
    dislike = { v: 1, artists: {}, songs: {} };
    try {
      await folium.storage.delete(DISLIKE_KEY);
      toast(tr('已清空全部「不感兴趣」记录', 'All dislikes cleared'), 'success');
    } catch (error) { log.warn?.('清空不感兴趣记录失败', error); }
    render();
  };

  // ---------------------------------------------------------------- 设置

  const settingsSection = folium.registries.settingsSections.register({
    id: 'recommend',
    label: T('AI 推荐音乐', 'AI music recommendations'),
    description: T(
      '用 OpenAI 兼容接口，根据你平时的听歌记录推荐新歌。接口地址与密钥填在这里，不读取 Folia 自己的 AI 设置。',
      'Recommends songs from an OpenAI-compatible endpoint based on your listening history. The endpoint and key live here; Folia’s own AI settings are not read.',
    ),
    settings: [
      {
        key: 'apiUrl',
        type: 'text',
        label: T('接口地址', 'API base URL'),
        description: T(
          'OpenAI 兼容接口。填 https://host 或 https://host/v1 都可以，会自动补 /chat/completions。',
          'An OpenAI-compatible endpoint; /chat/completions is appended automatically.',
        ),
        defaultValue: '',
      },
      {
        key: 'model',
        type: 'text',
        label: T('模型', 'Model'),
        description: T('要使用的模型名，例如 gpt-4o-mini、deepseek-chat。', 'Model name to call.'),
        defaultValue: 'gpt-4o-mini',
      },
      {
        key: 'apiKey',
        type: 'secret',
        label: T('API 密钥', 'API key'),
        description: T('只保存在本机，由系统加密存放。', 'Stored on this machine only, sealed by the OS.'),
      },
      {
        key: 'temperature',
        type: 'number',
        label: T('温度', 'Temperature'),
        description: T('越高越敢推。0.8 左右比较合适。', 'Higher is more adventurous; around 0.8 works well.'),
        defaultValue: 0.8,
        min: 0,
        max: 2,
        step: 0.1,
      },
      {
        key: 'recommendCount',
        type: 'number',
        label: T('每次推荐数量', 'Songs per batch'),
        defaultValue: 8,
        min: 3,
        max: 20,
        step: 1,
      },
      {
        key: 'maxRounds',
        type: 'number',
        label: T('验证轮数上限', 'Verification round limit'),
        description: T(
          'AI 推荐前会用工具在音源里验证候选，批量进行，通常 3–5 轮足够；更复杂的口味可以调高。范围 2–24。',
          'The AI verifies candidates against your source in batches; 3–5 rounds is usually enough. Range 2–24.',
        ),
        defaultValue: 8,
        min: 2,
        max: 24,
        step: 1,
      },
      {
        key: 'searchGapMs',
        type: 'number',
        label: T('搜索间隔（毫秒）', 'Search gap (ms)'),
        description: T(
          '两次音源搜索之间的最小间隔。音源限频严格时调大（如 1500），一般 800 足够。',
          'Minimum gap between source searches. Raise it (e.g. 1500) if your provider rate-limits aggressively.',
        ),
        defaultValue: 800,
        min: 0,
        max: 5000,
        step: 100,
      },
      {
        key: 'autoEnqueue',
        type: 'boolean',
        label: T('搜索到后自动加入队列', 'Auto enqueue matched songs'),
        description: T(
          '开着时：推荐在音源里匹配成功就自动接在当前队列后面（队列空着就直接开始播放）。',
          'When on, matched songs are appended to the queue (or start playing if the queue is empty).',
        ),
        defaultValue: false,
      },
      {
        key: 'userNote',
        type: 'text',
        label: T('额外偏好（可选）', 'Preference hint (optional)'),
        description: T('例如「多来点日语歌」「最近想听安静的」，会一并交给 AI。', 'For example “more Japanese songs”, “calm for now”.'),
        defaultValue: '',
      },
      {
        key: 'useOwnData',
        type: 'boolean',
        label: T('依据 ①：本模组记录', 'Source ①: this mod’s records'),
        description: T(
          '使用本模组自己记录的听歌历史（30 秒计播/跳过规则）。',
          'Use the listening history this mod records itself (30s = play, quick skip = skip).',
        ),
        defaultValue: true,
      },
      {
        key: 'useArchiveData',
        type: 'boolean',
        label: T('依据 ②：「听歌档案」模组', 'Source ②: Listening Archive mod'),
        description: T(
          '勾选后读取官方「听歌档案」(listening-archive) 模组的长期记录（只读）。',
          'Reads the long-term records of the official Listening Archive mod (read-only).',
        ),
        defaultValue: true,
      },
      {
        key: 'useStatsData',
        type: 'boolean',
        label: T('依据 ③：「本地听歌统计」模组', 'Source ③: Listening Stats mod'),
        description: T(
          '勾选后读取「本地听歌统计」(listening-stats) 模组的聚合统计（只读）。',
          'Reads the aggregated stats of the Listening Stats mod (read-only).',
        ),
        defaultValue: true,
      },
      {
        key: 'usePlaylistsData',
        type: 'boolean',
        label: T('依据 ④：我的账号歌单', 'Source ④: my account playlists'),
        description: T(
          '勾选后拉取你登录的网易云账号的歌单曲目（platform.raw 只读，不写入）；登录状态或歌单变化后自动生效。',
          'Pulls the playlists of your signed-in NetEase account (platform.raw read-only); picks up sign-in changes automatically.',
        ),
        defaultValue: true,
      },
      {
        key: 'trackHistory',
        type: 'boolean',
        label: T('记录我的听歌历史', 'Track my listening history'),
        description: T(
          '推荐完全依赖这份记录。关掉后不再记录新的播放（已有记录仍会被读取）。',
          'Recommendations are built on this record. When off, new plays are not recorded (existing data is still read).',
        ),
        defaultValue: true,
      },
    ],
  });

  const readSettings = () => {
    try {
      const values = settingsSection.settings.get() ?? {};
      /* 旧版迁移：dataType 下拉 / useArchive / usePlaylists → 新的 4 个勾选框。
       * 只在对应新键还没被用户碰过时生效；一旦勾过新框就完全以新框为准。 */
      const legacyMode = String(values.dataType ?? 'all');
      const hasNew = (k) => Object.hasOwn(values, k);
      const legacyOff = (k) => (hasNew(k) ? values[k] === false : false);
      const flags = {
        useOwnData: hasNew('useOwnData') ? values.useOwnData === true : legacyMode !== 'playlists-only',
        useArchiveData: hasNew('useArchiveData') ? values.useArchiveData === true : (legacyOff('useArchiveData') || legacyMode === 'own' || legacyMode === 'stats' || legacyMode === 'playlists-only' || values.useArchive === false ? false : true),
        useStatsData: hasNew('useStatsData') ? values.useStatsData === true : (legacyOff('useStatsData') || legacyMode === 'own' || legacyMode === 'archive' || legacyMode === 'playlists-only' ? false : true),
        usePlaylistsData: hasNew('usePlaylistsData') ? values.usePlaylistsData === true : (legacyOff('usePlaylistsData') || (legacyMode !== 'playlists-only' && values.usePlaylists === false) ? false : true),
      };
      return {
        apiUrl: String(values.apiUrl ?? '').trim(),
        model: String(values.model ?? '').trim(),
        temperature: Number(values.temperature),
        recommendCount: Math.round(Number(values.recommendCount)),
        autoEnqueue: values.autoEnqueue === true,
        userNote: String(values.userNote ?? '').trim(),
        ...flags,
        useToolCalls: true,
        maxRounds: Math.round(Number(values.maxRounds)),
        trackHistory: values.trackHistory !== false,
      };
    } catch {
      return { apiUrl: '', model: '', temperature: 0.8, recommendCount: 8, autoEnqueue: false, userNote: '', useOwnData: true, useArchiveData: true, useStatsData: true, usePlaylistsData: true, useToolCalls: false, maxRounds: 8, trackHistory: true };
    }
  };

  const hasKey = async () => {
    try { return (await folium.secrets.has('apiKey')) === true; } catch { return false; }
  };

  // ---------------------------------------------------------------- 听歌档案

  /** 「听歌档案」联动状态：null=还没查过；否则是 main 返回的 profile。 */
  let archiveProfile = null;
  let archiveStatusKnown = false;
  /** 「本地听歌统计」联动状态（同款机制）。 */
  let statsProfile = null;
  let statsStatusKnown = false;

  const refreshArchive = async () => {
    try {
      archiveProfile = await folium.rpc.call('archiveProfile');
      archiveStatusKnown = true;
      markFamiliarityDirty();
    } catch (error) {
      // 读不到就静默退回本模组自己的记录：联动是增强，不是依赖。
      archiveProfile = null;
      archiveStatusKnown = false;
      log.warn?.('读取「听歌档案」记录失败', error);
    }
  };

  const refreshStats = async () => {
    try {
      statsProfile = await folium.rpc.call('statsProfile');
      statsStatusKnown = true;
    } catch (error) {
      statsProfile = null;
      statsStatusKnown = false;
      log.warn?.('读取「本地听歌统计」失败', error);
    }
  };

  /** 各听歌数据源的启用状态（含容错）。 */
  const dataFlags = () => {
    try {
      const cfg = readSettings();
      return { own: cfg.useOwnData !== false, archive: cfg.useArchiveData !== false, stats: cfg.useStatsData !== false, playlists: cfg.usePlaylistsData !== false };
    } catch {
      return { own: true, archive: true, stats: true, playlists: true };
    }
  };

  /** 本模组自己记录的口味档案（客户端追踪的那份）。 */
  const buildOwnDigest = () => {
    const songs = Object.values(history.songs);
    const totalPlays = songs.reduce((sum, s) => sum + s.p, 0);
    if (songs.length === 0) {
      return { empty: true, trackedSongs: 0, totalPlays: 0, topArtists: [], topSongs: [], recent: [], skips: [] };
    }
    const artistAgg = new Map();
    for (const song of songs) {
      for (const name of splitArtists(song.a)) {
        artistAgg.set(name, (artistAgg.get(name) ?? 0) + song.p);
      }
    }
    const topArtists = [...artistAgg.entries()]
      .filter(([, plays]) => plays > 0)
      .sort((x, y) => y[1] - x[1])
      .slice(0, 12)
      .map(([name, plays]) => ({ name, plays }));
    const topSongs = songs
      .filter((s) => s.p > 0)
      .sort((x, y) => (y.p - x.p) || (y.last - x.last))
      .slice(0, 15)
      .map((s) => ({ t: s.t, a: s.a, p: s.p }));
    const recent = history.recent.slice(0, 25).map((r) => ({ t: r.t, a: r.a }));
    const skips = songs
      .filter((s) => s.q >= 2 && s.p === 0)
      .sort((x, y) => y.q - x.q)
      .slice(0, 8)
      .map((s) => ({ t: s.t, a: s.a, q: s.q }));
    return {
      empty: topArtists.length === 0 && topSongs.length === 0 && recent.length === 0,
      trackedSongs: songs.length,
      totalPlays,
      topArtists,
      topSongs,
      recent,
      skips,
    };
  };

  /** 合并「听歌档案」的长期记录与本模组自己的记录。两边对同一首歌的播放
   *  会各自计一次（自有记录是安装本模组之后的子集），对口味排序几乎没有
   *  影响，换来的是任何一边缺席时另一边仍完整可用。 */
  const mergeDigests = (own, archive) => {
    const artistMap = new Map();
    for (const artist of own.topArtists ?? []) artistMap.set(artist.name, (artistMap.get(artist.name) ?? 0) + artist.plays);
    for (const artist of archive.topArtists ?? []) artistMap.set(artist.name, (artistMap.get(artist.name) ?? 0) + artist.plays);
    const topArtists = [...artistMap.entries()]
      .sort((x, y) => y[1] - x[1])
      .slice(0, 12)
      .map(([name, plays]) => ({ name, plays }));

    const songMap = new Map();
    for (const song of own.topSongs ?? []) songMap.set(`${song.t}\u0000${song.a}`, { ...song });
    for (const song of archive.topSongs ?? []) {
      const key = `${song.t}\u0000${song.a}`;
      const existing = songMap.get(key);
      songMap.set(key, existing ? { ...existing, p: existing.p + song.p } : { ...song });
    }
    const topSongs = [...songMap.values()].sort((x, y) => y.p - x.p).slice(0, 15);

    const seenRecent = new Set();
    const recent = [];
    for (const entry of [...(own.recent ?? []), ...(archive.recent ?? [])]) {
      const key = `${entry.t}\u0000${entry.a}`;
      if (seenRecent.has(key)) continue;
      seenRecent.add(key);
      recent.push(entry);
      if (recent.length >= 25) break;
    }

    const skipMap = new Map();
    for (const skip of own.skips ?? []) skipMap.set(`${skip.t}\u0000${skip.a}`, (skipMap.get(`${skip.t}\u0000${skip.a}`) ?? 0) + skip.q);
    for (const skip of archive.skips ?? []) skipMap.set(`${skip.t}\u0000${skip.a}`, (skipMap.get(`${skip.t}\u0000${skip.a}`) ?? 0) + skip.q);
    const skips = [...skipMap.entries()]
      .map(([key, q]) => {
        const [t, a] = key.split('\u0000');
        return { t, a, q };
      })
      .sort((x, y) => y.q - x.q)
      .slice(0, 8);

    return {
      empty: topArtists.length === 0 && topSongs.length === 0 && recent.length === 0,
      trackedSongs: (own.trackedSongs ?? 0) + (archive.songs ?? 0),
      totalPlays: (own.totalPlays ?? 0) + (archive.plays ?? 0),
      topArtists,
      topSongs,
      recent,
      skips,
      archive: { sessions: archive.sessions ?? 0, songs: archive.songs ?? 0 },
    };
  };

  /** 空的自身档案（来源未勾选时占位）。 */
  const emptyOwnDigest = () => ({ empty: true, trackedSongs: 0, totalPlays: 0, topArtists: [], topSongs: [], recent: [], skips: [] });

  /** 听歌数据源分派：按勾选的来源合并 digest。全不勾时返回空档案——
   *  generate 会按「档案为空」处理（若歌单勾了则纯歌单推荐）。 */
  const buildDigest = () => {
    const flags = dataFlags();
    let merged = flags.own ? buildOwnDigest() : emptyOwnDigest();
    if (flags.archive && archiveProfile?.status === 'linked') merged = mergeDigests(merged, archiveProfile);
    if (flags.stats && statsProfile?.status === 'linked') merged = mergeDigests(merged, statsProfile);
    return merged;
  };

  // ---------------------------------------------------------------- 账号歌单

  /* 「账号歌单」联动：用 Folium 1.7 的 platform.raw（实验接口，宿主白名单
   *  放行 user_playlist / playlist_track_all 的只读访问）拉账号歌单曲目，
   *  作为推荐依据的一部分。登录什么平台、有没有歌单都可能随时变化——每次
   *  生成前实时拉一次（内存缓存 5 分钟），拿不到就静默跳过。 */

  const PLAYLISTS_TTL_MS = 5 * 60 * 1000;
  const PLAYLISTS_MAX = 20;         // 最多看这么多张歌单
  const PLAYLIST_TRACKS_CAP = 100;  // 每张歌单最多取这么多首
  const PLAYLIST_SONGS_CAP = 120;   // 摘要里最多带这么多首（控制载荷）

  let playlistsCache = { at: 0, profile: null };
  let playlistsProfile = null;   // 最近一次歌单档案（generate 时刷新，页面只读展示）

  const rawPlatform = () => {
    try { return folium.experimental?.['platform.raw'] ?? null; } catch { return null; }
  };

  /** 以当前登录账号调网易云 raw 端点。`selfParam` 端点不带 uid（宿主补）。 */
  const rawNetease = async (endpoint, params = {}) => {
    const platform = rawPlatform();
    if (!platform) throw Object.assign(new Error('no platform.raw'), { code: 'unsupported' });
    const answer = await platform.request('netease', endpoint, params);
    return answer?.body;
  };

  /** 收集账号歌单曲目（聚合去重保序）。任何一步失败都降级为空。 */
  const collectPlaylistSongs = async () => {
    const platform = rawPlatform();
    if (!platform) return { status: 'unsupported', songs: [], playlistNames: [] };
    try {
      const body = await rawNetease('user_playlist', {});
      const playlists = (Array.isArray(body?.playlist) ? body.playlist : [])
        .filter((pl) => pl && (pl.userId === body?.account?.id || pl.creator?.userId === body?.account?.id))
        .slice(0, PLAYLISTS_MAX);
      // 宿主可能不回 account：退化为「凡是自己的 userId 与 creator 一致的」
      const own = playlists.length > 0 ? playlists : (Array.isArray(body?.playlist) ? body.playlist : []).slice(0, PLAYLISTS_MAX);
      if (own.length === 0) return { status: 'empty', songs: [], playlistNames: [] };

      const seen = new Set();
      const songs = [];
      const playlistNames = [];
      for (const pl of own) {
        const plId = String(pl.id ?? '');
        if (!plId) continue;
        playlistNames.push(String(pl.name ?? '').slice(0, 60));
        let trackBody = null;
        try {
          trackBody = await rawNetease('playlist_track_all', { id: plId, limit: String(PLAYLIST_TRACKS_CAP) });
        } catch { continue; }
        const tracks = Array.isArray(trackBody?.songs) ? trackBody.songs : [];
        for (const track of tracks) {
          const id = String(track?.id ?? '');
          const title = String(track?.name ?? '').trim();
          if (!id || !title) continue;
          const key = `netease\u0000${id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          songs.push({
            id,
            title: title.slice(0, 200),
            artist: (Array.isArray(track?.ar) ? track.ar.map((a) => a?.name).filter(Boolean).join(' / ') : '').slice(0, 200),
          });
          if (songs.length >= PLAYLIST_SONGS_CAP) break;
        }
        if (songs.length >= PLAYLIST_SONGS_CAP) break;
      }
      return { status: songs.length > 0 ? 'linked' : 'empty', songs, playlistNames: playlistNames.slice(0, 6) };
    } catch (error) {
      const code = String(error?.code ?? error?.message ?? '');
      log.warn?.('账号歌单拉取失败', error);
      return { status: code.includes('not-signed-in') || code.includes('auth') ? 'not-signed-in' : 'unavailable', songs: [], playlistNames: [] };
    }
  };

  const playlistsProfileOf = async () => {
    if (!dataFlags().playlists) return { status: 'disabled', songs: [], playlistNames: [] };
    if (playlistsCache.profile && Date.now() - playlistsCache.at < PLAYLISTS_TTL_MS) return playlistsCache.profile;
    const profile = await collectPlaylistSongs();
    playlistsCache = { at: Date.now(), profile };
    return profile;
  };
  // ---------------------------------------------------------------- 结果状态

  /** results 的行：{title, artist, reason, status, song, error, enqueued}
   *  status: pending | searching | found | missing | error */
  let results = [];
  let busy = false;
  let statusText = '';
  let resolvedThisSession = false;
  let clearArmedAt = 0;
  let keyKnown = null;          // null=还没查过；true/false=密钥是否已配置（缓存，避免每次重绘都发 IPC）

  /* AI 实时活动日志：main 在工具循环里推的事件，存环形缓冲，推荐页/播放器
   * 面板的日志栏渲染。最近 20 条持久化到 storage——Folia 重载后还能回看
   * 上一轮 AI 干了什么（排障时很有用）。 */
  const ACTIVITY_CAP = 40;
  const ACTIVITY_PERSIST_CAP = 20;
  const ACTIVITY_KEY = 'activity-log-v1';
  const activityLog = [];   // {text, at} 新的在前
  let activityLoaded = false;

  const refreshKeyStatus = async () => {
    keyKnown = await hasKey();
    render();
  };

  const loadResults = async () => {
    try {
      const raw = await folium.storage.get(RESULTS_KEY);
      if (Array.isArray(raw?.rows)) {
        results = raw.rows
          .filter((row) => row && typeof row === 'object' && row.title)
          .slice(0, 40)
          .map((row) => ({
            title: String(row.title).slice(0, 200),
            artist: String(row.artist ?? ''),
            reason: String(row.reason ?? ''),
            status: 'pending',
            song: null,
            error: '',
            enqueued: false,
            mismatch: false,
          }));
      }
    } catch { /* 没有上次的结果就算了 */ }
  };

  const saveResults = async () => {
    const rows = results.map((row) => ({ title: row.title, artist: row.artist, reason: row.reason }));
    try { await folium.storage.set(RESULTS_KEY, { v: 1, rows }); } catch { /* 配额之类的意外，不值得打扰用户 */ }
  };

  // ---------------------------------------------------------------- 搜索缓存与限速

  /* 音源（酷狗/网易云等）会对搜索频率限频，验证模式一轮就是十几次搜索。
   * 三层节流：
   *  ① 验证结论缓存（持久化）：「歌手X唱过歌Y吗」搜过一次就记住（含“找不到”
   *     的负缓存），AI 再提名同一候选时零搜索直接回答；
   *  ② 会话 DTO 缓存（内存 30 分钟）：同查询重复搜索直接复用带 ref 的结果；
   *  ③ 客户端限速：两次 omni 搜索强制最小间隔（可设置），遇限频错误全局
   *     冷却 45 秒。 */

  const SEARCH_VERDICT_KEY = 'search-verdict-v1';
  const SEARCH_VERDICT_CAP = 400;
  const SEARCH_VERDICT_TTL = 14 * 24 * 3600 * 1000;
  const LIVE_CACHE_TTL = 30 * 60 * 1000;
  const LIVE_CACHE_CAP = 60;
  const OMNI_COOLDOWN_MS = 45000;

  let verdict = { v: 1, verdicts: {} };
  const liveCache = new Map();        // pairKey -> { items, at }
  let lastOmniAt = 0;
  let omniCooldownUntil = 0;

  const loadVerdict = async () => {
    try {
      const raw = await folium.storage.get(SEARCH_VERDICT_KEY);
      if (raw && raw.v === 1 && raw.verdicts) verdict = raw;
    } catch (error) { log.warn?.('读取搜索缓存失败', error); }
  };

  const trimVerdict = () => {
    const entries = Object.entries(verdict.verdicts).sort(([, x], [, y]) => (y.at || 0) - (x.at || 0));
    verdict.verdicts = Object.fromEntries(entries.slice(0, SEARCH_VERDICT_CAP));
  };

  const saveVerdictNow = async () => {
    trimVerdict();
    try { await folium.storage.set(SEARCH_VERDICT_KEY, verdict); } catch (error) { log.warn?.('搜索缓存没写进去', error); }
  };

  let verdictTimer = null;
  const scheduleVerdictSave = () => {
    if (verdictTimer !== null) return;
    verdictTimer = setTimeout(() => { verdictTimer = null; void saveVerdictNow(); }, 1500);
  };

  const normPairKey = (title, artist) => `${cleanName(title)}|${cleanName(artist)}`;

  /** null=没搜过；true=确认存在（matched=实际匹配到的歌手）；false=确认找不到。 */
  const getVerdict = (key) => {
    const entry = verdict.verdicts[key];
    if (!entry) return null;
    if (Date.now() - (entry.at || 0) > SEARCH_VERDICT_TTL) return null;
    if (entry.ok === 1) return { ok: true, matched: entry.matched ?? '' };
    return { ok: false };
  };

  const setVerdict = (key, ok, matched) => {
    verdict.verdicts[key] = { ok: ok ? 1 : 0, matched: String(matched ?? '').slice(0, 120), at: Date.now() };
    scheduleVerdictSave();
  };

  const liveGet = (key) => {
    const e = liveCache.get(key);
    if (!e) return null;
    if (Date.now() - e.at > LIVE_CACHE_TTL) { liveCache.delete(key); return null; }
    return e.items;
  };

  const liveSet = (key, items) => {
    liveCache.set(key, { items, at: Date.now() });
    if (liveCache.size > LIVE_CACHE_CAP) {
      const oldest = [...liveCache.entries()].sort(([, x], [, y]) => x.at - y.at)[0];
      if (oldest) liveCache.delete(oldest[0]);
    }
  };

  /** 带最小间隔与限频冷却的 omni 搜索。 */
  const pacedOmniSearch = async (query, limit) => {
    const gap = Math.max(0, Number(readSettings().searchGapMs) || 0);
    const wait = Math.max(lastOmniAt + gap - Date.now(), omniCooldownUntil - Date.now(), 0);
    if (wait > 0) await sleep(wait);
    if (disposed) throw Object.assign(new Error('disposed'), { code: 'aborted' });
    lastOmniAt = Date.now();
    try {
      const answer = await folium.omni.searchSongs(query, { limit });
      return Array.isArray(answer?.items) ? answer.items : [];
    } catch (error) {
      const code = String(error?.code ?? '');
      if (code === 'rate-limited' || /429|rate/i.test(String(error?.message ?? ''))) {
        omniCooldownUntil = Date.now() + OMNI_COOLDOWN_MS;
        activityLog.unshift({ text: tr('音源限频，搜索暂停 45 秒…', 'Provider rate limit; pausing searches for 45s'), at: Date.now() });
        if (activityLog.length > ACTIVITY_CAP) activityLog.length = ACTIVITY_CAP;
        render();
      }
      throw error;
    }
  };

  // ---------------------------------------------------------------- 匹配

  const cleanName = (value) => String(value ?? '')
    .toLowerCase()
    .replace(/[(（\[【{].*?[)）\]】}]/g, ' ')
    .replace(/\b(feat\.?|ft\.?|featuring)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();

  const bigramsOf = (text) => {
    const grams = new Map();
    for (let index = 0; index < text.length - 1; index += 1) {
      const gram = text.slice(index, index + 2);
      grams.set(gram, (grams.get(gram) ?? 0) + 1);
    }
    return grams;
  };

  const diceOf = (x, y) => {
    if (!x || !y) return 0;
    if (x === y) return 1;
    const a = bigramsOf(x);
    const b = bigramsOf(y);
    let overlap = 0;
    for (const [gram, count] of a) {
      const other = b.get(gram);
      if (other) overlap += Math.min(count, other);
    }
    const total = (x.length - 1) + (y.length - 1);
    return total > 0 ? (2 * overlap) / total : 0;
  };

  const titleScoreOf = (expect, got) => {
    const x = cleanName(expect);
    const y = cleanName(got);
    if (!x || !y) return 0;
    if (x === y) return 100;
    // 单字歌名（如「晴」）没有 bigram 可比，靠包含关系判定：候选名包含它
    // 或它包含候选名（如「晴」→「晴天」）都算强匹配。
    if (x.length === 1 || y.length === 1) {
      if (y.startsWith(x) || x.startsWith(y)) return 92;
      return 0;
    }
    if (x.length >= 2 && y.length >= 2 && (y.includes(x) || x.includes(y))) return 76;
    return Math.round(diceOf(x, y) * 65);
  };

  const artistScoreOf = (expect, got) => {
    const expected = splitArtists(expect).map(cleanName).filter(Boolean);
    const gots = splitArtists(got).map(cleanName).filter(Boolean);
    if (expected.length === 0 || gots.length === 0) return 0;
    let best = 0;
    for (const x of expected) {
      for (const y of gots) {
        if (x === y) return 30;
        if (x.length >= 2 && y.length >= 2 && (y.includes(x) || x.includes(y))) best = Math.max(best, 20);
        else if (diceOf(x, y) >= 0.8) best = Math.max(best, 16);
      }
    }
    return best;
  };

  /** 有的模型把「歌手 - 歌名」塞进 title：歌手为空时先拆一下。 */
  const splitDashTitle = (row) => {
    if (row.artist) return;
    const match = /^(.{1,60})\s+[-—–]\s+(.{1,80})$/.exec(row.title);
    if (match) {
      row.artist = match[1].trim();
      row.title = match[2].trim();
    }
  };

  const pickBest = (items, title, artist) => {
    let best = null;
    let bestScore = 0;
    for (const item of items) {
      if (!item?.ref) continue;
      const tScore = titleScoreOf(title, item.title ?? '');
      const aScore = artistScoreOf(artist, item.artist ?? '');
      /* 同名多版本时叠加歌手熟悉度：都满足可接受线的前提下，你更常听的
       * 版本胜出。权重 3/次，既能在两个可接受候选间翻盘，又不会让「歌手
       * 完全不符」的行靠熟悉度混进来（可接受线先卡住）。 */
      const fam = familiarityOf(item.artist ?? '');
      const score = tScore + aScore + Math.min(fam * 3, 45);
      const acceptable = tScore >= 70 || (tScore >= 40 && aScore >= 20) || (tScore >= 30 && aScore >= 30);
      /* 「版本纠偏」通道：AI 没指名你常听的歌手（或写错了）时，候选若是
       * 你明显常听的歌手（熟悉度 ≥ 5 次播放），也允许入选——用户说过要
       * 听谁的版本，比 AI 的原始点名更重要。标题必须高分，防止歌不对。 */
      const familiarEnough = tScore >= 70 && fam >= 5;
      if ((acceptable || familiarEnough) && score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
    return best;
  };

  /** 简单的并发池，避免把 omni 的并发闸门顶满。 */
  const createPool = (size) => {
    let active = 0;
    const queue = [];
    const pump = () => {
      while (active < size && queue.length > 0) {
        const task = queue.shift();
        active += 1;
        void Promise.resolve()
          .then(task)
          .catch(() => {})
          .finally(() => {
            active -= 1;
            pump();
          });
      }
    };
    return {
      run(task) {
        return new Promise((resolve) => {
          queue.push(() => Promise.resolve(task()).then(resolve, resolve));
          pump();
        });
      },
    };
  };

  const searchOne = async (row) => {
    row.status = 'searching';
    row.error = '';
    row.mismatch = false;
    render();
    const pairKey = normPairKey(row.title, row.artist);
    const verdictNow = getVerdict(pairKey);
    if (verdictNow && verdictNow.ok === false) {
      // 负缓存：之前已确认「该歌手版本找不到」，不再浪费搜索次数。
      row.status = 'missing';
      row.error = tr('（缓存）之前已确认找不到', '(cached) not found earlier');
      render();
      return;
    }
    let items = liveGet(pairKey);
    if (!items) {
      try {
        items = await pacedOmniSearch(`${row.title} ${row.artist}`.trim(), SEARCH_LIMIT);
        liveSet(pairKey, items);
      } catch (error) {
        row.status = 'error';
        row.error = explainOmniError(error);
        row.mismatch = false;
        render();
        return;
      }
    }
    const best = pickBest(items, row.title, row.artist);
    setVerdict(pairKey, Boolean(best), best?.artist ?? '');
    if (best) {
      row.status = 'found';
      row.song = best;
      /* 歌手完全对不上：热门歌的翻唱版本被搜到了、但指定歌手的版本不在
       * 结果里。照旧可播放，但标记出来——展示真实匹配到的歌，且自动入队
       * 跳过它，不让封面版悄悄混进队列。 */
      row.mismatch = Boolean(row.artist) && artistScoreOf(row.artist, best.artist ?? '') === 0;
    } else {
      row.status = 'missing';
      row.error = '';
    }
    render();
  };

  /** 每轮解析一个代币：旧一轮还没跑完的任务在新一轮开始后自动让位，不会把
   *  旧结果写进新批次。`allowAutoEnqueue` 只给「用户主动发起」的调用：
   *  打开页面时自动补搜上一批结果，不应悄悄把旧歌塞进队列。 */
  let resolveRun = 0;

  const resolveAll = async ({ allowAutoEnqueue = false } = {}) => {
    if (disposed) return;
    const run = ++resolveRun;
    resolvedThisSession = true;
    const pending = results.filter((row) => row.status === 'pending' || row.status === 'missing' || row.status === 'error');
    if (pending.length === 0) return;

    const availability = (() => {
      try {
        const providers = folium.omni.listProviders() ?? [];
        return providers.some((p) => p?.supports?.search);
      } catch {
        return false;
      }
    })();
    if (!availability) {
      for (const row of pending) { row.status = 'error'; row.error = tr('音源不可用', 'no search source'); }
      statusText = tr('没有可用的在线音源，推荐先保留为文字清单', 'No online source available; keeping the list as text');
      render();
      toast(say.noSource, 'error');
      return;
    }

    const cfg = readSettings();
    const wantEnqueue = allowAutoEnqueue && cfg.autoEnqueue;
    let newlyEnqueued = 0;
    // 队列空着时，第一首匹配到的歌直接开播，其余追加（播过的那首不再重复入队）。
    let playStarted = false;
    const enqueueRow = async (row) => {
      if (row.enqueued || !row.song) return;
      try {
        if (!playStarted) {
          const state = playback.getState();
          if (!state?.song) {
            const ok = await playback.playSong(row.song);
            if (ok === true) {
              playStarted = true;
              row.enqueued = true;
              render();
              return;
            }
          }
        }
        const ok = await playback.enqueue(row.song);
        row.enqueued = ok === true;
        if (ok === true) newlyEnqueued += 1;
        else row.error = tr('加入队列失败', 'enqueue failed');
      } catch (error) {
        row.error = explainOmniError(error);
      }
      render();
    };

    const pool = createPool(RESOLVE_POOL);
    await Promise.all(pending.map((row) => pool.run(async () => {
      if (disposed || run !== resolveRun) return;
      await searchOne(row);
      if (disposed || run !== resolveRun) return;
      // 自动入队只收「歌手也对得上」的匹配：版本不同(翻唱/合集署名差异)的
      // 行留给用户手动决定，避免封面版悄悄混进队列。
      if (wantEnqueue && row.status === 'found' && !row.mismatch) await enqueueRow(row);
    })));

    if (disposed || run !== resolveRun) return;
    if (wantEnqueue && newlyEnqueued > 0) toast(say.enqueued(newlyEnqueued), 'success');
  };

  // ---------------------------------------------------------------- 生成

  const sanitizeSongs = (songs, want) => {
    const rows = [];
    for (const song of songs) {
      if (!song || typeof song.title !== 'string' || !song.title.trim()) continue;
      const row = {
        title: song.title.trim().slice(0, 200),
        artist: typeof song.artist === 'string' ? song.artist.trim().slice(0, 200) : '',
        reason: typeof song.reason === 'string' ? song.reason.trim().slice(0, 200) : '',
        status: 'pending',
        song: null,
        error: '',
        enqueued: false,
        mismatch: false,
      };
      splitDashTitle(row);
      rows.push(row);
      if (rows.length >= want) break;
    }
    return rows;
  };

  /** 生成一批推荐。append=true 时新行追加在现有列表后面（电台补充用），
   *  并把新行数组返回给调用方，由它自己 await 解析完成后再处理；普通模式
   *  返回新行数量，解析在后台自动进行。 */
  const generate = async ({ announce = false, append = false, want: wantOverride } = {}) => {
    if (busy) return append ? [] : 0;
    const cfg = readSettings();
    if (!cfg.apiUrl) { toast(say.needUrl, 'error'); return append ? [] : 0; }
    if (!(await hasKey())) { toast(say.needKey, 'error'); return append ? [] : 0; }

    busy = true;
    statusText = say.generating;
    render();
    try {
      // 生成前先刷新联动数据：听歌档案随时在追加；账号歌单 5 分钟缓存。
      const flags = dataFlags();
      const listeningOff = !flags.own && !flags.archive && !flags.stats;
      await refreshArchive();
      await refreshStats();
      markFamiliarityDirty();
      playlistsProfile = flags.playlists ? await playlistsProfileOf() : null;
      markFamiliarityDirty();
      const digest = listeningOff ? emptyOwnDigest() : buildDigest();
      if (playlistsProfile?.status === 'linked' && Array.isArray(playlistsProfile.songs)) {
        playlistSongsCache = playlistsProfile.songs;
        digest.playlistSongs = playlistsProfile.songs;
        digest.playlistNames = playlistsProfile.playlistNames ?? [];
        digest.playlists = { count: playlistsProfile.playlistNames?.length ?? 0, songs: playlistsProfile.songs.length };
      }
      // 「不感兴趣」作为显式排除项随摘要下发；计数让 AI 知道这是多强的信号。
      const dislikedList = [
        ...Object.entries(dislike.artists).map(([name, e]) => ({ name, count: e.count })),
        ...Object.entries(dislike.songs).map(([key, e]) => {
          const [t, a] = key.split('\u0000');
          return { title: t, artist: a, count: e.count };
        }),
      ];
      const want = Number.isFinite(wantOverride) ? Math.max(1, Math.round(wantOverride)) : (Number.isFinite(cfg.recommendCount) ? Math.max(1, cfg.recommendCount) : 8);
      const answer = await folium.rpc.call('recommend', {
        config: {
          apiUrl: cfg.apiUrl,
          model: cfg.model,
          temperature: cfg.temperature,
          want,
          userNote: cfg.userNote,
          useToolCalls: cfg.useToolCalls === true,
          maxRounds: Number.isFinite(cfg.maxRounds) ? cfg.maxRounds : 8,
        },
        digest,
        dislikes: dislikedList,
        playlistSongs: playlistsProfile?.status === 'linked' ? playlistsProfile.songs : [],
        playlistNames: playlistsProfile?.status === 'linked' ? (playlistsProfile.playlistNames ?? []) : [],
      });
      const songs = Array.isArray(answer?.songs) ? answer.songs : [];
      let rows = sanitizeSongs(songs, want);
      if (rows.length === 0) throw new Error(say.noSongs);
      // 结果层保险：命中「不感兴趣」的行直接标记（AI 无视排除项时不展示）。
      rows = rows.map((row) => (isDisliked(row.title, row.artist) ? { ...row, status: 'error', error: tr('命中「不感兴趣」，已排除', 'marked not-interested, excluded') } : row));
      const usable = rows.filter((row) => row.status !== 'error');
      if (usable.length === 0) throw new Error(tr('这批推荐全命中「不感兴趣」，已全部排除；请再生成一次', 'Every pick hit a dislike and was excluded; generate again'));
      if (append) {
        // 追加模式：电台在列表尾部续写，页面上能看到推荐不断累积。
        // 去重只剔除「本批内部」和「可见列表尾部已有的」；但若全被剔光
        // （列表里堆满旧行时会发生），宁可放行重复也不能让电台拿不到歌。
        const known = new Set(results.slice(-want).map((row) => `${row.title}\u0000${row.artist}`));
        const fresh = rows.filter((row) => !known.has(`${row.title}\u0000${row.artist}`));
        const effective = fresh.length > 0 ? fresh : rows;
        results = [...results, ...effective].slice(-RESULTS_CAP);
        statusText = say.generated(effective.length);
        await saveResults();
        render();
        return effective;
      }
      results = rows;
      resolvedThisSession = false;
      statusText = say.generated(rows.length);
      await saveResults();
      render();
      if (announce) toast(`AI 推荐了 ${rows.length} 首歌`, 'success');
      void resolveAll({ allowAutoEnqueue: true });
      return rows.length;
    } catch (error) {
      statusText = `${say.generateFailed}：${String(error?.message ?? error).slice(0, 160)}`;
      pushLog(statusText, Date.now());
      saveActivitySoon();
      render();
      if (announce) toast(statusText, 'error');
      return append ? [] : 0;
    } finally {
      busy = false;
      void refreshKeyStatus();
      render();
    }
  };

  const clearHistory = async () => {
    history = { v: 1, songs: {}, recent: [] };
    markFamiliarityDirty();
    try {
      await folium.storage.delete(HISTORY_KEY);
      toast(say.cleared, 'success');
    } catch (error) {
      log.warn?.('清除听歌历史失败', error);
    }
    render();
  };

  // ---------------------------------------------------------------- 推荐电台

  /* 「推荐电台」：接管队列的 AI 连播会话（与「心动模式」同款队列语义）。
   *  开启：快照原歌单 → replaceQueue 换成 [当前歌, ...推荐] → 立刻连播；
   *  补充：跑道不足时生成下一批，enqueue 追加进队尾（不整表替换）；
   *  关闭/崩溃/停用：恢复开启前的原歌单（内存 DTO 或快照 + omni.resolveSongs）。
   *  权限：playback.queue（replaceQueue）+ playback.control（playSong/enqueue）。 */

  const radioKeyOf = (song) => `${String(song?.source ?? '')}\u0000${String(song?.id ?? '')}`;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** 读完整条队列（分页，版本一致才算数）。非 queue 上下文返回 null。 */
  const readQueue = () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let head;
      try { head = playback.getQueue({ offset: 0, limit: 500 }); } catch { return null; }
      if (!head || head.kind !== 'queue') return null;
      const items = [...(Array.isArray(head.items) ? head.items : [])];
      const version = head.version;
      let broke = false;
      while (items.length < (Number(head.length) || 0)) {
        let page;
        try { page = playback.getQueue({ offset: items.length, limit: 500 }); } catch { return null; }
        if (!page || page.version !== version || !Array.isArray(page.items) || page.items.length === 0) { broke = true; break; }
        items.push(...page.items);
      }
      if (!broke) {
        return {
          songs: items.map((item) => item?.song).filter(Boolean),
          length: Number(head.length) || items.length,
          currentIndex: Number.isFinite(head.currentIndex) ? head.currentIndex : -1,
          version,
        };
      }
    }
    return null;
  };

  /** 队列 key 集合视图（去重用）。 */
  const readQueueKeys = () => {
    const head = readQueue();
    if (!head) return null;
    return { seen: new Set(head.songs.map(radioKeyOf)), length: head.length, currentIndex: head.currentIndex };
  };

  /* replaceQueue 有每秒一次的限流和 expectedVersion 校验，这里统一接住：
   * `stale-version` 交回调用方重读，`rate-limited` 等一会儿再试。 */
  let lastReplaceAt = 0;
  const replaceQueueSafe = async (songs, version) => {
    const gap = Date.now() - lastReplaceAt;
    if (gap < 1100) await sleep(1100 - gap);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let result;
      try {
        result = await playback.replaceQueue(songs, { expectedVersion: version });
      } catch (error) {
        return { status: 'refused', reason: String(error?.message ?? error).slice(0, 80) };
      }
      lastReplaceAt = Date.now();
      if (result?.status === 'replaced') return result;
      if (result?.reason === 'rate-limited') {
        await sleep(Math.max(1100, Number(result?.retryAfterMs) || 1100));
        continue;
      }
      return result;
    }
    return { status: 'refused', reason: 'rate-limited' };
  };

  /** 按 key 去重保序；只收带宿主 ref 的歌曲 DTO。 */
  const uniqueSongs = (songs) => {
    const seen = new Set();
    const out = [];
    for (const song of songs) {
      if (!song?.ref) continue;
      const key = radioKeyOf(song);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(song);
    }
    return out;
  };

  /** 把数组旋转到 anchor 开头；anchor 不在里面就原样返回。 */
  const rotateFrom = (songs, anchor) => {
    if (!anchor) return [...songs];
    const key = radioKeyOf(anchor);
    const index = songs.findIndex((song) => radioKeyOf(song) === key);
    if (index === -1) return [...songs];
    return [...songs.slice(index), ...songs.slice(0, index)];
  };

  /** 快照：电台被崩溃/关机打断时，下次启动恢复原歌单用。 */
  const RADIO_SNAPSHOT_KEY = 'radio-snapshot-v1';
  const pairOf = (song) => [String(song?.source ?? ''), String(song?.id ?? '')];
  const persistRadioSnapshot = async (s) => {
    try {
      await folium.storage.set(RADIO_SNAPSHOT_KEY, {
        v: 1,
        anchor: s.anchorSong ? pairOf(s.anchorSong) : null,
        songs: s.snapshotPairs,
        owned: [...s.sessionKeys].map((key) => key.split('\u0000')),
        savedAt: Date.now(),
      });
    } catch (error) { log.warn?.('电台快照没写进去', error); }
  };
  const clearRadioSnapshot = () => { void folium.storage.delete(RADIO_SNAPSHOT_KEY).catch(() => {}); };

  /** 一批可移植身份 → 歌曲 DTO（认不出的丢掉）。 */
  const resolvePairs = async (pairs) => {
    const keys = (Array.isArray(pairs) ? pairs : [])
      .filter((pair) => Array.isArray(pair) && pair[0] && pair[1])
      .map((pair) => ({ source: pair[0], id: pair[1] }));
    const songs = [];
    for (let at = 0; at < keys.length; at += 50) {
      try {
        const answers = await folium.omni.resolveSongs(keys.slice(at, at + 50));
        for (const answer of answers ?? []) {
          if (answer?.status === 'found' && answer.song) songs.push(answer.song);
        }
      } catch { /* 一页失败不影响其余 */ }
    }
    return songs;
  };

  let radio = null; // null=关闭；{phase, busy, cooldownUntil, sessionKeys, originalSongs, snapshotPairs, anchorSong, unsubscribe}
  const radioListeners = new Set();
  const notifyRadio = () => {
    for (const listener of [...radioListeners]) {
      try { listener(); } catch { /* 面板已经被移除 */ }
    }
  };

  /** 关闭会话。restore=true 时尽力把原歌单换回来（崩溃恢复路径也走这里）。 */
  const endRadioSession = (s, restore) => {
    if (radio !== s) return;
    radio = null;
    try { s.unsubscribe?.(); } catch { /* 已经没了 */ }
    s.unsubscribe = null;
    notifyRadio();
    render();   // 状态变了就让页面回到「未开启」的样子（此前只刷进度条，页面按钮停在旧文案）
    if (!restore) { clearRadioSnapshot(); return; }
    void (async () => {
      const current = playback.getState()?.song ?? null;
      let original = Array.isArray(s.originalSongs) && s.originalSongs.length > 0 ? s.originalSongs : null;
      if (!original) original = await resolvePairs(s.snapshotPairs);
      clearRadioSnapshot();
      if (!original || original.length === 0) {
        toast(tr('电台已关闭：开启前没有原歌单可恢复', 'Radio off: no previous queue to restore'), 'info');
        return;
      }
      const head = readQueue();
      /* 恢复队列只收原歌单里的歌：当前正在放的多半是电台推荐（不属于原歌单），
       * 不该把它塞回恢复结果里。仅当原歌单本身还在队列里时按 anchor 旋转。 */
      const originalKeys = new Set(original.map(radioKeyOf));
      const anchor = (s.anchorSong && originalKeys.has(radioKeyOf(s.anchorSong))) ? s.anchorSong
        : (current && originalKeys.has(radioKeyOf(current))) ? current
          : null;
      const next = rotateFrom(original, anchor);
      const result = head ? await replaceQueueSafe(next, head.version) : null;
      if (result?.status === 'replaced') {
        toast(tr('推荐电台已关闭，原歌单已恢复', 'Radio off; your previous queue is restored'), 'success');
      } else {
        toast(tr('推荐电台已关闭；原歌单没能自动恢复，请手动换回', 'Radio off; auto-restore failed, switch back manually'), 'error');
      }
    })().catch((error) => {
      log.warn?.('恢复原歌单失败', error);
      clearRadioSnapshot();
    });
  };

  const stopRadio = (message) => {
    if (!radio) return;
    const s = radio;
    endRadioSession(s, true);
    toast(message ?? tr('推荐电台已关闭，正在恢复你原来的歌单…', 'Radio off; restoring your previous queue…'), 'info');
  };

  /** 收集可见列表里「可进电台」的行：匹配成功即可（mismatch 行也有警示，
   *  用户反馈电台追加太少后放宽——不感兴趣的由排除清单/行级按钮负责）。 */
  const playableRowsOf = () => results.filter((row) => row.status === 'found' && row.song);

  /** 开启电台：快照原歌单，接管队列只播推荐，然后由守护 tick 持续补充。 */
  const startRadio = async () => {
    if (radio) { stopRadio(); return; }
    if (busy) { toast(tr('正在生成推荐，稍候再开电台', 'Still generating; try again in a moment'), 'info'); return; }
    const head = readQueue();
    if (!head) {
      toast(tr('当前播放上下文不支持推荐电台', 'Radio is not available in this playback context'), 'error');
      return;
    }
    const current = playback.getState()?.song ?? null;
    radio = {
      phase: 'preparing',
      busy: true,
      cooldownUntil: 0,
      sessionKeys: new Set(),
      originalSongs: head.songs,
      snapshotPairs: head.songs.map(pairOf),
      anchorSong: current,
      unsubscribe: null,
    };
    notifyRadio();
    render();
    try {
      // 优先复用当前列表里可播放的推荐（刚生成过就不再烧 token）；列表为空
      // 或没有可播的行时，才现场生成一批全新推荐（追加到页面列表尾部）。
      let freshRows = null;
      let playable = playableRowsOf();
      if (results.some((row) => row.status === 'pending')) {
        await resolveAll({ allowAutoEnqueue: false });
        if (!radio || disposed) return;
        playable = playableRowsOf();
      }
      if (playable.length === 0) {
        freshRows = await generate({ announce: false, append: true });
        if (!radio || disposed) return;
        if (!Array.isArray(freshRows) || freshRows.length === 0) {
          endRadioSession(radio, false);
          toast(tr('没拿到推荐：请检查 AI 接口设置后再开电台', 'No recommendations available; check the AI settings'), 'error');
          return;
        }
        await resolveAll({ allowAutoEnqueue: false });
        if (!radio || disposed) return;
        playable = playableRowsOf().filter((row) => freshRows.includes(row));
      }
      if (playable.length === 0) {
        endRadioSession(radio, false);
        toast(tr('音源里没匹配到可播放的推荐，电台没有开启', 'No playable matches among the picks; radio not started'), 'error');
        return;
      }
      // 接管队列：整表替换为纯推荐列表——当前正在放的歌也一并剔除，
      // 让「电台模式」一眼可辨；原歌单已在快照里，关闭时恢复。
      const recs = uniqueSongs(playable.map((row) => row.song));
      const next = recs.length > 0 ? recs : uniqueSongs((freshRows ?? []).map((row) => row.song).filter((song) => song?.ref));
      const result = await replaceQueueSafe(next, head.version);
      if (!radio || disposed) return; // 替换期间被关闭：stopRadio 的恢复流程已接管
      if (result?.status !== 'replaced') {
        endRadioSession(radio, false);
        toast(tr(
          `队列替换被拒绝（${result?.reason ?? 'unknown'}），电台没有开启，原歌单未受影响`,
          `Queue replace refused (${result?.reason ?? 'unknown'}); radio not started, your queue is untouched`,
        ), 'error');
        return;
      }
      radio.phase = 'active';
      for (const song of next) radio.sessionKeys.add(radioKeyOf(song));
      // replaceQueue 整表替换=全部入队：行状态与真实队列对齐（文案/去重用）
      for (const row of playable) row.enqueued = true;
      await persistRadioSnapshot(radio);
      // 别人（用户、别的模组、宿主）动了队列：电台的歌还在就继续，否则退出且不恢复
      radio.unsubscribe = folium.events.on('playback.queueChanged', (change) => {
        const s = radio;
        if (!s || radio !== s) return;
        if (change?.byThisMod) { radioTick(); return; }
        const now = readQueueKeys();
        const stillOurs = now ? [...s.sessionKeys].some((key) => now.seen.has(key)) : false;
        if (!stillOurs) {
          endRadioSession(s, false);
          toast(tr('队列被接管，推荐电台已退出（不改动当前队列）', 'Queue taken over; radio exited without touching it'), 'info');
          return;
        }
        radioTick();
      });
      // 立刻开播推荐的第一首（无论之前有没有歌在放——旧歌已被剔除）。
      if (next[0]) {
        try { await playback.playSong(next[0]); } catch { /* 放不了就等用户手动 */ }
      }
      toast(tr(
        `推荐电台已开启：正在连播 ${next.length} 首推荐（当前歌已让位）；队列快放完时自动续新；关闭电台会恢复原歌单`,
        `Radio on: playing ${next.length} picks; more are queued before the list runs out; your queue is restored on exit`,
      ), 'success');
    } catch (error) {
      endRadioSession(radio, false);
      log.warn?.('推荐电台开启失败', error);
      toast(`${tr('电台没能开启', 'Radio failed to start')}：${String(error?.message ?? error).slice(0, 120)}`, 'error');
    } finally {
      if (radio) radio.busy = false;
      notifyRadio();
      render();
    }
  };

  /** 守护补充：跑道不足就生成下一批、解析、追加进队列（enqueue，不整表替换）。 */
  const radioTopUp = async () => {
    if (!radio || disposed || radio.busy) return;
    if (Date.now() < radio.cooldownUntil) return;
    radio.busy = true;
    notifyRadio();
    try {
      const cfg = readSettings();
      const queueInfo = readQueueKeys();
      if (!queueInfo) { endRadioSession(radio, false); return; }
      const runway = queueInfo.length - 1 - queueInfo.currentIndex;
      if (runway >= RADIO_RUNWAY_MIN) return;

      // 电台补批要「多」：候选量取 max(设置值, 12)，一次拉够
      const want = Math.max(12, Number.isFinite(cfg.recommendCount) ? cfg.recommendCount : 8);
      const freshRows = await generate({ announce: false, append: true, want });
      if (!radio || disposed) return;
      if (!Array.isArray(freshRows) || freshRows.length === 0) {
        radio.cooldownUntil = Date.now() + RADIO_COOLDOWN_MS;
        return;
      }
      await resolveAll({ allowAutoEnqueue: false });
      if (!radio || disposed) return;

      let added = 0;
      let firstAdded = null;
      // 入队只拦三类：不在音源(非found)、命中「不感兴趣」、队列/本轮已收过。
      // mismatch（AI 点的歌手音源里没有，匹配到别的版本）在电台里照常入队——
      // 用户反馈电台追加太少，宁可多给（行上有警示标注，不喜欢可点行级排除）。
      for (const row of freshRows) {
        if (row.status !== 'found' || !row.song) continue;
        if (isDisliked(row.title, row.artist)) continue;
        const key = radioKeyOf(row.song);
        if (queueInfo.seen.has(key) || radio.sessionKeys.has(key)) continue;
        try {
          if (await playback.enqueue(row.song) === true) {
            radio.sessionKeys.add(key);
            queueInfo.seen.add(key);
            row.enqueued = true;
            added += 1;
            if (!firstAdded) firstAdded = row.song;
          }
        } catch { /* 单首失败不影响整体 */ }
      }
      if (added === 0) {
        radio.cooldownUntil = Date.now() + RADIO_COOLDOWN_MS;
        return;
      }
      // 队列放空、播放已经停了：把新补充的第一首直接开播。
      const state = playback.getState();
      if (!state?.song && firstAdded) {
        try { await playback.playSong(firstAdded); } catch { /* 放不了就等用户手动 */ }
      }
      toast(tr(`推荐电台：已补充 ${added} 首新推荐进队列`, `Radio: ${added} new recommendations queued`), 'info');
    } catch (error) {
      radio.cooldownUntil = Date.now() + RADIO_COOLDOWN_MS;
      log.warn?.('推荐电台补充失败', error);
    } finally {
      if (radio) radio.busy = false;
      notifyRadio();
    }
  };

  /* 可播性兜底：宿主播不了某歌（需要会员/试听/下架等）时会发
   * playback.failed。电台运行中收到失败 → 立刻触发跑道补偿（宿主的
   * 「无法播放时自动跳过」设置负责跳歌，本模组负责马上补新推荐进队），
   * 并把这首歌记入排除清单——音源里播不了的就不再推荐。 */
  let failedStreak = 0;
  let lastFailedKey = '';
  const onPlaybackFailed = (payload) => {
    try {
      const dto = playback.getState()?.song;
      if (!dto?.title) return;
      const key = `${String(dto.title)} ${String(dto.artist)}`;
      if (key === lastFailedKey) return;
      failedStreak += 1;
      lastFailedKey = key;
      // 只排除「我们自己推荐过的歌」：用户手动放的本地歌/需要登录的歌播不了，
      // 不是歌手的问题，不该记入排除清单。
      const isOurPick = results.some((row) =>
        row.song && String(row.song.title) === String(dto.title) && String(row.song.artist) === String(dto.artist));
      if (isOurPick) {
        recordDislike(dto.title, dto.artist);
        void saveDislikeNow();
        const row = results.find((r) => r.song && String(r.song.title) === String(dto.title) && String(r.song.artist) === String(dto.artist));
        if (row) { row.status = 'error'; row.error = tr('音源里无法播放，已记入排除', 'unplayable in source, excluded'); }
      }
      if (radio) {
        toast(tr('这首在音源里播不了，正在补充新推荐…', 'Unplayable here — refilling…'), 'info');
        void radioTopUp();
      } else if (isOurPick && failedStreak >= 2) {
        toast(tr('连续几首推荐都播不了：已记入排除清单，下次推荐会避开', 'Several unplayable picks noted; future picks will avoid them'), 'info');
      }
      render();
    } catch (error) { log.warn?.('处理播放失败事件失败', error); }
  };

  const radioTick = () => {
    if (!radio || disposed) return;
    if (radio.busy || Date.now() < radio.cooldownUntil) return;
    // 跑道检查放在 topUp 里做；这里只是低频唤起。
    void radioTopUp();
  };

  const toggleRadio = () => {
    if (radio) stopRadio();
    else void startRadio();
  };

  /** 上一次电台没正常关闭（崩溃/关机）：开机后把原歌单换回去。 */
  const recoverRadioInterrupted = async () => {
    let record = null;
    try { record = await folium.storage.get(RADIO_SNAPSHOT_KEY); } catch { return; }
    if (!record || record.v !== 1 || !Array.isArray(record.songs) || record.songs.length === 0) return;
    if (radio) return; // 用户已经自己开了一个
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !disposed && !radio) {
      const head = readQueue();
      if (head && head.songs.length > 0) {
        const owned = new Set((Array.isArray(record.owned) ? record.owned : []).map((p) => `${p?.[0] ?? ''}\u0000${p?.[1] ?? ''}`));
        const stillOurs = head.songs.some((song) => owned.has(radioKeyOf(song)));
        clearRadioSnapshot();
        if (stillOurs) {
          const current = playback.getState()?.song ?? null;
          const anchor = Array.isArray(record.anchor) ? { source: record.anchor[0], id: record.anchor[1] } : null;
          const original = await resolvePairs(record.songs);
          if (original.length > 0) {
            const ordered = rotateFrom(original, anchor ?? current);
            const next = uniqueSongs([...(current ? [current] : []), ...ordered]);
            const result = await replaceQueueSafe(next, head.version);
            if (result?.status === 'replaced') {
              toast(tr('已恢复上次的歌单（电台上次没有正常关闭）', 'Previous queue restored (the radio was interrupted last time)'), 'success');
            }
          }
        }
        return;
      }
      await sleep(600);
    }
  };

  // ---------------------------------------------------------------- 首页标签页

  const uiListeners = new Set();
  const render = () => {
    for (const listener of [...uiListeners]) {
      try { listener(); } catch { /* 面板已经被移除 */ }
    }
  };

  const icon = async (name, size = 14) => {
    try {
      return await folium.ui.icon(name, { size });
    } catch {
      return null;
    }
  };

  const css = {
    root: 'display:flex;flex-direction:column;gap:18px;padding:24px 28px;max-width:880px;margin:0 auto;font-family:var(--folium-font,inherit);color:var(--folium-primary,#fafafa);font-size:13px;line-height:1.6;',
    heading: 'font-size:17px;font-weight:700;letter-spacing:0.2px;',
    dim: 'opacity:0.62;',
    dimmer: 'opacity:0.45;font-size:12px;',
    card: 'border:1px solid var(--folium-secondary,#a1a1aa);border-radius:14px;padding:14px 16px;display:flex;flex-direction:column;gap:10px;background:rgba(127,127,127,0.06);',
    primaryBtn: 'all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:8px;padding:8px 18px;border-radius:999px;border:1px solid var(--folium-accent,#fafafa);color:var(--folium-primary,#fafafa);font-size:13px;font-weight:600;transition:opacity .15s ease;',
    ghostBtn: 'all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;border:1px solid var(--folium-secondary,#a1a1aa);opacity:0.8;font-size:12px;transition:opacity .15s ease;',
    rowBtn: 'all:unset;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px;border:1px solid var(--folium-secondary,#a1a1aa);opacity:0.75;transition:opacity .15s ease;',
    chip: 'display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;border:1px solid var(--folium-secondary,#a1a1aa);font-size:12px;opacity:0.8;',
    sectionTitle: 'font-size:13px;font-weight:600;opacity:0.75;',
    statusOk: 'color:#4ade80;',
    statusWarn: 'color:#fbbf24;',
    statusBad: 'color:#f87171;',
  };

  const hover = (element) => {
    element.addEventListener('mouseenter', () => { element.style.opacity = '1'; });
    element.addEventListener('mouseleave', () => { element.style.opacity = '0.8'; });
    return element;
  };

  const mountHomeTab = (container, ctx) => {
    if (ctx?.locale) currentLang = String(ctx.locale);
    const root = document.createElement('div');
    root.style.cssText = css.root;
    container.appendChild(root);

    /* keyframes 挂在容器的兄弟节点上：paint() 会整棵替换 root 的子节点，
     * 挂在 root 里第一次重绘就被清掉了。 */
    const style = document.createElement('style');
    style.textContent = '@keyframes folium-aimr-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}';
    container.appendChild(style);

    let iconCache = {};
    void (async () => {
      for (const name of ['sparkles', 'play', 'list-plus', 'refresh-cw', 'loader-circle', 'thumbs-down']) {
        iconCache[name] = await icon(name, 14);
      }
      paint();
    })();

    const paint = () => {
      const cfg = readSettings();
      const hist = history ?? { songs: {}, recent: [] };
      const songs = Object.values(hist.songs);
      const totalPlays = songs.reduce((sum, s) => sum + s.p, 0);

      root.replaceChildren();

      // ── 标题 + 档案规模
      const header = document.createElement('div');
      header.style.cssText = 'display:flex;flex-direction:column;gap:4px;';
      const title = document.createElement('div');
      title.style.cssText = css.heading;
      title.textContent = tr('AI 推荐音乐', 'AI music recommendations');
      header.appendChild(title);
      const stats = document.createElement('div');
      stats.style.cssText = css.dim;
      stats.textContent = songs.length > 0
        ? tr(`已记录 ${songs.length} 首歌 · 累计播放 ${totalPlays} 次`, `${songs.length} tracks · ${totalPlays} plays`)
        : tr('还没有听歌记录：多听几首，AI 就能认识你的口味', 'No history yet — play a few songs first');
      header.appendChild(stats);
      // 数据源概览（一行说清当前勾选的推荐依据与各自状态）。
      {
        const flags = dataFlags();
        const srcLine = document.createElement('div');
        srcLine.style.cssText = css.dimmer;
        const parts = [];
        if (flags.own) parts.push(tr(`✓ 本模组 ${songs.length} 首`, `✓ own ${songs.length}`));
        else parts.push(tr('✗ 本模组记录', '✗ own records'));
        if (flags.archive) parts.push(archiveProfile?.status === 'linked' ? tr(`✓ 听歌档案 ${archiveProfile.songs} 首`, `✓ archive ${archiveProfile.songs}`) : tr('✓ 听歌档案（无记录）', '✓ archive (none)'));
        else parts.push(tr('✗ 听歌档案', '✗ archive'));
        if (flags.stats) parts.push(statsProfile?.status === 'linked' ? tr(`✓ 本地统计 ${statsProfile.songs} 首`, `✓ stats ${statsProfile.songs}`) : tr('✓ 本地统计（无记录）', '✓ stats (none)'));
        else parts.push(tr('✗ 本地统计', '✗ stats'));
        if (flags.playlists) parts.push(playlistsProfile?.status === 'linked' ? tr(`✓ 歌单 ${playlistsProfile.songs.length} 首`, `✓ playlists ${playlistsProfile.songs.length}`) : tr('✓ 歌单（无记录）', '✓ playlists (none)'));
        else parts.push(tr('✗ 账号歌单', '✗ playlists'));
        srcLine.textContent = `${tr('推荐依据', 'Basis')}: ${parts.join(' · ')}`;
        header.appendChild(srcLine);
      }

      // 「账号歌单」联动状态（只在本模组设置开启时展示；profile 由生成时刷新缓存）。
      if (playlistsProfile?.status && dataFlags().playlists) {
        const plLine = document.createElement('div');
        plLine.style.cssText = css.dimmer;
        plLine.textContent = playlistsProfile.status === 'linked'
          ? tr(
            `已联动账号歌单：${playlistsProfile.playlistNames?.length ?? 0} 张歌单、${playlistsProfile.songs.length} 首收藏曲目已并入口味档案`,
            `Account playlists linked: ${playlistsProfile.playlistNames?.length ?? 0} playlists / ${playlistsProfile.songs.length} tracks feed the profile`,
          )
          : playlistsProfile.status === 'not-signed-in'
            ? tr('账号歌单未生效：网易云未登录（登录后自动并入）', 'Account playlists off: NetEase not signed in')
            : playlistsProfile.status === 'empty'
              ? tr('账号歌单没有可用曲目', 'No usable tracks in account playlists')
              : '';
        if (plLine.textContent) header.appendChild(plLine);
      }
      // 「听歌档案」联动状态（只在本模组设置开启联动时展示）。
      if (archiveStatusKnown && dataFlags().archive) {
        const archiveLine = document.createElement('div');
        archiveLine.style.cssText = css.dimmer;
        const linked = archiveProfile?.status === 'linked';
        archiveLine.textContent = linked
          ? tr(
            `已联动「听歌档案」：${archiveProfile.sessions} 次播放、${archiveProfile.songs} 首歌的长期记录已并入口味档案`,
            `Linked with Listening Archive: ${archiveProfile.sessions} sessions across ${archiveProfile.songs} tracks feed the profile`,
          )
          : archiveProfile?.status === 'no-records'
            ? tr('已联动「听歌档案」：它还没有记录，先用本模组自己记录的', 'Listening Archive linked but has no records yet')
            : tr('未检测到「听歌档案」：仅使用本模组自己记录的听歌数据', 'Listening Archive not detected; using this mod’s own records');
        header.appendChild(archiveLine);
      }
      root.appendChild(header);

      // ── 生成卡片
      const card = document.createElement('div');
      card.style.cssText = css.card;

      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;align-items:center;gap:12px;flex-wrap:wrap;';
      const generateBtn = document.createElement('button');
      generateBtn.type = 'button';
      generateBtn.style.cssText = css.primaryBtn;
      generateBtn.disabled = busy;
      generateBtn.style.opacity = busy ? '0.5' : '1';
      generateBtn.style.cursor = busy ? 'progress' : 'pointer';
      const btnIcon = iconCache.sparkles;
      if (btnIcon) {
        const holder = document.createElement('span');
        holder.style.cssText = 'display:inline-flex;';
        holder.appendChild(btnIcon.cloneNode ? btnIcon.cloneNode(true) : btnIcon);
        generateBtn.appendChild(holder);
      }
      generateBtn.appendChild(document.createTextNode(busy ? tr('推荐中…', 'Working…') : tr('生成推荐', 'Generate recommendations')));
      generateBtn.addEventListener('click', () => { void generate({ announce: true }); });
      btnRow.appendChild(generateBtn);

      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.style.cssText = css.ghostBtn;
      refreshBtn.textContent = tr('重新搜索匹配', 'Re-search matches');
      hover(refreshBtn);
      refreshBtn.addEventListener('click', () => {
        for (const row of results) row.status = 'pending';
        void resolveAll({ allowAutoEnqueue: true });
      });
      btnRow.appendChild(refreshBtn);

      const radioBtn = document.createElement('button');
      radioBtn.type = 'button';
      radioBtn.style.cssText = radio
        ? `${css.ghostBtn} border-color:var(--folium-accent,#fafafa);opacity:1;`
        : css.ghostBtn;
      radioBtn.textContent = radio
        ? (radio.busy
          ? tr('电台：正在生成新歌…', 'Radio: generating fresh picks…')
          : tr('电台运行中 · 点击关闭并恢复原歌单', 'Radio on · click to stop and restore'))
        : tr('开启电台连播（优先播当前列表）', 'Start radio (plays current list)');
      hover(radioBtn);
      radioBtn.addEventListener('click', () => { void startRadio(); });
      btnRow.appendChild(radioBtn);
      card.appendChild(btnRow);

      if (statusText) {
        const status = document.createElement('div');
        status.style.cssText = css.dim;
        status.textContent = statusText;
        card.appendChild(status);
      }

      if (radio) {
        const radioLine = document.createElement('div');
        radioLine.style.cssText = css.dim;
        radioLine.textContent = tr(
          '推荐电台运行中：当前歌之后不足 2 首时自动生成并追加下一批；关闭电台会自动恢复你原来的歌单。',
          'Radio running: fewer than 2 songs ahead triggers the next batch; your previous queue is restored on exit.',
        );
        card.appendChild(radioLine);
      }

      if (!cfg.apiUrl || !cfg.model) {
        const hint = document.createElement('div');
        hint.style.cssText = css.statusWarn;
        hint.textContent = tr(
          '接口地址和模型填在「模组面板 → AI 推荐音乐」里；API 密钥在那里加密保存。',
          'Set the endpoint and model in Mods panel → AI music recommendations; the key is stored there encrypted.',
        );
        card.appendChild(hint);
      } else if (keyKnown === false) {
        const hint = document.createElement('div');
        hint.style.cssText = css.statusWarn;
        hint.textContent = tr('还没填 API 密钥：请在「模组面板 → AI 推荐音乐」的「API 密钥」里填写。', 'No API key yet — add it in the mod settings.');
        card.appendChild(hint);
      }
      root.appendChild(card);

      // ── AI 实时日志（验证模式生成时滚动展示；空闲时显示上一轮的尾巴）
      if (activityLog.length > 0) {
        const logCard = document.createElement('div');
        logCard.style.cssText = `${css.card} padding:10px 14px;`;
        const logHead = document.createElement('div');
        logHead.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;';
        const logTitle = document.createElement('div');
        logTitle.style.cssText = css.sectionTitle;
        logTitle.textContent = busy ? tr('AI 实时输出', 'AI live output') : tr('AI 输出记录', 'AI output (last run)');
        logHead.appendChild(logTitle);
        const clearLogBtn = document.createElement('button');
        clearLogBtn.type = 'button';
        clearLogBtn.style.cssText = css.ghostBtn;
        clearLogBtn.textContent = tr('清空', 'Clear');
        hover(clearLogBtn);
        clearLogBtn.addEventListener('click', () => { activityLog.length = 0; render(); });
        logHead.appendChild(clearLogBtn);
        logCard.appendChild(logHead);

        const logBox = document.createElement('div');
        logBox.style.cssText = [
          'display:flex', 'flex-direction:column', 'gap:2px',
          'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
          'font-size:11px', 'line-height:1.5',
          'max-height:180px', 'overflow-y:auto',
          'padding:8px 10px', 'border-radius:8px',
          'background:rgba(0,0,0,0.28)',
        ].join(';');
        const t0 = activityLog.length > 0 ? activityLog[activityLog.length - 1].at : 0;
        activityLog.forEach((entry, index) => {
          const line = document.createElement('div');
          const t = ((entry.at - t0) / 1000).toFixed(1);
          line.style.cssText = `white-space:pre-wrap;word-break:break-all;opacity:${Math.max(0.35, 1 - index * 0.04)};`;
          line.textContent = `[+${t}s] ${entry.text}`;
          logBox.appendChild(line);
        });
        logCard.appendChild(logBox);
        logBox.scrollTop = logBox.scrollHeight;
        root.appendChild(logCard);
      }

      // ── 推荐列表
      if (results.length > 0) {
        const listTitle = document.createElement('div');
        listTitle.style.cssText = css.sectionTitle;
        listTitle.textContent = tr('本轮推荐', 'This batch');
        root.appendChild(listTitle);

        const list = document.createElement('div');
        list.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
        results.forEach((row, index) => {
          const line = document.createElement('div');
          line.style.cssText = 'display:flex;align-items:center;gap:12px;padding:8px 12px;border-radius:12px;border:1px solid var(--folium-secondary,#a1a1aa);background:rgba(127,127,127,0.04);';

          const num = document.createElement('div');
          num.style.cssText = 'opacity:0.45;font-variant-numeric:tabular-nums;min-width:20px;text-align:right;';
          num.textContent = String(index + 1);
          line.appendChild(num);

          const info = document.createElement('div');
          info.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;';
          const nameLine = document.createElement('div');
          nameLine.style.cssText = 'font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
          const matched = row.status === 'found' && row.song;
          if (matched) {
            // 显示实际会播放的那首歌：匹配结果才是真相，不能拿 AI 的原话冒充。
            nameLine.textContent = row.song.artist ? `${row.song.title} — ${row.song.artist}` : (row.song.title || row.title);
          } else {
            nameLine.textContent = row.artist ? `${row.title} — ${row.artist}` : row.title;
          }
          info.appendChild(nameLine);
          const reasonLine = document.createElement('div');
          reasonLine.style.cssText = css.dimmer;
          const statusNote = row.status === 'searching'
            ? tr(' 搜索中…', ' searching…')
            : row.status === 'missing'
              ? tr(' · 没在音源找到', ' · not found')
              : row.status === 'error'
                ? ` · ${row.error}`
                : '';
          reasonLine.textContent = `${row.reason || (row.artist ? '' : tr('（AI 没给歌手名）', '(no artist)'))}${statusNote}`;
          info.appendChild(reasonLine);
          if (matched && row.mismatch) {
            const warn = document.createElement('div');
            warn.style.cssText = css.statusWarn;
            // 文案与真实队列状态一致：电台已接管时这些行确实入队了，不能再说“跳过”。
            warn.textContent = (radio || row.enqueued)
              ? tr(
                  `⚠ 音源里没有「${row.artist}」的版本，已入队其他歌手的版本（不喜欢点右侧 👎 排除）`,
                  `⚠ ${row.artist}'s version not found; another version is queued (use 👎 to exclude)`,
                )
              : tr(
                  `⚠ 音源里没找到「${row.artist}」的版本，已匹配其他歌手；自动入队跳过了这首`,
                  `⚠ ${row.artist}'s version not found; matched another artist, skipped by auto-enqueue`,
                );
            info.appendChild(warn);
          } else if (matched && (row.song.title !== row.title || (row.song.artist ?? '') !== row.artist)) {
            const note = document.createElement('div');
            note.style.cssText = css.dimmer;
            note.textContent = tr(
              `AI 原推荐：${row.artist ? `${row.title} — ${row.artist}` : row.title}`,
              `AI suggested: ${row.artist ? `${row.title} — ${row.artist}` : row.title}`,
            );
            info.appendChild(note);
          }
          line.appendChild(info);

          const actions = document.createElement('div');
          actions.style.cssText = 'display:flex;gap:6px;align-items:center;';
          if (row.status === 'found' && row.song) {
            const play = document.createElement('button');
            play.type = 'button';
            play.title = tr('立即播放', 'Play now');
            play.style.cssText = css.rowBtn;
            const playIcon = iconCache.play;
            if (playIcon) play.appendChild(playIcon.cloneNode(true));
            else play.textContent = '▶';
            hover(play);
            play.addEventListener('click', () => {
              void playback.playSong(row.song).then((ok) => {
                if (!ok) toast(tr('没能开始播放', 'could not play'), 'error');
              }).catch((error) => toast(explainOmniError(error), 'error'));
            });
            actions.appendChild(play);

            const plus = document.createElement('button');
            plus.type = 'button';
            plus.title = tr('加入队列', 'Enqueue');
            plus.style.cssText = css.rowBtn;
            const plusIcon = iconCache['list-plus'];
            if (plusIcon) plus.appendChild(plusIcon.cloneNode(true));
            else plus.textContent = '+';
            hover(plus);
            plus.addEventListener('click', () => {
              void Promise.resolve(playback.enqueue(row.song)).then((ok) => {
                if (!ok) toast(tr('没能加入队列', 'could not enqueue'), 'error');
                else toast(tr('已加入队列', 'enqueued'), 'success');
              }).catch((error) => toast(explainOmniError(error), 'error'));
            });
            actions.appendChild(plus);

            // 行级「不感兴趣」：不播放也能排除这条推荐（歌手+歌曲记入排除清单）。
            const nope = document.createElement('button');
            nope.type = 'button';
            nope.title = tr('不感兴趣：减少这类推荐', 'Not interested: fewer like this');
            nope.style.cssText = css.rowBtn;
            const nopeIcon = iconCache['thumbs-down'];
            if (nopeIcon) nope.appendChild(nopeIcon.cloneNode(true));
            else nope.textContent = '👎';
            hover(nope);
            nope.addEventListener('click', () => {
              recordDislike(row.title, row.artist);
              void saveDislikeNow();
              row.status = 'error';
              row.error = tr('已按「不感兴趣」排除', 'excluded via not-interested');
              render();
              toast(tr(`已记住：减少「${row.artist || row.title}」及其相似歌曲的推荐`, `Noted: fewer like ${row.artist || row.title}`), 'success');
            });
            actions.appendChild(nope);
          } else if (row.status === 'searching') {
            const spin = iconCache['loader-circle'];
            if (spin) {
              spin.style.animation = 'folium-aimr-spin 1s linear infinite';
              actions.appendChild(spin.cloneNode(true));
            } else {
              const wait = document.createElement('div');
              wait.style.cssText = css.dim;
              wait.textContent = '…';
              actions.appendChild(wait);
            }
          } else if (row.status === 'error' || row.status === 'missing') {
            const warn = document.createElement('div');
            warn.style.cssText = row.status === 'error' ? css.statusBad : css.dim;
            warn.textContent = row.status === 'error' ? (row.error || tr('搜索失败', 'failed')) : tr('未找到', 'not found');
            actions.appendChild(warn);
          }
          line.appendChild(actions);
          list.appendChild(line);
        });
        root.appendChild(list);
      }

      // ── 听歌档案
      const artistCounts = new Map();
      for (const song of songs) {
        for (const name of splitArtists(song.a)) artistCounts.set(name, (artistCounts.get(name) ?? 0) + song.p);
      }
      const topArtists = [...artistCounts.entries()].filter(([, p]) => p > 0).sort((x, y) => y[1] - x[1]).slice(0, 8);
      if (topArtists.length > 0) {
        const profileCard = document.createElement('div');
        profileCard.style.cssText = css.card;
        const profileTitle = document.createElement('div');
        profileTitle.style.cssText = css.sectionTitle;
        profileTitle.textContent = tr('AI 眼中的你（常听歌手）', 'Your top artists');
        profileCard.appendChild(profileTitle);
        const chips = document.createElement('div');
        chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';
        for (const [name, plays] of topArtists) {
          const chip = document.createElement('span');
          chip.style.cssText = css.chip;
          chip.textContent = `${name} ×${plays}`;
          chips.appendChild(chip);
        }
        profileCard.appendChild(chips);
        root.appendChild(profileCard);
      }

      const recent = (hist.recent ?? []).slice(0, 10);
      if (recent.length > 0) {
        const recentCard = document.createElement('div');
        recentCard.style.cssText = css.card;
        const recentTitle = document.createElement('div');
        recentTitle.style.cssText = css.sectionTitle;
        recentTitle.textContent = tr('最近播放', 'Recently played');
        recentCard.appendChild(recentTitle);
        const list2 = document.createElement('div');
        list2.style.cssText = 'display:flex;flex-direction:column;gap:4px;';
        for (const entry of recent) {
          const line = document.createElement('div');
          line.style.cssText = `${css.dim} white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;
          line.textContent = entry.a ? `${entry.a}《${entry.t}》` : `《${entry.t}》`;
          list2.appendChild(line);
        }
        recentCard.appendChild(list2);
        root.appendChild(recentCard);
      }

      // ── 不感兴趣（排除项）
      const dislikes = recentDislikes();
      if (dislikes.length > 0) {
        const dislikeCard = document.createElement('div');
        dislikeCard.style.cssText = css.card;
        const dislikeHead = document.createElement('div');
        dislikeHead.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;';
        const dislikeTitle = document.createElement('div');
        dislikeTitle.style.cssText = css.sectionTitle;
        dislikeTitle.textContent = tr('减少推荐（AI 会避开这些）', 'Fewer like these (avoided by the AI)');
        dislikeHead.appendChild(dislikeTitle);
        const clearDislikeBtn = document.createElement('button');
        clearDislikeBtn.type = 'button';
        clearDislikeBtn.style.cssText = css.ghostBtn;
        clearDislikeBtn.textContent = tr('清空', 'Clear');
        hover(clearDislikeBtn);
        clearDislikeBtn.addEventListener('click', () => { void clearDislike(); });
        dislikeHead.appendChild(clearDislikeBtn);
        dislikeCard.appendChild(dislikeHead);
        const chips2 = document.createElement('div');
        chips2.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';
        for (const entry of dislikes) {
          const chip = document.createElement('span');
          chip.style.cssText = css.chip;
          chip.textContent = `${entry.name} ×${entry.count}`;
          chips2.appendChild(chip);
        }
        dislikeCard.appendChild(chips2);
        root.appendChild(dislikeCard);
      }

      // ── 清除历史
      if (songs.length > 0) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.style.cssText = `${css.ghostBtn} color:var(--folium-primary,#fafafa);`;
        const armed = Date.now() - clearArmedAt < CLEAR_ARM_MS;
        clearBtn.textContent = armed ? say.clearConfirm : tr('清除听歌记录', 'Clear history');
        if (armed) clearBtn.style.color = '#f87171';
        hover(clearBtn);
        clearBtn.addEventListener('click', () => {
          if (Date.now() - clearArmedAt < CLEAR_ARM_MS) {
            clearArmedAt = 0;
            void clearHistory();
          } else {
            clearArmedAt = Date.now();
            paint();
            setTimeout(() => { if (Date.now() - clearArmedAt >= CLEAR_ARM_MS) paint(); }, CLEAR_ARM_MS + 200);
          }
        });
        root.appendChild(clearBtn);
      }

      const footer = document.createElement('div');
      footer.style.cssText = css.dimmer;
      footer.textContent = tr(
        '听歌满 30 秒记一次播放；快速切歌会记为「跳过」，AI 会避开你常跳过的歌手。',
        'A play counts after 30 s; quick skips are remembered so the AI avoids them.',
      );
      root.appendChild(footer);
    };

    paint();
    uiListeners.add(paint);
    try { ctx?.subscribe?.(() => paint()); } catch { /* 老宿主没有 subscribe */ }

    // 打开页面时：刷新「听歌档案」联动状态；有上次的推荐还没在本会话搜索过，
    // 就补搜一轮。注意这里不给 allowAutoEnqueue：只是补齐匹配结果，不悄悄把
    // 旧歌塞进队列。
    void Promise.all([refreshArchive(), refreshStats()]).then(() => paint());
    if (!resolvedThisSession && results.some((row) => row.status === 'pending')) {
      void resolveAll();
    }

    return () => {
      uiListeners.delete(paint);
      root.remove();
      style.remove();
    };
  };

  folium.registries.homeTabs.register({
    id: 'recommend',
    label: T('AI 推荐', 'AI picks'),
    mount: mountHomeTab,
  });

  // ---------------------------------------------------------------- 播放器面板

  /* 歌词展示界面右下角菜单里的「AI 推荐」面板：AI 输出监视 + 快速调参。
   * 设置写入走 settingsSection.settings.set（模组面板会同步），
   * 活动日志复用环形缓冲，rpc 推送的新日志触发 render 自动刷新。 */

  const mountTunerPanel = (container, ctx) => {
    if (ctx?.locale) currentLang = String(ctx.locale);
    const root = document.createElement('div');
    root.style.cssText = 'display:flex;flex-direction:column;gap:12px;padding:14px;font-family:var(--folium-font,inherit);color:var(--folium-primary,#fafafa);font-size:13px;line-height:1.55;';
    container.appendChild(root);

    const paint = () => {
      const cfg = readSettings();
      root.replaceChildren();

      // ── 标题 + 电台状态
      const head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;';
      const title = document.createElement('div');
      title.style.cssText = 'font-weight:600;font-size:14px;';
      title.textContent = tr('AI 推荐音乐', 'AI music picks');
      head.appendChild(title);
      const radioChip = document.createElement('span');
      radioChip.style.cssText = 'font-size:11px;padding:2px 10px;border-radius:999px;border:1px solid var(--folium-secondary,#a1a1aa);opacity:0.9;';
      if (radio) {
        radioChip.style.borderColor = 'var(--folium-accent,#8b5cf6)';
        radioChip.style.color = 'var(--folium-accent,#8b5cf6)';
        radioChip.textContent = radio.busy ? tr('电台：生成中…', 'Radio: working…') : tr('电台运行中', 'Radio on');
      } else {
        radioChip.textContent = tr('电台未开启', 'Radio off');
      }
      head.appendChild(radioChip);
      root.appendChild(head);

      if (statusText) {
        const st = document.createElement('div');
        st.style.cssText = 'font-size:12px;opacity:0.65;word-break:break-all;';
        st.textContent = statusText;
        root.appendChild(st);
      }

      // ── 操作按钮
      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
      const genBtn = document.createElement('button');
      genBtn.type = 'button';
      genBtn.textContent = busy ? tr('生成中…', 'Working…') : tr('生成推荐', 'Generate');
      genBtn.style.cssText = 'all:unset;cursor:pointer;padding:6px 14px;border-radius:999px;font-size:12px;border:1px solid var(--folium-accent,#8b5cf6);color:var(--folium-primary,#fafafa);';
      genBtn.style.opacity = busy ? '0.5' : '1';
      genBtn.addEventListener('click', () => { void generate({ announce: true }); });
      btnRow.appendChild(genBtn);

      const radioBtn = document.createElement('button');
      radioBtn.type = 'button';
      radioBtn.textContent = radio ? tr('关闭电台', 'Stop radio') : tr('开启电台连播', 'Start radio');
      radioBtn.style.cssText = 'all:unset;cursor:pointer;padding:6px 14px;border-radius:999px;font-size:12px;border:1px solid var(--folium-secondary,#a1a1aa);color:var(--folium-primary,#fafafa);';
      radioBtn.addEventListener('click', () => { toggleRadio(); });
      btnRow.appendChild(radioBtn);
      root.appendChild(btnRow);

      // ── AI 输出监视（复用环形缓冲，最新在上）
      const logTitle = document.createElement('div');
      logTitle.style.cssText = 'font-size:12px;font-weight:600;opacity:0.75;margin-top:2px;';
      logTitle.textContent = tr('AI 输出（实时）', 'AI output (live)');
      root.appendChild(logTitle);

      const logBox = document.createElement('div');
      logBox.style.cssText = 'display:flex;flex-direction:column;gap:1px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.5;max-height:200px;overflow-y:auto;padding:8px 10px;border-radius:8px;background:rgba(0,0,0,0.3);';
      if (activityLog.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'opacity:0.4;';
        empty.textContent = tr('（暂无输出：点「生成推荐」或开一次电台后这里会实时滚动）', '(no output yet — generate or start the radio)');
        logBox.appendChild(empty);
      } else {
        const t0 = activityLog[activityLog.length - 1].at;
        activityLog.forEach((entry, index) => {
          const line = document.createElement('div');
          const t = ((entry.at - t0) / 1000).toFixed(1);
          line.style.cssText = 'white-space:pre-wrap;word-break:break-all;opacity:' + Math.max(0.35, 1 - index * 0.05) + ';';
          line.textContent = '[+' + t + 's] ' + entry.text;
          logBox.appendChild(line);
        });
      }
      root.appendChild(logBox);
      logBox.scrollTop = logBox.scrollHeight;

      // ── 快速调参
      const tuneTitle = document.createElement('div');
      tuneTitle.style.cssText = 'font-size:12px;font-weight:600;opacity:0.75;';
      tuneTitle.textContent = tr('快速调参', 'Quick tuning');
      root.appendChild(tuneTitle);

      const sliderRow = (labelZh, labelEn, key, min, max, step, fmt) => {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'display:flex;flex-direction:column;gap:2px;';
        const head2 = document.createElement('div');
        head2.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;';
        const lab = document.createElement('span');
        lab.style.cssText = 'font-size:12px;opacity:0.75;';
        lab.textContent = tr(labelZh, labelEn);
        const val = document.createElement('span');
        val.style.cssText = 'font-size:12px;font-variant-numeric:tabular-nums;';
        const cfgNow = readSettings();
        const cur = Number.isFinite(cfgNow[key]) ? cfgNow[key] : min;
        val.textContent = fmt ? fmt(cur) : String(cur);
        head2.appendChild(lab);
        head2.appendChild(val);
        const input = document.createElement('input');
        input.type = 'range';
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        input.value = String(cur);
        input.style.cssText = 'width:100%;accent-color:var(--folium-accent,#8b5cf6);cursor:pointer;';
        input.addEventListener('input', () => { val.textContent = fmt ? fmt(Number(input.value)) : input.value; });
        input.addEventListener('change', () => {
          settingsSection.settings.set({ [key]: Number(input.value) });
        });
        wrap.appendChild(head2);
        wrap.appendChild(input);
        root.appendChild(wrap);
      };

      sliderRow('每次推荐数量', 'Songs per batch', 'recommendCount', 3, 20, 1);
      sliderRow('温度（创意度）', 'Temperature', 'temperature', 0, 2, 0.1, (v) => v.toFixed(1));
      sliderRow('验证轮数上限', 'Verification rounds', 'maxRounds', 2, 24, 1);
      sliderRow('搜索间隔（毫秒）', 'Search gap (ms)', 'searchGapMs', 0, 5000, 100);

      // ── 数据源勾选
      const srcTitle = document.createElement('div');
      srcTitle.style.cssText = 'font-size:12px;font-weight:600;opacity:0.75;';
      srcTitle.textContent = tr('数据来源（点击启用/停用）', 'Data sources (click to toggle)');
      root.appendChild(srcTitle);

      const srcRow = document.createElement('div');
      srcRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';
      const srcDefs = [
        ['useOwnData', '① 本模组', '① own'],
        ['useArchiveData', '② 听歌档案', '② archive'],
        ['useStatsData', '③ 本地统计', '③ stats'],
        ['usePlaylistsData', '④ 账号歌单', '④ playlists'],
      ];
      const activeOf = (key) => dataFlags()[key === 'useOwnData' ? 'own' : key === 'useArchiveData' ? 'archive' : key === 'useStatsData' ? 'stats' : 'playlists'];
      for (const [key, zh, en] of srcDefs) {
        const active = activeOf(key);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.textContent = (active ? '✓ ' : '✗ ') + zh;
        chip.style.cssText = 'all:unset;cursor:pointer;padding:4px 12px;border-radius:999px;font-size:12px;border:1px solid ' + (active ? 'var(--folium-accent,#8b5cf6)' : 'var(--folium-secondary,#a1a1aa)') + ';' + (active ? 'background:rgba(139,92,246,0.18);' : 'opacity:0.5;');
        chip.addEventListener('click', () => {
          // 点击时实时读取状态：面板可能在上一次点击后还没重绘。
          const nowActive = activeOf(key);
          settingsSection.settings.set({ [key]: !nowActive });
          void refreshKeyStatus();
          render();
        });
        srcRow.appendChild(chip);
      }
      root.appendChild(srcRow);

      const hint = document.createElement('div');
      hint.style.cssText = 'font-size:11px;opacity:0.4;';
      hint.textContent = tr('完整设置（接口地址/密钥/排除清单等）在「模组面板 → AI 推荐音乐」。', 'Full settings live in the mods panel.');
      root.appendChild(hint);
    };

    paint();
    uiListeners.add(paint);
    try { ctx?.subscribe?.(() => paint()); } catch { /* 老宿主没有 subscribe */ }

    return () => {
      uiListeners.delete(paint);
      root.remove();
    };
  };

  folium.registries.playerPanelTabs.register({
    id: 'tuner',
    label: T('AI 推荐', 'AI picks'),
    mount: mountTunerPanel,
  });

  // ---------------------------------------------------------------- 命令

  const openPanel = () => {
    try { folium.ui.openHomeTab('recommend'); } catch (error) { log.warn?.('打开推荐页失败', error); }
  };

  folium.registries.commands.register({
    id: 'generate',
    label: T('AI 推荐音乐：生成推荐', 'AI music: generate recommendations'),
    description: T(
      '根据听歌档案让 AI 推荐一批歌，并自动在音源里搜索匹配',
      'Ask the AI for a batch of songs based on your listening profile',
    ),
    keywords: ['ai', '推荐', 'recommend', 'music', '音乐'],
    run: () => {
      openPanel();
      void generate({ announce: true });
      return tr('正在生成 AI 推荐…', 'Generating AI recommendations…');
    },
  });

  folium.registries.commands.register({
    id: 'open',
    label: T('AI 推荐音乐：打开推荐页', 'AI music: open the panel'),
    description: T('打开首页的「AI 推荐」标签页', 'Open the AI recommendations home tab'),
    keywords: ['ai', '推荐', 'recommend'],
    run: () => {
      openPanel();
      return null;
    },
  });

  folium.registries.commands.register({
    id: 'radio',
    label: T('AI 推荐音乐：推荐电台', 'AI music: recommendation radio'),
    description: T(
      '每次开启生成一批全新推荐并接管队列连播，快放完时自动续批；关闭时恢复原歌单',
      'Generate a fresh batch and play it end-to-end; the previous queue is restored on exit',
    ),
    keywords: ['ai', '电台', 'radio', '连播', '推荐'],
    run: () => {
      void startRadio();
      return radio ? tr('推荐电台已开启', 'Radio on') : tr('推荐电台已关闭', 'Radio off');
    },
  });

  folium.registries.commands.register({
    id: 'clear-history',
    label: T('AI 推荐音乐：清除听歌记录', 'AI music: clear listening history'),
    description: T('删掉这个模组记录的全部听歌数据', 'Delete all listening data recorded by this mod'),
    keywords: ['ai', '清除', 'clear', 'history'],
    run: () => {
      void clearHistory();
      return tr('已清除听歌记录', 'Listening history cleared');
    },
  });

  // ---------------------------------------------------------------- 接线

  /* 进度条右侧的电台开关：和「心动模式」的开关同款位置，一键连播/停止。 */
  folium.registries.progressButtons.register({
    id: 'radio-toggle',
    slot: 'progress.trailing',
    order: 450,
    mount(container, ctx) {
      const button = document.createElement('button');
      button.type = 'button';
      button.style.cssText = [
        'all:unset',
        'cursor:pointer',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'width:24px',
        'height:24px',
        'border-radius:7px',
        'opacity:0.72',
        'transition:opacity .15s ease,transform .15s ease,color .15s ease',
        'position:relative',
      ].join(';');
      container.appendChild(button);

      let iconEl = null;   // 注意：不能叫 icon——会遮蔽外层的 icon(name,size) 辅助函数
      const painter = () => {
        const active = Boolean(radio);
        const colors = ctx.getColors?.() ?? {};
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
        button.setAttribute('aria-busy', radio?.busy ? 'true' : 'false');
        button.title = radio
          ? (radio.busy
            ? tr('推荐电台：正在补充推荐（点击关闭）', 'Radio: refilling (click to stop)')
            : tr('推荐电台运行中（点击关闭）', 'Radio running (click to stop)'))
          : tr('推荐电台：连播 AI 推荐列表', 'Radio: play the AI recommendation list');
        button.style.color = active ? (colors.fill || '#8b5cf6') : (colors.text || 'currentColor');
        button.style.opacity = radio?.busy ? '0.45' : '0.72';
        button.style.transform = radio?.busy ? 'scale(0.9)' : 'scale(1)';
        if (iconEl) {
          iconEl.style.fill = active ? 'currentColor' : 'none';
          iconEl.style.stroke = 'currentColor';
        }
      };

      void icon('radio', 15).then((element) => {
        if (!element) return;
        iconEl = element;
        button.replaceChildren(element);
        painter();
      }).catch(() => { /* 图标取不到不影响功能 */ });

      button.addEventListener('mouseenter', () => { if (!radio) button.style.opacity = '1'; });
      button.addEventListener('mouseleave', () => { if (!radio) button.style.opacity = '0.72'; });
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleRadio();
      });
      radioListeners.add(painter);
      painter();
      try { ctx?.onChange?.(painter); } catch { /* 老宿主没有 onChange */ }
      return () => {
        radioListeners.delete(painter);
        button.remove();
      };
    },
  });

  /* 进度条右侧的「不感兴趣」：作用当前歌——记歌名+歌手两层排除，
   * AI 下次生成时避开；若电台正在跑，还把队列里同一歌手的待播推荐跳过去。 */
  folium.registries.progressButtons.register({
    id: 'dislike-toggle',
    slot: 'progress.trailing',
    order: 440,
    mount(container, ctx) {
      const button = document.createElement('button');
      button.type = 'button';
      button.style.cssText = [
        'all:unset',
        'cursor:pointer',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'width:24px',
        'height:24px',
        'border-radius:7px',
        'opacity:0.72',
        'transition:opacity .15s ease,transform .15s ease,color .15s ease',
        'position:relative',
      ].join(';');
      container.appendChild(button);

      let iconEl = null;   // 不能叫 icon——会遮蔽外层的 icon(name,size) 辅助函数
      /** 当前歌是否已被标记过（画成高亮，可再点一次确认追加计数）。 */
      const currentMarked = () => {
        const dto = current?.dto;
        if (!dto) return false;
        const songKey = `${dto.title}\u0000${dto.artist}`;
        return Boolean(dislike.songs[songKey]);
      };
      const painter = () => {
        const colors = ctx.getColors?.() ?? {};
        const marked = currentMarked();
        button.title = current?.dto
          ? tr('不感兴趣：减少这类推荐（歌手 + 这首歌）', 'Not interested: fewer like this (artist + song)')
          : tr('不感兴趣：先播放一首歌', 'Not interested: play a song first');
        button.style.color = marked ? '#f87171' : (colors.text || 'currentColor');
        button.style.opacity = current?.dto ? '0.72' : '0.35';
        if (iconEl) {
          iconEl.style.fill = marked ? 'currentColor' : 'none';
          iconEl.style.stroke = 'currentColor';
        }
      };

      void icon('thumbs-down', 15).then((element) => {
        if (!element) return;
        iconEl = element;
        button.replaceChildren(element);
        painter();
      }).catch(() => { /* 图标取不到不影响功能 */ });

      button.addEventListener('mouseenter', () => { if (!currentMarked()) button.style.opacity = '1'; });
      button.addEventListener('mouseleave', () => { if (!currentMarked()) button.style.opacity = '0.72'; });
      button.addEventListener('click', async (event) => {
        event.stopPropagation();
        const dto = current?.dto ?? (() => { try { return playback.getState()?.song ? songSnapshot(playback.getState().song) : null; } catch { return null; } })();
        if (!dto?.title) { toast(tr('没有正在播放的歌', 'Nothing is playing'), 'info'); return; }
        recordDislike(dto.title, dto.artist);
        // 立刻落盘一次：用户点了就要生效，不等防抖。
        void saveDislikeNow();
        const names = splitArtists(dto.artist).join('、') || dto.title;
        toast(tr(`已记住：减少「${names}」及其相似歌曲的推荐`, `Noted: fewer recommendations like ${names}`), 'success');
        render();
        // 电台运行中：把队列里同一歌手的待播推荐移出去（当前歌不跳）。
        if (radio && radio.phase === 'active') {
          try {
            const head = readQueue();
            if (head) {
              const excluded = new Set(splitArtists(dto.artist).map((name) => name.toLowerCase()));
              const aheadIdx = head.currentIndex + 1;
              const ahead = head.songs.slice(aheadIdx);
              const keep = ahead.filter((song) => {
                const artists = splitArtists(song.artist ?? '').map((name) => name.toLowerCase());
                return !artists.some((name) => excluded.has(name));
              });
              if (keep.length !== ahead.length) {
                const before = head.songs.slice(0, aheadIdx);
                const next = uniqueSongs([...before, ...keep]);
                const result = await replaceQueueSafe(next, head.version);
                if (result?.status === 'replaced') {
                  const removed = ahead.length - keep.length;
                  toast(tr(`电台队列：已移除 ${removed} 首同歌手的待播推荐`, `Radio queue: removed ${removed} pending picks by the same artist`), 'info');
                }
              }
            }
          } catch (error) { log.warn?.('电台队列清理失败', error); }
        }
      });
      radioListeners.add(painter);
      painter();
      try { ctx?.onChange?.(painter); } catch { /* 老宿主没有 onChange */ }
      return () => {
        radioListeners.delete(painter);
        button.remove();
      };
    },
  });

  /* AI 实时活动日志订阅：main 在工具循环里推的事件进环形缓冲，推荐页日志栏渲染。
   * 缓冲独立于页面生命周期（页面没开时照样积累，打开就能看到尾巴）。 */
  const pushLog = (text, at) => {
    activityLog.unshift({ text: String(text).slice(0, 200), at: at || Date.now() });
    if (activityLog.length > ACTIVITY_CAP) activityLog.length = ACTIVITY_CAP;
    render();
  };

  const loadActivity = async () => {
    try {
      const raw = await folium.storage.get(ACTIVITY_KEY);
      if (Array.isArray(raw?.entries)) {
        for (const e of raw.entries) {
          if (e && typeof e.text === 'string') activityLog.push({ text: e.text.slice(0, 200), at: Number(e.at) || 0 });
        }
      }
    } catch { /* 没有历史就算了 */ }
    activityLoaded = true;
  };

  const saveActivitySoon = () => {
    // 防抖持久化：只存最近 20 条
    if (saveActivitySoon._t) clearTimeout(saveActivitySoon._t);
    saveActivitySoon._t = setTimeout(() => {
      saveActivitySoon._t = null;
      const entries = activityLog.slice(0, ACTIVITY_PERSIST_CAP).map((e) => ({ text: e.text, at: e.at }));
      void folium.storage.set(ACTIVITY_KEY, { v: 1, entries }).catch(() => {});
    }, 1200);
  };

  try {
    folium.rpc.on('activity-log', (payload) => {
      const text = String(payload?.text ?? '').slice(0, 200);
      if (!text) return;
      pushLog(text, Number(payload?.at) || Date.now());
      saveActivitySoon();
    });
  } catch (error) { log.warn?.('活动日志通道注册失败', error); }

  /* 「验证后再推」的搜索通道：main 在工具循环里经 rpc.send 发来搜索请求，
   * 这里用 omni 执行（只有渲染进程有 omni），再 rpc.call 回填。搜索失败
   * 返回空列表——让 AI 判定「没搜到」并换歌，而不是让整次生成失败。 */
  try {
    folium.rpc.on('tool-search-request', async (payload) => {
      const callId = String(payload?.callId ?? '');
      const title = String(payload?.title ?? '').slice(0, 120);
      const artist = String(payload?.artist ?? '').slice(0, 120);
      const query = String(payload?.query ?? '').slice(0, 160);
      const limit = Math.min(12, Math.max(1, Number(payload?.limit) || 8));
      if (!callId) return { ok: false };
      const pairKey = normPairKey(title || query, artist);
      let result;
      const verdictNow = getVerdict(pairKey);
      if (verdictNow && verdictNow.ok === false) {
        // 负缓存：这个组合之前确认过找不到，AI 直接换候选，不浪费搜索。
        result = { found: false, cached: true };
      } else if (verdictNow && verdictNow.ok === true) {
        // 正缓存：确认存在。AI 只需确认信息，不用搜索。
        result = { found: true, artist: verdictNow.matched ?? artist, cached: true };
      } else {
        let items = [];
        try {
          items = await pacedOmniSearch(query || `${title} ${artist}`.trim(), limit);
          liveSet(pairKey, items);
        } catch (error) {
          log.warn?.('验证搜索失败', error);
        }
        const best = pickBest(items, title, artist);
        setVerdict(pairKey, Boolean(best), best?.artist ?? '');
        result = best
          ? { found: true, artist: best.artist, items: items.filter((item) => item?.ref).slice(0, limit).map((item) => ({ title: String(item.title ?? '').slice(0, 100), artist: String(item.artist ?? '').slice(0, 100) })) }
          : { found: false, note: '没有搜到结果：该歌手可能没唱过这首歌，或音源未收录' };
      }
      try { await folium.rpc.call('tool-search-result', { callId, ...result }); } catch { /* main 已超时放弃 */ }
      return { ok: true };
    });
  } catch (error) { log.warn?.('工具搜索通道注册失败', error); }

  const unsubscribers = [];
  try { unsubscribers.push(folium.events.on('playback.songChanged', onSongChanged)); } catch (error) { log.warn?.('songChanged 监听失败', error); }
  try { unsubscribers.push(folium.events.on('playback.failed', onPlaybackFailed)); } catch (error) { log.warn?.('playback.failed 监听失败', error); }
  try {
    unsubscribers.push(folium.every(1000, () => {
      tickPlayback();
      radioTick();
    }));
  } catch (error) { log.warn?.('定时器创建失败', error); }
  try { unsubscribers.push(settingsSection.settings.onChange(() => { void refreshKeyStatus(); render(); })); } catch { /* 老宿主没有 onChange */ }

  // 启动：读历史与上次结果；模组启用时若已有歌在放，把当前歌标成「已计」，
  // 避免每次开机都给恢复出来的那首歌多记一次。
  void (async () => {
    await loadHistory();
    await loadResults();
    await loadDislike();
    await refreshArchive();
    await refreshStats();
    try {
      const song = playback.getState()?.song;
      if (song?.ref) current = { key: keyOf(songSnapshot(song)), dto: songSnapshot(song), since: Date.now(), counted: true };
    } catch { /* 还没有播放状态 */ }
    void refreshKeyStatus();
    render();
    log.info('AI 推荐音乐已就绪');
  })();

  // 上一次电台被崩溃/关机打断：把原歌单换回去（有快照才动作）。
  void recoverRadioInterrupted();

  return () => {
    disposed = true;
    // 模组被停用/重载时电台还开着：把原歌单换回去，别把用户留在电台队列里。
    if (radio) endRadioSession(radio, true);
    for (const off of unsubscribers) {
      try { off(); } catch { /* 已经没了 */ }
    }
    if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null; void saveHistoryNow(); }
    if (dislikeTimer !== null) { clearTimeout(dislikeTimer); dislikeTimer = null; void saveDislikeNow(); }
    uiListeners.clear();
  };
}
