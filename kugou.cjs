// mods/ai-music-recommend/kugou.cjs
//
// 「酷狗歌单源」联动：读取 kugou-playlist-source 写在自己
// `<userData>/mods-data/kugou-playlist-source/files/export.json` 的精简导出
// （歌单曲目 + 官方推荐），聚合成推荐可用的「酷狗档案」。
//
// 与 archive.cjs 同款的模组间磁盘交接：kugou-playlist-source 把数据落在它
// 自己声明的 filesystem.data 目录里，本模组用 main 入口的 Node 能力只读，
// 绝不写入。文件不存在/损坏/字段缺失都宽容处理——最坏情况就是「读不到，
// 酷狗数据源保持空」，不影响其它数据源。

'use strict';

const fs = require('fs');
const path = require('path');

// 官方推荐并入候选池的上限（与官方推荐流同量级，控制载荷）。
const KUGOU_SONGS_CAP = 120;
const MAX_NAMES = 12;

const clean = (value, cap) => {
  const text = String(value ?? '').trim();
  return text ? text.slice(0, cap || 200) : '';
};

/** 导出曲目 → 统一形状 {id,title,artist,album}；标题为空的丢弃。 */
const normalizeSong = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const title = clean(raw.title);
  if (!title) return null;
  const album = clean(raw.album);
  const hash = clean(raw.hash, 200);
  return {
    id: clean(raw.id, 120) || title,
    title,
    artist: clean(raw.artist) || '未知歌手',
    ...(album ? { album } : {}),
    ...(hash ? { hash } : {}),
  };
};

/** 读 export.json 并规整。返回 null 表示「没有可用数据」（未登录/未导出/损坏）。 */
const readKugouExportFrom = (dataDir) => {
  const file = path.join(dataDir, 'export.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;

  // 歌单曲目：聚合去重保序
  const seen = new Set();
  const playlistSongs = [];
  const playlistNames = [];
  const playlists = Array.isArray(raw.playlists) ? raw.playlists : [];
  for (const pl of playlists) {
    if (!pl || typeof pl !== 'object') continue;
    const name = clean(pl.name, 60);
    if (name) playlistNames.push(name);
    const tracks = Array.isArray(pl.tracks) ? pl.tracks : [];
    for (const track of tracks) {
      const song = normalizeSong(track);
      if (!song) continue;
      const key = `${song.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      playlistSongs.push(song);
      if (playlistSongs.length >= KUGOU_SONGS_CAP) break;
    }
    if (playlistSongs.length >= KUGOU_SONGS_CAP) break;
  }

  // 官方推荐：每日推荐 + 推荐主题卡（去重，与歌单曲目分开计数）
  const recSeen = new Set();
  const officialSongs = [];
  const rec = raw.recommendations && typeof raw.recommendations === 'object' ? raw.recommendations : null;
  const recLists = [
    ...(Array.isArray(rec?.daily) ? rec.daily : []),
    ...(Array.isArray(rec?.lists)
      ? rec.lists.flatMap((l) => (Array.isArray(l?.tracks) ? l.tracks : []))
      : []),
  ];
  for (const track of recLists) {
    const song = normalizeSong(track);
    if (!song) continue;
    const key = `${song.id}`;
    if (recSeen.has(key)) continue;
    recSeen.add(key);
    officialSongs.push(song);
    if (officialSongs.length >= KUGOU_SONGS_CAP) break;
  }

  // 结构化列表（给 AI 的主动拉取工具用）：歌单与官方推荐主题的「目录」，
  // 每个条目带完整曲目（已在导出侧截断，这里照单收下）。
  const playlistIndex = [];
  const seenPl = new Set();
  for (const pl of playlists) {
    if (!pl || typeof pl !== 'object') continue;
    const id = clean(pl.id, 120);
    if (!id || seenPl.has(id)) continue;
    seenPl.add(id);
    playlistIndex.push({
      id,
      name: clean(pl.name, 60) || id,
      tracks: (Array.isArray(pl.tracks) ? pl.tracks : [])
        .map(normalizeSong)
        .filter(Boolean)
        .slice(0, KUGOU_SONGS_CAP),
    });
  }
  const recIndex = rec && Array.isArray(rec.lists)
    ? rec.lists
        .map((l) => {
          if (!l || typeof l !== 'object') return null;
          const id = clean(l.id, 120);
          const name = clean(l.name, 80);
          if (!id && !name) return null;
          return {
            id: id || name,
            name: name || id,
            tracks: (Array.isArray(l.tracks) ? l.tracks : [])
              .map(normalizeSong)
              .filter(Boolean)
              .slice(0, KUGOU_SONGS_CAP),
          };
        })
        .filter(Boolean)
    : [];

  return {
    status: playlistSongs.length > 0 || officialSongs.length > 0 ? 'linked' : 'empty',
    fetchedAt: Number(raw.fetchedAt) || 0,
    recFetchedAt: Number(raw.recFetchedAt) || 0,
    account: raw.account && typeof raw.account === 'object'
      ? { userid: clean(raw.account.userid, 64) || null, nickname: clean(raw.account.nickname, 120) || null }
      : null,
    playlistNames: playlistNames.slice(0, MAX_NAMES),
    playlistSongs,
    officialSongs,
    playlistIndex,
    recIndex,
  };
};

module.exports = { readKugouExportFrom, KUGOU_SONGS_CAP };
