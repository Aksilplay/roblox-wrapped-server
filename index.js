require('dotenv').config();
const express = require('express');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET || 'my_super_secret_key_2026';
const ROBLOSECURITY = (process.env.ROBLOSECURITY || '').trim();

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // Кэш на 24 часа
const cache = new Map();
const inFlight = new Map();

// Очередь: 1 воркер, чтобы не спамить с куки бота одновременно
const normalQueue = [];
const priorityQueue = [];
let activeWorkers = 0;
const MAX_CONCURRENT = 1;

// Глобальный ритм для запросов с кукой (минимум 1.5 сек между запросами)
let lastCookieReqAt = 0;
const COOKIE_MIN_DELAY_MS = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const GENRE_MAP = {
  'All': 'Приключения',
  'Adventure': 'Приключения',
  'Building': 'Строительство',
  'Comedy': 'Комедия',
  'Fighting': 'Файтинги',
  'FPS': 'Шутеры',
  'Horror': 'Хоррор',
  'Medieval': 'Средневековье',
  'Military': 'Военные',
  'Naval': 'Морские',
  'RPG': 'RPG',
  'Sci-Fi': 'Фантастика',
  'Sports': 'Спорт',
  'Town and City': 'Ролевые',
  'Western': 'Вестерн',
  'Simulation': 'Симуляторы',
  'Obby': 'Обби',
  'Action': 'Экшен',
  'Strategy': 'Стратегия',
  'Survival': 'Выживание',
  'Tycoon': 'Тайкуны',
  'Roleplay & Avatar Sim': 'Ролевые',
  'Obby & Platformer': 'Обби и паркур',
  'Puzzle': 'Головоломки',
  'Racing': 'Гонки'
};

function translateGenre(genre) {
  if (!genre || genre === 'All') return 'Приключения';
  return GENRE_MAP[genre] || genre;
}

async function fetchJson(url, options = {}, useCookie = false, retries = 2) {
  const headers = {
    'Accept': 'application/json',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    ...(options.headers || {})
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (useCookie && ROBLOSECURITY) {
        const waitMs = COOKIE_MIN_DELAY_MS - (Date.now() - lastCookieReqAt);
        if (waitMs > 0) await sleep(waitMs);
        lastCookieReqAt = Date.now();
        headers['Cookie'] = `.ROBLOSECURITY=${ROBLOSECURITY}`;
      }

      const res = await fetch(url, { ...options, headers });

      // Поддержка X-CSRF-TOKEN для POST-запросов Roblox
      const csrf = res.headers.get('x-csrf-token');
      if (res.status === 403 && csrf && !headers['x-csrf-token']) {
        headers['x-csrf-token'] = csrf;
        await sleep(500);
        continue;
      }

      if (res.status === 429) {
        await sleep(1800 * (attempt + 1));
        continue;
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { ok: false, status: res.status, data: null, errorText: errText.slice(0, 200) };
      }

      const data = await res.json();
      return { ok: true, status: res.status, data };
    } catch (err) {
      if (attempt === retries) return { ok: false, status: 500, data: null };
      await sleep(800);
    }
  }
  return { ok: false, status: 429, data: null };
}

function enqueueTask(taskFn, priority = false) {
  return new Promise((resolve, reject) => {
    const item = { taskFn, resolve, reject, enqueuedAt: Date.now() };
    if (priority) priorityQueue.push(item);
    else normalQueue.push(item);
    processQueue();
  });
}

function processQueue() {
  if (activeWorkers >= MAX_CONCURRENT) return;
  const next = priorityQueue.shift() || normalQueue.shift();
  if (!next) return;

  activeWorkers++;
  next.taskFn()
    .then(next.resolve)
    .catch(next.reject)
    .finally(() => {
      activeWorkers--;
      processQueue();
    });
}

// Перевод никнейма в UserId (для режима "Шпион")
async function resolveUserId(identifier) {
  if (/^\d+$/.test(String(identifier))) {
    return Number(identifier);
  }
  const res = await fetchJson('https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [String(identifier)], excludeBannedUsers: false })
  });
  if (res.ok && res.data?.data?.length > 0) {
    return res.data.data[0].id;
  }
  return null;
}

// Основной пайплайн сбора статистики за 2026 и 2025 годы
async function buildUserRecap(userId) {
  // 1. Базовая информация о профиле
  const userRes = await fetchJson(`https://users.roblox.com/v1/users/${userId}`);
  if (!userRes.ok || !userRes.data) {
    throw new Error('USER_NOT_FOUND');
  }
  const user = userRes.data;
  const createdDate = new Date(user.created);
  const daysOnPlatform = Math.max(1, Math.floor((Date.now() - createdDate.getTime()) / (1000 * 60 * 60 * 24)));

  // 2. Друзья, группы, аватар и аутфиты (публичные эндпоинты без куки)
  const [friendsRes, groupsRes, avatarRes, outfitsRes] = await Promise.all([
    fetchJson(`https://friends.roblox.com/v1/users/${userId}/friends/count`),
    fetchJson(`https://groups.roblox.com/v2/users/${userId}/groups/roles`),
    fetchJson(`https://avatar.roblox.com/v1/users/${userId}/avatar`),
    fetchJson(`https://avatar.roblox.com/v1/users/${userId}/outfits?isEditable=true&itemsPerPage=50`)
  ]);

  const friendsCount = friendsRes.ok ? (friendsRes.data?.count || 0) : 0;
  const groupsCount = groupsRes.ok ? (groupsRes.data?.data?.length || 0) : 0;
  const outfitsCount = outfitsRes.ok && Array.isArray(outfitsRes.data?.data) ? outfitsRes.data.data.length : 0;

  // 3. Оценка скина: пакетный catalog.roblox.com + фоллбэк на economy.roproxy.com
  let skinValue = 0;
  let topItem = 'Классический стиль';
  let topItemPrice = -1;

  if (avatarRes.ok && Array.isArray(avatarRes.data?.assets) && avatarRes.data.assets.length > 0) {
    const assets = avatarRes.data.assets.slice(0, 15);
    const body = JSON.stringify({
      items: assets.map((a) => ({ itemType: 'Asset', id: a.id }))
    });

    const catalogRes = await fetchJson(
      'https://catalog.roblox.com/v1/catalog/items/details',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
      true,
      3
    );

    if (catalogRes.ok && Array.isArray(catalogRes.data?.data)) {
      for (const item of catalogRes.data.data) {
        const price = Number(item.price ?? item.lowestPrice ?? 0) || 0;
        skinValue += price;
        if (price > topItemPrice) {
          topItemPrice = price;
          topItem = item.name || topItem;
        }
      }
    } else {
      console.warn(`[Recap] catalog details failed (${catalogRes.status}), using economy.roproxy fallback`);
      // Фоллбэк: мягкие GET-запросы по 3 шт. через roproxy (без CSRF)
      for (let i = 0; i < assets.length; i += 3) {
        const chunk = assets.slice(i, i + 3);
        const results = await Promise.all(
          chunk.map(async (asset) => {
            const info = await fetchJson(`https://economy.roproxy.com/v2/assets/${asset.id}/details`, {}, false, 1);
            const price = info.ok ? (Number(info.data?.PriceInRobux) || 0) : 0;
            return { name: asset.name, price };
          })
        );
        for (const it of results) {
          skinValue += it.price;
          if (it.price > topItemPrice) {
            topItemPrice = it.price;
            topItem = it.name;
          }
        }
        await sleep(250);
      }
    }
  }

 // 4. Парсинг бейджей за 2026 и 2025 годы: бинарный поиск границы + лимит 6 страниц
  let isPrivate = false;
  let cursor = '';
  let pagesFetched = 0;
  const MAX_PAGES = 6;

  const badges2026 = [];
  const badges2025 = [];
  const rawRecentBadges = [];
  let stopEarly = false;
  let datesBlocked = true;
  let datesNeedCookie = false;
  let in2025Mode = false;
  let prevBoundaryMs = Date.now();

  // Одиночный запрос даты для 1 бейджа (сначала без куки, при 401/403 — с кукой)
  async function getAwardedDate(badgeId) {
    let res = await fetchJson(
      `https://badges.roblox.com/v1/users/${userId}/badges/awarded-dates?badgeIds=${badgeId}`,
      {},
      datesNeedCookie,
      1
    );
    if (!res.ok && !datesNeedCookie && (res.status === 401 || res.status === 403)) {
      datesNeedCookie = true;
      res = await fetchJson(
        `https://badges.roblox.com/v1/users/${userId}/badges/awarded-dates?badgeIds=${badgeId}`,
        {},
        true,
        1
      );
    }
    if (!res.ok) {
      console.warn(`[Recap] awarded-dates(1) failed for ${userId}: status=${res.status} body=${res.errorText}`);
      return { blocked: true, date: null };
    }
    const rawDate = res.data?.data?.[0]?.awardedDate;
    if (!rawDate) return { blocked: false, date: null };
    const dt = new Date(rawDate);
    return { blocked: false, date: Number.isNaN(dt.getTime()) ? null : dt };
  }

  // Бинарный поиск индекса, где заканчивается targetYear (список идёт от новых к старым)
  async function findYearSplitIndex(pageBadges, targetYear, startIdx = 0) {
    let lo = startIdx;
    let hi = pageBadges.length - 1;
    let lastInYearMs = null;

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const midRes = await getAwardedDate(pageBadges[mid].id);
      if (midRes.blocked) {
        datesBlocked = true;
        return { splitIdx: lo, lastInYearMs };
      }
      if (!midRes.date) {
        hi = mid - 1;
        continue;
      }
      if (midRes.date.getUTCFullYear() >= targetYear) {
        lastInYearMs = midRes.date.getTime();
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
      await sleep(200);
    }
    return { splitIdx: lo, lastInYearMs };
  }

  // Равномерно раскидываем даты для пачки бейджей между реальными границами [newestMs .. oldestMs]
  function pushInterpolated(targetArr, slice, newestMs, oldestMs, year) {
    const startMs = Math.max(newestMs, oldestMs);
    const endMs = Math.min(newestMs, oldestMs);
    for (let i = 0; i < slice.length; i++) {
      const b = slice[i];
      const ratio = i / Math.max(1, slice.length - 1);
      let ms = startMs - ratio * (startMs - endMs);
      const createdDt = new Date(b.created);
      if (createdDt.getUTCFullYear() === year && createdDt.getTime() > ms && createdDt.getTime() <= startMs) {
        ms = createdDt.getTime();
      }
      targetArr.push({ ...b, awardedAt: new Date(ms) });
    }
  }

  while (pagesFetched < MAX_PAGES && !stopEarly) {
    const url = `https://badges.roblox.com/v1/users/${userId}/badges?limit=100&sortOrder=Desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const listRes = await fetchJson(url, {}, true, 2);

    if (listRes.status === 403) {
      console.warn(`[Recap] badges list 403 for ${userId}: ${listRes.errorText}`);
      isPrivate = true;
      break;
    }
    if (!listRes.ok || !Array.isArray(listRes.data?.data) || listRes.data.data.length === 0) {
      console.warn(`[Recap] badges list failed/empty for ${userId}: status=${listRes.status} body=${listRes.errorText}`);
      break;
    }

    const pageBadges = listRes.data.data;
    rawRecentBadges.push(...pageBadges);

    if (!datesBlocked) {
      // На первой странице берём реальную дату самого свежего бейджа
      let pageNewestMs = prevBoundaryMs;
      if (pagesFetched === 0) {
        const firstRes = await getAwardedDate(pageBadges[0].id);
        if (firstRes.blocked) {
          datesBlocked = true;
        } else if (firstRes.date) {
          pageNewestMs = firstRes.date.getTime();
        }
      }

      if (!datesBlocked) {
        // Проверяем ПОСЛЕДНИЙ бейдж на странице
        const lastRes = await getAwardedDate(pageBadges[pageBadges.length - 1].id);
        if (lastRes.blocked) {
          datesBlocked = true;
        } else if (lastRes.date) {
          const lastYear = lastRes.date.getUTCFullYear();
          const lastMs = lastRes.date.getTime();

          if (!in2025Mode) {
            if (lastYear === 2026) {
              // Вся страница — 2026 год, идём дальше
              pushInterpolated(badges2026, pageBadges, pageNewestMs, lastMs, 2026);
              prevBoundaryMs = lastMs;
            } else {
              // Граница 2026 года на этой странице — ищем бинарным поиском
              const { splitIdx, lastInYearMs } = await findYearSplitIndex(pageBadges, 2026, 0);
              if (!datesBlocked) {
                const slice2026 = pageBadges.slice(0, splitIdx);
                if (slice2026.length > 0) {
                  pushInterpolated(badges2026, slice2026, pageNewestMs, lastInYearMs || Date.UTC(2026, 0, 1), 2026);
                }
                in2025Mode = true;

                // Разбираемся с хвостом страницы (2025 год или старше)
                if (lastYear === 2025) {
                  pushInterpolated(badges2025, pageBadges.slice(splitIdx), Date.UTC(2025, 11, 31), lastMs, 2025);
                  prevBoundaryMs = lastMs;
                } else {
                  const res25 = await findYearSplitIndex(pageBadges, 2025, splitIdx);
                  if (!datesBlocked && res25.splitIdx > splitIdx) {
                    pushInterpolated(badges2025, pageBadges.slice(splitIdx, res25.splitIdx), Date.UTC(2025, 11, 31), res25.lastInYearMs || Date.UTC(2025, 0, 1), 2025);
                  }
                  stopEarly = true;
                }
              }
            }
          } else {
            // Уже считаем 2025 год
            if (lastYear === 2025) {
              pushInterpolated(badges2025, pageBadges, pageNewestMs, lastMs, 2025);
              prevBoundaryMs = lastMs;
            } else {
              const res25 = await findYearSplitIndex(pageBadges, 2025, 0);
              if (!datesBlocked && res25.splitIdx > 0) {
                pushInterpolated(badges2025, pageBadges.slice(0, res25.splitIdx), pageNewestMs, res25.lastInYearMs || Date.UTC(2025, 0, 1), 2025);
              }
              stopEarly = true;
            }
          }
        }
      }
    }

    cursor = listRes.data.nextPageCursor;
    if (!cursor) break;
    pagesFetched++;
  }

  // Фоллбэк на случай, если awarded-dates всё-таки заблокирован даже по 1 ID
  if (badges2026.length === 0 && rawRecentBadges.length > 0 && !isPrivate) {
    let last2026Idx = -1;
    let last2025Idx = -1;
    for (let i = 0; i < rawRecentBadges.length; i++) {
      const createdYear = new Date(rawRecentBadges[i].created).getUTCFullYear();
      if (createdYear === 2026) last2026Idx = i;
      if (createdYear === 2025) last2025Idx = i;
    }

    const count2026 = last2026Idx >= 0 ? last2026Idx + 1 : Math.min(rawRecentBadges.length, 40);
    pushInterpolated(badges2026, rawRecentBadges.slice(0, count2026), Date.now(), Date.UTC(2026, 0, 1), 2026);

    const end2025 = last2025Idx > count2026 ? last2025Idx + 1 : rawRecentBadges.length;
    for (let i = count2026; i < end2025; i++) {
      badges2025.push({ ...rawRecentBadges[i], awardedAt: new Date(Date.UTC(2025, 6, 1)) });
    }
  }

  // 5. Анализ бейджей 2026 года
  console.log(`[Recap] ${userId} done: 2026=${badges2026.length}, 2025=${badges2025.length}, raw=${rawRecentBadges.length}, skin=${skinValue}R$, datesBlocked=${datesBlocked}`);
  const months = new Array(12).fill(0);
  const gameCounts = new Map();
  const activeDaysSet = new Set();
  const hourBuckets = { night: 0, day: 0, evening: 0 };

  let rarestBadge = null;
  let hardcoreCount = 0;

  badges2026.sort((a, b) => a.awardedAt - b.awardedAt);

  for (const b of badges2026) {
    const dt = b.awardedAt;
    months[dt.getUTCMonth()]++;
    activeDaysSet.add(dt.toISOString().slice(0, 10));

    const h = (dt.getUTCHours() + 3) % 24;
    if (h >= 22 || h < 5) hourBuckets.night++;
    else if (h >= 17) hourBuckets.evening++;
    else hourBuckets.day++;

    const rawWinRate = b.statistics?.winRatePercentage ?? 0;
    const winRate = rawWinRate > 0 && rawWinRate <= 1 ? rawWinRate * 100 : rawWinRate;
    const awardedCount = b.statistics?.awardedCount || 0;
    const isValidRarity = b.enabled !== false && winRate >= 0.05 && awardedCount >= 50;

    if (isValidRarity) {
      if (winRate < 1.0) hardcoreCount++;
      if (!rarestBadge || winRate < rarestBadge.winRate) {
        rarestBadge = {
          id: b.id,
          name: b.name,
          winRate: Number(winRate.toFixed(2)),
          placeId: b.awarder?.id || 0,
          gameName: 'Roblox Experience'
        };
      }
    }

    const pId = b.awarder?.id;
    if (pId) {
      const prev = gameCounts.get(pId) || { placeId: pId, name: 'Roblox Experience', count: 0, genre: 'Приключения' };
      prev.count++;
      gameCounts.set(pId, prev);
    }
  }

  // Максимальный стрик дней подряд
  const sortedDays = Array.from(activeDaysSet).sort();
  let maxStreak = sortedDays.length > 0 ? 1 : 0;
  let curStreak = 1;
  for (let i = 1; i < sortedDays.length; i++) {
    const diff = (new Date(sortedDays[i]) - new Date(sortedDays[i - 1])) / (1000 * 60 * 60 * 24);
    if (diff === 1) {
      curStreak++;
      if (curStreak > maxStreak) maxStreak = curStreak;
    } else {
      curStreak = 1;
    }
  }

  // Топ-3 игры и реальные названия через multiget-place-details
  const sortedGames = Array.from(gameCounts.values()).sort((a, b) => b.count - a.count);
  const top3Raw = sortedGames.slice(0, 3);
  let favGenre = 'Приключения';

  const firstPId = badges2026[0]?.awarder?.id;
  const lastPId = badges2026[badges2026.length - 1]?.awarder?.id;
  const rarePId = rarestBadge?.placeId;

  const placeIdsToFetch = new Set(top3Raw.map((g) => g.placeId));
  if (firstPId) placeIdsToFetch.add(firstPId);
  if (lastPId) placeIdsToFetch.add(lastPId);
  if (rarePId) placeIdsToFetch.add(rarePId);

  const placeNameMap = new Map();
  const placeToUniverse = new Map();

  if (placeIdsToFetch.size > 0) {
    const queryPlaces = Array.from(placeIdsToFetch).map((id) => `placeIds=${id}`).join('&');
    const placesInfo = await fetchJson(
      `https://games.roblox.com/v1/games/multiget-place-details?${queryPlaces}`,
      {},
      true,
      2
    );

    if (placesInfo.ok && Array.isArray(placesInfo.data)) {
      for (const p of placesInfo.data) {
        if (p.placeId) {
          placeNameMap.set(p.placeId, p.name || 'Roblox Experience');
          if (p.universeId) placeToUniverse.set(p.placeId, p.universeId);
        }
      }
      for (const g of top3Raw) {
        if (placeNameMap.has(g.placeId)) {
          g.name = placeNameMap.get(g.placeId);
          g.rootPlaceId = g.placeId;
          g.universeId = placeToUniverse.get(g.placeId) || 0;
        }
      }
    }

    const realUniverseIds = Array.from(new Set(top3Raw.map((g) => g.universeId).filter(Boolean)));
    if (realUniverseIds.length > 0) {
      const gamesInfo = await fetchJson(`https://games.roblox.com/v1/games?universeIds=${realUniverseIds.join(',')}`);
      if (gamesInfo.ok && Array.isArray(gamesInfo.data?.data)) {
        const genreMap = new Map(gamesInfo.data.data.map((g) => [g.id, translateGenre(g.genre)]));
        for (const g of top3Raw) {
          if (genreMap.has(g.universeId)) {
            g.genre = genreMap.get(g.universeId);
          }
        }
        favGenre = top3Raw[0]?.genre || 'Приключения';
      }
    }
  }

  if (rarestBadge && rarePId && placeNameMap.has(rarePId)) {
    rarestBadge.gameName = placeNameMap.get(rarePId);
  }

  // 6. Геймпассы (без своих донат-пассов и аномальных цен > 10 000 R$)
  let passesValue = 0;
  let passesCount = 0;
  if (!isPrivate) {
    const passListRes = await fetchJson(`https://apis.roblox.com/game-passes/v1/users/${userId}/game-passes?count=50`);
    if (passListRes.ok && Array.isArray(passListRes.data?.gamePasses)) {
      for (const gp of passListRes.data.gamePasses) {
        const isOwnPass = gp.creator?.creatorTargetId === userId;
        const price = Number(gp.price) || 0;
        if (!isOwnPass) {
          passesCount++;
          if (price > 0 && price <= 10000) {
            passesValue += price;
          }
        }
      }
    }
  }

  // Хронотип и архетип игрока
  let chrono = 'Дневной исследователь';
  if (hourBuckets.night >= hourBuckets.evening && hourBuckets.night >= hourBuckets.day) {
    chrono = 'Ночной игрок';
  } else if (hourBuckets.evening >= hourBuckets.day) {
    chrono = 'Вечерний геймер';
  }

  let archetype = 'Исследователь миров';
  if (hardcoreCount >= 5 || (rarestBadge && rarestBadge.winRate < 0.5)) {
    archetype = 'Охотник за хардкором';
  } else if (hourBuckets.night > badges2026.length * 0.4) {
    archetype = 'Ночной житель плейсов';
  } else if (skinValue >= 3000) {
    archetype = 'Икона стиля';
  } else if (sortedGames.length >= 35) {
    archetype = 'Коллекционер плейсов';
  }

  const b26Count = badges2026.length;
  const b25Count = badges2025.length;
  const rawDelta = b25Count >= 10 ? Math.round(((b26Count - b25Count) / b25Count) * 100) : (b26Count > 0 ? 100 : 0);
  const deltaPct = Math.max(-95, Math.min(300, rawDelta));

  return {
    userId: user.id,
    name: user.name,
    displayName: user.displayName,
    created: user.created,
    daysOnPlatform,
    friendsCount,
    groupsCount,
    isPrivate,
    badges2026: b26Count,
    badges2025: b25Count,
    deltaPct,
    months,
    streak: maxStreak,
    chrono,
    firstGame: (firstPId && placeNameMap.get(firstPId)) || top3Raw[0]?.name || 'Roblox',
    lastGame: (lastPId && placeNameMap.get(lastPId)) || top3Raw[0]?.name || 'Roblox',
    uniqueGames: sortedGames.length,
    favGenre,
    topGames: top3Raw,
    rarestBadge: rarestBadge || { id: 0, name: 'Первые шаги', winRate: 50.0, gameName: 'Roblox' },
    hardcoreCount,
    skinValue,
    topItem,
    outfitsCount,
    passesValue,
    passesCount,
    archetype,
    generatedAt: Date.now()
  };
}

// Эндпоинт проверки здоровья сервера
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    queueLength: normalQueue.length + priorityQueue.length,
    activeWorkers,
    hasCookie: Boolean(ROBLOSECURITY)
  });
});

// Главный эндпоинт для Roblox HttpService
app.get('/api/recap/:target', async (req, res) => {
  const auth = req.headers['x-api-key'];
  if (auth !== API_SECRET) {
    return res.status(401).json({ error: 'UNAUTHORIZED' });
  }

  const target = req.params.target;
  const isPriority = req.query.priority === '1';
  const forceRefresh = req.query.refresh === '1';

  const userId = await resolveUserId(target);
  if (!userId) {
    return res.status(404).json({ error: 'PLAYER_NOT_FOUND' });
  }

  console.log(`[API] /api/recap/${target} (userId=${userId}, refresh=${forceRefresh})`);

  const cached = cache.get(userId);
  if (!forceRefresh && cached && Date.now() - cached.generatedAt < CACHE_TTL_MS) {
    console.log(`[API] cache hit for ${userId}`);
    return res.json({ cached: true, queuePosition: 0, data: cached });
  }

  if (inFlight.has(userId)) {
    try {
      const data = await inFlight.get(userId);
      return res.json({ cached: false, queuePosition: 0, data });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  const queuePosition = isPriority ? 1 : normalQueue.length + activeWorkers + 1;
  const promise = enqueueTask(() => buildUserRecap(userId), isPriority);
  inFlight.set(userId, promise);

  try {
    const data = await promise;
    const hasEmptyBadgesAndGames =
      (Number(data.badges2026) || 0) === 0 &&
      (Number(data.badges2025) || 0) === 0 &&
      (!Array.isArray(data.topGames) || data.topGames.length === 0);

    if (!data.isPrivate && !hasEmptyBadgesAndGames) {
      cache.set(userId, data);
    } else {
      cache.delete(userId);
    }
    inFlight.delete(userId);
    res.json({ cached: false, queuePosition, data });
  } catch (err) {
    inFlight.delete(userId);
    res.status(500).json({ error: err.message || 'INTERNAL_ERROR' });
  }
});

app.listen(PORT, () => {
  console.log(`Roblox 2026 Recap Server running on http://localhost:${PORT}`);
});
